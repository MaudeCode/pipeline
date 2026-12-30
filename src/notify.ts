import type { CowtailConfig } from "./config";
import type { Logger } from "./log";
import { relayHealth, type RelayQuery } from "./relay";
import type { Store, Outcome } from "./store";

const TIMEOUT_MS = 10_000;
const MAX_IN_FLIGHT = 4;

type Item = { kind: "failure" | "question" | "fyi"; urgency: "today" | "whenever"; title: string; body?: string };

/** What Cowtail shows for each outcome. */
function item(o: Outcome): Item {
  switch (o.type) {
    case "dispatch_failed":
      return { kind: "failure", urgency: "today", title: `${o.schedule} did not start`, body: o.error ?? `The dispatch was ${o.state === "rejected" ? "rejected" : "not sent"}.` };
    case "needs_review":
      return { kind: "question", urgency: "today", title: `${o.schedule} needs review`, body: "Pipeline cannot tell whether this dispatch started a run. Open its History to reconcile or resolve the attempt." };
    case "missed":
      return { kind: "fyi", urgency: "whenever", title: o.count === 1 ? `${o.schedule} missed a run` : `${o.schedule} missed ${o.count} runs` };
    case "run_failed":
      return { kind: "failure", urgency: "today", title: `${o.schedule} ${o.conclusion ?? "failed"}` };
    case "deployment_failed":
      // The run's title names the commit in full; its first seven characters are what a person reads.
      return { kind: "failure", urgency: "today", title: `${o.repository.split("/")[1]}: ${o.title.replace(/[0-9a-f]{40}$/, (sha) => sha.slice(0, 7))} ${o.conclusion ?? "failed"}` };
  }
}

/**
 * Posts each outcome to Cowtail as an inbox item. Fire-and-forget: a slow or failing Cowtail is logged and never
 * holds up or fails the scheduler.
 */
export class CowtailNotifier {
  /** Relay checks in a row that found a connection missing. */
  private misses = 0;
  private inFlight = 0;

  constructor(
    private config: CowtailConfig,
    private log: Logger,
    private fetchFn: typeof fetch = fetch,
  ) {}

  /** The request for one outcome. */
  private request(o: Outcome): { url: string; init: RequestInit } {
    const { publicUrl } = this.config;
    const links: { label: string; url: string }[] = [];
    if ((o.type === "run_failed" || o.type === "deployment_failed") && o.htmlUrl) links.push({ label: "Run on GitHub", url: o.htmlUrl });
    if (publicUrl) {
      links.push(
        o.type === "deployment_failed"
          ? { label: "Releases", url: `${publicUrl}/releases?${new URLSearchParams({ repository: o.repository })}` }
          : o.type === "needs_review"
          ? { label: "History", url: `${publicUrl}/history?schedule=${o.scheduleId}` }
          : { label: "Schedule", url: `${publicUrl}/?schedule=${o.scheduleId}` },
      );
    }
    // Retries of one occurrence collapse into one item; the other outcomes happen once per attempt or occurrence.
    const baseKey = o.type === "dispatch_failed" || o.type === "missed" ? o.occurrenceId : o.type === "deployment_failed" ? o.runId : o.attemptId;
    const key = (o.type === "run_failed" || o.type === "deployment_failed") && o.attempt && o.attempt > 1 ? `${baseKey}:${o.attempt}` : baseKey;
    const body = {
      ...item(o),
      links,
      dedupeKey: `pipeline:${o.type}:${key}`,
      context: { repository: o.repository, workflow: o.workflow, ...("schedule" in o && { schedule: o.schedule }) },
    };
    return this.post(body);
  }

  private post(body: object): { url: string; init: RequestInit } {
    return {
      url: `${this.config.url}/api/items`,
      init: {
        method: "POST",
        headers: { Authorization: `Bearer ${this.config.token}`, "Content-Type": "application/json", "User-Agent": "pipeline" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      },
    };
  }

  /** Probe the gateway from Pipeline independently of the delivery workers. Unknown counts cannot clear incidents. */
  async monitor(store: Store, query: RelayQuery, now: () => number) {
    const { state, queue } = await relayHealth(query, null);
    this.misses = state === "healthy" ? 0 : this.misses + 1;
    const signals = [
      // One slow answer is not an outage, so a single miss is unknown until the next check.
      ["connections", this.misses === 1 ? null : this.misses > 1, "Relay connections interrupted", "All Relay connections restored"],
      ["backlog", queue && queue.oldest !== null && now() - queue.oldest >= 300_000, "Relay backlog over five minutes", "Relay backlog cleared"],
      ["failed", queue && queue.failed > 0, "Relay deliveries need replay", "No retained Relay failures"],
      ["storage", queue && queue.pressure, "Relay storage or queue full", "Relay storage available"],
    ] as const;
    await Promise.all(signals.map(async ([name, active, title, recovered]) => {
      if (active === null) return;
      const event = await store.relayIncident(name, active);
      if (!event) return;
      const { url, init } = this.post({
        kind: active ? "failure" : "fyi", urgency: active ? "today" : "whenever",
        title: active ? title : recovered, dedupeKey: `pipeline:relay:${name}:${event}`,
        links: this.config.publicUrl ? [{ label: "Webhook", url: this.config.publicUrl + "/webhook" }] : [],
      });
      try {
        const res = await this.fetchFn(url, init);
        void res.body?.cancel().catch(() => {});
        if (res.ok) await store.sentRelayIncident(event);
        else this.log.warn("Cowtail refused a Relay notification", { name, status: res.status });
      } catch {
        this.log.warn("Cowtail Relay notification failed", { name });
      }
    }));
  }

  notify = (o: Outcome): void => {
    const fields = { type: o.type, ...("scheduleId" in o ? { scheduleId: o.scheduleId } : { runId: o.runId }) };
    if (this.inFlight >= MAX_IN_FLIGHT) {
      this.log.warn("Cowtail notification dropped: too many in flight", fields);
      return;
    }
    this.inFlight++;
    let sent: Promise<Response>;
    try {
      const { url, init } = this.request(o);
      sent = this.fetchFn(url, init);
    } catch (err) {
      sent = Promise.reject(err);
    }
    void sent
      .then(
        (res) => {
          void res.body?.cancel().catch(() => {});
          if (!res.ok) this.log.warn("Cowtail refused a notification", { ...fields, status: res.status });
        },
        (err) => this.log.warn("Cowtail notification failed", { ...fields, error: err }),
      )
      .finally(() => {
        this.inFlight--;
      });
  };
}
