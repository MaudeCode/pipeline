import type { RecentWrites } from "./answers";
import { CHECKED_MS, ProviderUnavailable, type Auth, type Principal } from "./auth";
import { DatabaseUnavailable } from "./database";
import type { GitHubClient } from "./github";
import { authorize, encoder, HttpError, json, WRITTEN } from "./http";
import { MINUTE_MS, SAVED_KINDS, type Change, type SavedKind, type Store } from "./store";

/** Comment lines on the event stream, so neither Bun's idle timeout nor a proxy closes a quiet stream. */
const HEARTBEAT_MS = 5_000;
const PUBLIC_STREAMS = 32;
const PUBLIC_STREAMS_PER_PEER = 4;
const PUBLIC_STREAM_LIFETIME_MS = 5 * MINUTE_MS;
/** Per-stream byte buffer ceiling before a stalled reader is disconnected. */
const STREAM_BUFFER_BYTES = 64 * 1024;
const PING_BYTES = encoder.encode(": ping\n\n");
const REFRESH_BYTES = encoder.encode("event: refresh\ndata: {}\n\n");

// Only scoped operator streams receive record identifiers. Public feeds get a refresh signal alone.
type Stream = {
  kind: "scoped" | "opaque" | "changelog";
  tokenId: number | null;
  sessionHash: string | null;
  change(scopedBytes: Uint8Array | null, opaqueBytes: Uint8Array | null, changes: Change[] | null): void;
  ping(): void;
  end(): void;
};

type EventsDeps = {
  store: Store;
  github: GitHubClient;
  auth: Auth;
  writtenAt: RecentWrites;
  heedLimits: () => Promise<void>;
  applyConnections: () => Promise<void>;
  syncWebhookSecret: () => Promise<void>;
  detach: (kind?: SavedKind, repository?: string) => void;
  webhooksWork: () => Promise<boolean>;
  reviewBadge: () => Promise<{ reviewCount: number; reviewTitle: string }>;
};

export async function createEvents({ store, github, auth, writtenAt, heedLimits, applyConnections, syncWebhookSecret, detach, webhooksWork, reviewBadge }: EventsDeps) {
  const streams = new Set<Stream>();
  // Bounded across all public names. Removing a stream also forgets its peer.
  const publicPeers = new Map<Stream, string>();
  /** One shared heartbeat timer active only while at least one stream is connected. */
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  /** Whether the server is stopping, so a stream still being let in ends too. */
  let ended = false;
  /** The change log's entry open pages were last told up to. The log outlives this process, and so does what this says. */
  let published = await store.revision();
  const revision = () => `${store.database}:${published}`;
  /** The entry of this database's log a revision names, or null for another's. */
  const entryOf = (rev: string | null) => {
    const [database, entry] = rev?.split(":") ?? [];
    return database === store.database && Number.isSafeInteger(Number(entry)) ? Number(entry) : null;
  };

  function startHeartbeat(): void {
    heartbeat ??= setInterval(() => {
      for (const stream of [...streams]) stream.ping();
    }, HEARTBEAT_MS);
  }

  function stopHeartbeatIfEmpty(): void {
    if (streams.size === 0 && heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  }

  /** Telling pages and letting one in take turns, so a page hears of each change once: in what it is let in with, or after. */
  let telling: Promise<unknown> = Promise.resolve();
  function inStep<T>(work: () => Promise<T>): Promise<T> {
    const turn = telling.then(work);
    telling = turn.catch(() => {});
    return turn;
  }

  /**
   * Act on what another copy logged for the others, as if it had happened here. What GitHub was asked about its
   * repository can be out of date, and so is the saved answer it names.
   */
  async function hear({ resource, repository, by }: Change): Promise<void> {
    if (!by || by === store.copy) return;
    if (resource === "limits") await heedLimits();
    if (resource === "installed") github.invalidateInstalled();
    if (resource === "connections") await applyConnections();
    if (!repository) return;
    github.invalidateReads(repository);
    if (resource === WRITTEN) writtenAt.note(repository);
    const kind = SAVED_KINDS.find((k) => k === resource);
    if (kind) detach(kind, repository);
  }

  /** The log no longer has all that happened, so anything may have. */
  async function missedAll(): Promise<void> {
    github.invalidateReads();
    github.invalidateInstalled();
    await applyConnections();
    await syncWebhookSecret();
    detach();
    await heedLimits();
    endTokenStreams();
    endSessionStreams();
  }

  /** What of the log pages are told. */
  const forPages = (changes: Change[] | null) => changes && changes.filter((c) => !c.by);

  /** A catch-up queued in `inStep` whose revision read has not started yet; callers arriving before that read share it. */
  let queuedCatchUp: Promise<void> | null = null;
  let queuedUpTo = 0;

  /**
   * Hear what was logged since this was last done, by any copy, and tell open pages of it. `extra` goes in the log
   * first. With `upTo`, only if that entry has not been heard yet.
   */
  async function publish(extra: Change[] = [], upTo = Infinity): Promise<void> {
    if (extra.length) await store.record(extra);
    if (published >= upTo) return;
    if (queuedCatchUp) {
      queuedUpTo = Math.max(queuedUpTo, upTo);
      return queuedCatchUp;
    }
    queuedUpTo = upTo;
    let turn!: Promise<void>;
    turn = inStep(async () => {
      const target = queuedUpTo;
      if (queuedCatchUp === turn) {
        queuedCatchUp = null;
        queuedUpTo = 0;
      }
      if (published >= target) return;
      const newest = await store.revision();
      if (newest === published) return;
      const logged = await store.changesBetween(published, newest);
      if (!logged) await missedAll();
      let webhookChanged = false;
      for (const change of logged ?? []) {
        await hear(change);
        if (change.resource === "webhook") webhookChanged = true;
        if (change.resource === "tokens" && change.id !== undefined) endTokenStreams(change.id);
        if (change.resource === "sessions") endSessionStreams(change.key);
      }
      if (webhookChanged) await syncWebhookSecret();
      if (streams.size === 0) {
        published = newest;
        return;
      }
      const changes = forPages(logged);
      let hasScoped = false;
      let hasOpaque = false;
      for (const s of streams) {
        if (s.kind === "scoped") hasScoped = true;
        else if (s.kind === "opaque") hasOpaque = true;
      }
      const review = hasScoped && (!changes || changes.some((c) => c.resource === "attempts" || c.resource === "schedules")) ? await reviewBadge() : null;
      const webhooks = hasScoped ? await webhooksWork() : false;
      const previous = revision();
      published = newest;
      // Without `changes`, the log no longer had them all, and a page reads everything.
      const scopedBytes = hasScoped
        ? encoder.encode(`event: change\nid: ${revision()}\ndata: ${JSON.stringify({ previous, revision: revision(), ...(changes && { changes }), webhooks, ...review })}\n\n`)
        : null;
      const opaqueBytes = hasOpaque && (!changes || changes.length)
        ? encoder.encode(`event: change\ndata: ${published}\n\n`)
        : null;
      for (const stream of [...streams]) stream.change(scopedBytes, opaqueBytes, changes);
    });
    queuedCatchUp = turn;
    return turn;
  }

  /** The App was added to repositories or left some, so the run list across all of them covers others than it did. */
  async function installedChanged(): Promise<void> {
    github.invalidateInstalled();
    await store.record([{ resource: "runs" }, { resource: "installed", by: store.copy }]);
  }

  /** A stream outlives the request that authorized it, so changing a token, or any, ends its streams; a client that reconnects is judged anew. */
  function endTokenStreams(tokenId?: number): void {
    for (const s of [...streams]) if (s.tokenId !== null && (tokenId === undefined || s.tokenId === tokenId)) s.end();
  }

  /** Ending or revoking an operator session ends its open streams here and on sibling copies. */
  function endSessionStreams(sessionHash?: string): void {
    for (const s of [...streams]) if (s.sessionHash !== null && (sessionHash === undefined || s.sessionHash === sessionHash)) s.end();
  }

  async function events(req: Request, principal: Principal | { kind: "changelog"; repository: string; peer: string }): Promise<Response> {
    const url = new URL(req.url);
    const scoped = principal.kind === "operator" && url.searchParams.get("scoped") === "1";
    // A browser that reconnects by itself sends the last `id` it got, with the address it first asked for.
    const since = entryOf(req.headers.get("last-event-id") ?? url.searchParams.get("since"));
    const sessionHash = principal.kind === "operator" && principal.via === "session" ? principal.session.hash : null;
    let end: (() => void) | undefined;
    const open = async () => {
      if (principal.kind === "changelog") {
        let fromPeer = 0;
        for (const peer of publicPeers.values()) if (peer === principal.peer) fromPeer++;
        if (publicPeers.size >= PUBLIC_STREAMS || fromPeer >= PUBLIC_STREAMS_PER_PEER) return null;
      }
      const changes = forPages(scoped && since !== null ? await store.changesBetween(since, published) : null);
      const sync = scoped && { revision: revision(), ...(changes && { changes }), webhooks: await webhooksWork(), ...(await reviewBadge()) };
      return new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (bytes: Uint8Array) => {
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              stream.end();
              return;
            }
            try {
              controller.enqueue(bytes);
            } catch {
              stream.end();
            }
          };
          const event = (name: string, data: unknown) => `event: ${name}\n${scoped ? `id: ${revision()}\n` : ""}data: ${data}\n\n`;
          const refresh = event("refresh", "{}");
          let sessionCheck: ReturnType<typeof setInterval> | undefined;
          let expiry: ReturnType<typeof setTimeout> | undefined;
          const kind = principal.kind === "changelog" ? "changelog" : scoped ? "scoped" : "opaque";
          const stream: Stream = {
            kind,
            tokenId: principal.kind === "token" ? principal.token.id : null,
            sessionHash,
            change: (scopedBytes, opaqueBytes, changes) => {
              if (principal.kind === "changelog") {
                if (!changes || changes.some(c => c.resource === "changelog" && c.repository === principal.repository)) send(REFRESH_BYTES);
              } else if (scoped) {
                if (scopedBytes) send(scopedBytes);
              } else if (opaqueBytes) {
                send(opaqueBytes);
              }
            },
            ping: () => send(PING_BYTES),
            end: () => {
              if (!streams.delete(stream)) return;
              publicPeers.delete(stream);
              stopHeartbeatIfEmpty();
              clearInterval(sessionCheck);
              clearTimeout(expiry);
              req.signal.removeEventListener("abort", stream.end);
              try {
                controller.close();
              } catch {
                // Already closed by the client.
              }
            },
          };
          end = stream.end;
          streams.add(stream);
          startHeartbeat();
          if (principal.kind === "changelog") {
            publicPeers.set(stream, principal.peer);
            expiry = setTimeout(stream.end, PUBLIC_STREAM_LIFETIME_MS);
          }
          if (sessionHash !== null) {
            let checkingSession = false;
            sessionCheck = setInterval(() => {
              if (checkingSession) return;
              checkingSession = true;
              void auth.verifySession(sessionHash)
                .then((ok) => { if (!ok) stream.end(); })
                .catch((err) => {
                  if (!(err instanceof ProviderUnavailable) && !(err instanceof DatabaseUnavailable)) stream.end();
                })
                .finally(() => { checkingSession = false; });
            }, CHECKED_MS);
          }
          req.signal.addEventListener("abort", stream.end);
          send(encoder.encode("retry: 3000\n\n" + (principal.kind === "changelog" ? refresh : sync ? event("sync", JSON.stringify(sync)) : "")));
          if (ended || req.signal.aborted) stream.end();
        },
        cancel: () => end?.(),
      }, new ByteLengthQueuingStrategy({ highWaterMark: STREAM_BUFFER_BYTES }));
    };
    try {
      // A public stream starts with an unconditional refresh. Admit it synchronously
      // so even refused connections never queue behind a change-log read.
      const body = await (principal.kind === "changelog" ? open() : inStep(open));
      if (!body) return json({ error: "Too many connections" }, 429, { "Cache-Control": "no-store", "Retry-After": "30" });
      // A credential changed after it was judged and before its stream was there to end is judged again.
      if (principal.kind === "token") {
        const again = await auth.authenticate(req);
        if (!again) throw new HttpError(401, { error: "Authentication required" });
        authorize(again, "read");
      } else if (principal.kind === "operator" && principal.via === "session") {
        if (!sessionHash || !(await auth.verifySession(sessionHash))) throw new HttpError(401, { error: "Authentication required" });
      }
      return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
    } catch (err) {
      end?.();
      throw err;
    }
  }

  /** Ends open event streams, whose clients reconnect. `stopping` ends those let in later too, which would keep the server from stopping. */
  function endStreams(stopping = false): void {
    ended = stopping;
    for (const s of [...streams]) s.end();
  }

  return { revision, publish, installedChanged, events, endSessionStreams, endStreams };
}
