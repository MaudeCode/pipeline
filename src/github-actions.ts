import type { AttemptOutcome, DispatchRequest } from "./store";
import { DEFAULT_RETRY_MS, DISPATCH, errorMessage, GitHubError, repoPath, type GitHubTransport, type Token } from "./github-transport";

/** The most of a job log that is returned: its end, where a failure is. */
export const LOG_LIMIT_BYTES = 512 * 1024;

/** One of the App's webhook deliveries, as GitHub's list of them has it. */
type ListedDelivery = {
  /** Tells it from every other. Its GUID alone does not: a redelivery has the same one. */
  key: string;
  event: string;
  repositoryId: number | null;
  /** Whether it was answered with a 2xx. */
  received: boolean;
};

export type WorkflowRun = {
  id: number;
  /** The workflow's name, and the run's own title (a commit message, or the run-name). */
  name: string | null;
  path: string | null;
  title: string | null;
  event: string;
  url: string;
  htmlUrl: string;
  status: string;
  conclusion: string | null;
  createdAt: number;
  updatedAt: number;
  headBranch: string | null;
  headSha: string;
  attempt: number;
};

type WorkflowStep = { number: number; name: string; status: string; conclusion: string | null; startedAt: string | null; completedAt: string | null };
export type WorkflowJob = { id: number; name: string; status: string; conclusion: string | null; startedAt: string | null; completedAt: string | null; htmlUrl: string | null; steps: WorkflowStep[] };
export type RunFilter = { workflow?: string; branch?: string; event?: string; /** Only runs on this commit. */ sha?: string; /** Only runs created at or after this instant. */ since?: number; limit: number };

/** Outcome of asking GitHub to re-run or cancel a workflow run. Never retried automatically. */
export type RunActionResult =
  | { ok: true }
  | { ok: false; kind: "not_found" | "refused" | "uncertain"; message: string; status?: number; retryAt?: number };

type RawRun = {
  id: number;
  name?: string | null;
  path?: string | null;
  display_title?: string | null;
  event?: string;
  url: string;
  html_url: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at?: string;
  head_branch: string | null;
  head_sha?: string;
  run_attempt?: number;
};

function toRun(r: RawRun): WorkflowRun {
  return {
    id: r.id,
    name: r.name ?? null,
    path: r.path ?? null,
    title: r.display_title ?? null,
    event: r.event ?? "",
    url: r.url,
    htmlUrl: r.html_url,
    status: r.status,
    conclusion: r.conclusion,
    createdAt: Date.parse(r.created_at),
    updatedAt: Date.parse(r.updated_at ?? r.created_at),
    headBranch: r.head_branch,
    headSha: r.head_sha ?? "",
    attempt: r.run_attempt ?? 1,
  };
}

type RawStep = { number: number; name: string; status: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null };
type RawJob = { id: number; name: string; status: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null; html_url?: string | null; steps?: RawStep[] };

function toJob(j: RawJob): WorkflowJob {
  return {
    id: j.id,
    name: j.name,
    status: j.status,
    conclusion: j.conclusion,
    startedAt: j.started_at ?? null,
    completedAt: j.completed_at ?? null,
    htmlUrl: j.html_url ?? null,
    steps: (j.steps ?? []).map((s) => ({ number: s.number, name: s.name, status: s.status, conclusion: s.conclusion, startedAt: s.started_at ?? null, completedAt: s.completed_at ?? null })),
  };
}

export class GitHubActions {
  constructor(private transport: GitHubTransport) {}

  /** The webhook events the App is subscribed to, and the page of its settings on GitHub where they are chosen. */
  async appEvents(): Promise<{ events: string[]; settingsUrl: string }> {
    const { body } = await this.transport.readPage("/app", this.transport.appJwt(), "Reading the GitHub App failed");
    const app = body as { slug: string; html_url: string; events: string[]; owner: { login: string; type: string } };
    const owner = app.owner.type === "Organization" ? `/organizations/${encodeURIComponent(app.owner.login)}` : "";
    return { events: app.events, settingsUrl: new URL(`${owner}/settings/apps/${encodeURIComponent(app.slug)}/permissions`, app.html_url).href };
  }

  /**
   * The App's webhook deliveries since the one whose key is `seen`, newest first, and the key of the newest there is.
   * `reached` says how far back that goes: to `seen`, to the end of what GitHub keeps, or only to the limit of `maxPages`.
   */
  // ponytail: GitHub can list a delivery that timed out below newer ones already seen, which this then never finds. Look a little past `seen` if that turns up.
  async deliveriesSince(seen: string | null, maxPages: number): Promise<{ deliveries: ListedDelivery[]; newest: string | null; reached: "seen" | "end" | "limit" }> {
    type Raw = { guid: string; delivered_at: string; status_code: number; event: string; repository_id: number | null };
    const pick = (body: unknown) => (body as Raw[]).map((d) => ({ key: `${d.delivered_at} ${d.guid}`, event: d.event, repositoryId: d.repository_id, received: d.status_code >= 200 && d.status_code < 300 }));
    const { items, truncated } = await this.transport.paginate("/app/hook/deliveries?per_page=100", this.transport.appJwt(), pick, "Listing webhook deliveries failed", maxPages, (d) => d.key === seen);
    const at = items.findIndex((d) => d.key === seen);
    return { deliveries: at < 0 ? items : items.slice(0, at), newest: items[0]?.key ?? null, reached: at >= 0 ? "seen" : truncated ? "limit" : "end" };
  }

  /**
   * Send one workflow_dispatch. Never retries: the caller persists the outcome.
   * Anything after the request may have reached GitHub without a definite answer is `unknown`.
   */
  dispatch(req: DispatchRequest): Promise<AttemptOutcome> {
    // Discovery and credential requests on the dispatch path need the same priority as the final POST.
    return this.transport.withDispatchPriority(() => this.sendDispatch(req));
  }

  private async sendDispatch(req: DispatchRequest): Promise<AttemptOutcome> {
    let token: Token;
    let path: string;
    try {
      const target = await this.transport.resolve(req.repository);
      if (!target) return { state: "rejected", error: `GitHub App is not installed on ${req.repository}` };
      path = `${repoPath(target)}/actions/workflows/${encodeURIComponent(req.workflow)}/dispatches`;
      token = await this.transport.repositoryToken(target, DISPATCH);
      // A refresh above may have hit a rate limit while falling back to the cached list.
      this.transport.checkBlocked(target.installation);
    } catch (err) {
      // Nothing was sent to the dispatch endpoint.
      if (err instanceof GitHubError && err.retryAt !== undefined) {
        return { state: "rate_limited", httpStatus: err.status, error: err.message, retryAt: err.retryAt };
      }
      return {
        state: "not_sent",
        httpStatus: err instanceof GitHubError ? err.status : null,
        error: `Dispatch not sent: ${err instanceof Error ? err.message : String(err)}`,
        retryAt: this.transport.now() + DEFAULT_RETRY_MS,
      };
    }

    let res: Response;
    try {
      res = await this.transport.request("POST", path, token, {
        ref: req.ref,
        inputs: req.inputs,
      });
    } catch (err) {
      if (err instanceof GitHubError && err.retryAt !== undefined) {
        return { state: "rate_limited", httpStatus: err.status, error: err.message, retryAt: err.retryAt };
      }
      const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : `failed: ${(err as Error).message}`;
      return { state: "unknown", error: `Dispatch request ${reason}; GitHub may have created a run` };
    }

    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as { workflow_run_id?: number; run_url?: string; html_url?: string };
      return {
        state: "accepted",
        httpStatus: res.status,
        runId: typeof body.workflow_run_id === "number" ? body.workflow_run_id : null,
        runUrl: body.run_url ?? null,
        htmlUrl: body.html_url ?? null,
      };
    }
    const message = await errorMessage(res);
    if (res.status === 401) {
      // Rejected before processing; request() dropped the cached token, so the retry mints a fresh one.
      return { state: "not_sent", httpStatus: 401, error: `GitHub rejected the token: ${message}`, retryAt: this.transport.now() + DEFAULT_RETRY_MS };
    }
    if (res.status >= 400 && res.status < 500) {
      return { state: "rejected", httpStatus: res.status, error: message };
    }
    return { state: "unknown", httpStatus: res.status, error: `GitHub returned HTTP ${res.status}; it may have created a run` };
  }

  /** workflow_dispatch runs of `workflow` created at or after `since`. */
  listDispatchRuns(repository: string, workflow: string, since: number): Promise<WorkflowRun[]> {
    return this.listRuns(repository, { workflow, event: "workflow_dispatch", since, limit: 100 });
  }

  async getRun(repository: string, runId: number): Promise<WorkflowRun> {
    return toRun(await this.transport.get<RawRun>(repository, `/actions/runs/${runId}`, "Reading workflow run failed"));
  }

  /** Ask GitHub to re-run all jobs or only the failed jobs of `runId`. Never retries. */
  rerunRun(repository: string, runId: number, failedOnly = false): Promise<RunActionResult> {
    return this.actOnRun(repository, runId, failedOnly ? "rerun-failed-jobs" : "rerun");
  }

  /** Ask GitHub to cancel `runId`. Never retries. */
  cancelRun(repository: string, runId: number): Promise<RunActionResult> {
    return this.actOnRun(repository, runId, "cancel");
  }

  /** Send one run action with a single-repository `actions: write` token. Never retries. */
  private async actOnRun(repository: string, runId: number, action: "rerun" | "rerun-failed-jobs" | "cancel"): Promise<RunActionResult> {
    let token: Token;
    let path: string;
    try {
      const target = await this.transport.installedOrThrow(repository);
      path = `${repoPath(target)}/actions/runs/${runId}/${action}`;
      token = await this.transport.repositoryToken(target, DISPATCH);
      this.transport.checkBlocked(target.installation);
    } catch (err) {
      if (err instanceof GitHubError) return { ok: false, kind: "uncertain", message: err.message, status: err.status ?? undefined, retryAt: err.retryAt };
      return { ok: false, kind: "uncertain", message: err instanceof Error ? err.message : String(err) };
    }
    let res: Response;
    try {
      res = await this.transport.request("POST", path, token);
    } catch (err) {
      if (err instanceof GitHubError) return { ok: false, kind: "uncertain", message: err.message, status: err.status ?? undefined, retryAt: err.retryAt };
      const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : (err instanceof Error ? err.message : String(err));
      return { ok: false, kind: "uncertain", message: reason };
    }
    if (res.ok) return { ok: true };
    const message = await errorMessage(res);
    if (res.status === 404) return { ok: false, kind: "not_found", message, status: 404 };
    if (res.status >= 400 && res.status < 500 && res.status !== 401) {
      return { ok: false, kind: "refused", message, status: res.status };
    }
    return { ok: false, kind: "uncertain", message: `HTTP ${res.status} ${message}`.trim(), status: res.status };
  }

  /** Recent runs of every workflow, or of one, newest first. Always read fresh: a run's state is what's being followed. */
  async listRuns(repository: string, { workflow, branch, event, sha, since, limit }: RunFilter): Promise<WorkflowRun[]> {
    const query = new URLSearchParams({ per_page: String(limit) });
    if (since !== undefined) query.set("created", `>=${new Date(since).toISOString()}`);
    if (branch) query.set("branch", branch);
    if (event) query.set("event", event);
    if (sha) query.set("head_sha", sha);
    const path = workflow ? `/actions/workflows/${encodeURIComponent(workflow)}/runs` : "/actions/runs";
    const body = await this.transport.get<{ workflow_runs: RawRun[] }>(repository, `${path}?${query}`, "Listing workflow runs failed");
    return body.workflow_runs.map(toRun);
  }

  /** The jobs of a run's latest attempt, with their steps. */
  async listJobs(repository: string, runId: number): Promise<WorkflowJob[]> {
    const target = await this.transport.installedOrThrow(repository);
    const { items } = await this.transport.paginate(
      `${repoPath(target)}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
      await this.transport.repositoryToken(target),
      (b) => (b as { jobs: RawJob[] }).jobs,
      "Listing jobs failed",
    );
    return items.map(toJob);
  }

  async getJob(repository: string, jobId: number): Promise<WorkflowJob> {
    return toJob(await this.transport.get<RawJob>(repository, `/actions/jobs/${jobId}`, "Reading job failed"));
  }

  /**
   * A job's log, at most its last LOG_LIMIT_BYTES. GitHub answers with a redirect to short-lived storage,
   * which is fetched without the installation token. The download streams through a tail buffer, so memory
   * stays near LOG_LIMIT_BYTES however long the log is.
   */
  async jobLog(repository: string, jobId: number): Promise<{ text: string; truncated: boolean }> {
    const target = await this.transport.installedOrThrow(repository);
    const res = await this.transport.request("GET", `${repoPath(target)}/actions/jobs/${jobId}/logs`, await this.transport.repositoryToken(target));
    const location = res.headers.get("location");
    if (res.status !== 302 || !location) throw await this.transport.fail(res, "Reading job log failed");
    const log = await this.transport.fetchExternal(location);
    if (!log.ok) throw new GitHubError(`Downloading job log failed: HTTP ${log.status}`, log.status);
    const chunks: Uint8Array[] = [];
    let kept = 0;
    let total = 0;
    for await (const chunk of log.body ?? []) {
      chunks.push(chunk);
      kept += chunk.length;
      total += chunk.length;
      // Drop whole chunks from the front while the rest still holds the limit.
      while (kept - chunks[0]!.length >= LOG_LIMIT_BYTES) kept -= chunks.shift()!.length;
    }
    const tail = Buffer.concat(chunks);
    const truncated = total > LOG_LIMIT_BYTES;
    return { text: new TextDecoder().decode(truncated ? tail.subarray(tail.length - LOG_LIMIT_BYTES) : tail), truncated };
  }
}
