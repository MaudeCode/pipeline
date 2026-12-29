import type { Principal } from "./auth";
import { DatabaseUnavailable } from "./database";
import type { GitHubClient } from "./github";
import { authorize, createFromGitHub, HttpError, inRepositories, type Action } from "./http";
import type { Logger } from "./log";
import { runView } from "./projection";
import { IDLE_ANSWER_MS, WEBHOOK_ANSWER_MS, type SavedKind, type Store } from "./store";

export const RUNS_LIMIT = 30;
/** Across every repository: how many runs are listed. */
export const ALL_RUNS_LIMIT = 50;
/** After a start, how long GitHub's lists may take to show its run. Until then an answer without it is not taken for idle. */
export const START_SHOWS_MS = 2 * 60_000;

/** Tracks when each repository was last written to through Pipeline, pruning entries older than `START_SHOWS_MS`. */
export class RecentWrites {
  private at = new Map<string, number>();

  constructor(private now: () => number) {}

  note(repository: string): void {
    const at = this.now();
    this.prune(at);
    this.at.set(repository.toLowerCase(), at);
  }

  recent(repository: string): boolean {
    return this.now() - (this.at.get(repository.toLowerCase()) ?? -Infinity) < START_SHOWS_MS;
  }

  prune(at = this.now()): void {
    for (const [key, written] of this.at) {
      if (at - written >= START_SHOWS_MS) this.at.delete(key);
    }
  }
}

/** An answer about a repository as it is saved. */
export type Answer = { checkedAt: string };
type RunsAnswer = Answer & { repository: string; runs: ReturnType<typeof runView>[] };
type AnswerResult = Answer & { active: boolean; settling: boolean };

export const asksFresh = (url: URL) => url.searchParams.get("fresh") === "1";

type AnswersDeps = {
  store: Store;
  source: string;
  github: GitHubClient;
  log: Logger;
  now: () => number;
  writtenAt: RecentWrites;
  webhooksWork: () => Promise<boolean>;
  publish: () => Promise<void>;
  readRelease: (repository: string, checkedAt: string) => Promise<AnswerResult>;
  reachableRepositories: (principal: Principal) => Promise<string[]>;
  repositoryFor: (principal: Principal, actions: Action | Action[], url: URL) => Promise<string>;
};

export function createAnswers({
  store, source, github, log, now, writtenAt, webhooksWork, publish, readRelease, reachableRepositories, repositoryFor,
}: AnswersDeps) {
  const fromGitHub = createFromGitHub(log);
  /** Reads of GitHub under way for each kind of answer and repository, which callers at the same moment share. */
  const reads = new Map<string, Promise<Answer>>();
  /** Reads that started before a change they may not show. */
  const overtaken = new WeakSet<Promise<Answer>>();
  const readKey = (kind: SavedKind, repository: string) => `${kind} ${repository.toLowerCase()}`;

  /** From here on, whoever wants an answer of this kind about the repository, or without them any answer, has GitHub asked anew. */
  function detach(kind?: SavedKind, repository?: string): void {
    for (const [key, read] of reads) {
      if (kind && repository && key !== readKey(kind, repository)) continue;
      overtaken.add(read);
      reads.delete(key);
    }
  }

  /** What is saved while it is current. Deliveries that are working say when it no longer is, so it then stands for longer. */
  const currentAnswer = async (kind: SavedKind, repository: string) =>
    await store.currentAnswer(source, kind, repository, now(), (await webhooksWork()) ? WEBHOOK_ANSWER_MS : IDLE_ANSWER_MS) as Answer | null;

  /**
   * An answer about a repository. The saved one stands while it is current: read after the last change Pipeline heard
   * of, and young enough. Otherwise, or when asked for a `fresh` one, GitHub is read and what it says is saved.
   */
  async function answerAbout(kind: SavedKind, repository: string, fresh = false): Promise<Answer> {
    const key = readKey(kind, repository);
    if (!fresh) {
      // One that ends while the saved answer is asked for can be too late for that and gone from `reads`.
      const before = reads.get(key);
      const saved = await currentAnswer(kind, repository);
      if (saved) return saved;
      const reading = reads.get(key) ?? before;
      if (reading && !overtaken.has(reading)) return reading;
    }
    // The read is known from here on, so a change that comes even before it has its time overtakes it.
    const readAndSave = async (): Promise<Answer> => {
      const checkedAt = new Date(await store.readStart(kind, repository, now())).toISOString();
      const { active, settling, ...answer } = kind === "runs" ? await readRuns(repository, checkedAt) : await readRelease(repository, checkedAt);
      // Another copy's news of a change overtakes this read too, and may not have been heard yet.
      if (!store.alone) await publish();
      const started = writtenAt.recent(repository);
      await store.remember(source, kind, repository, answer, { active: active || started, outdated: settling || overtaken.has(read) });
      return answer;
    };
    const read = readAndSave();
    reads.set(key, read);
    const done = () => void (reads.get(key) === read && reads.delete(key));
    read.then(done, done);
    return read;
  }

  /** The answer a route gives about the repository its query names, to a caller with the permission for it. */
  async function answerFor(principal: Principal, kind: SavedKind, action: Action, url: URL): Promise<Answer> {
    authorize(principal, action);
    const fresh = asksFresh(url);
    const name = url.searchParams.get("repository")?.trim() ?? "";
    // A current answer was read a moment ago, so the App is installed there, and GitHub need not be asked that either.
    const saved = !fresh && (principal.kind === "operator" || inRepositories(principal.token, name)) ? await currentAnswer(kind, name) : null;
    return saved ?? answerAbout(kind, await repositoryFor(principal, action, url), fresh);
  }

  async function readRuns(repository: string, checkedAt: string) {
    const runs = (await fromGitHub("workflow runs", () => github.listRuns(repository, { limit: RUNS_LIMIT }))).map((r) => runView(r, repository));
    return { repository, checkedAt, runs, active: runs.some((r) => r.active), settling: false };
  }

  /** The newest of several repositories' runs. The list is as old as the oldest of them. */
  function mergeRuns(lists: RunsAnswer[], limit = ALL_RUNS_LIMIT, unavailable: string[] = []) {
    const runs = lists.flatMap((l) => l.runs).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.id - a.id);
    const checkedAt = lists.map((l) => l.checkedAt).sort()[0] ?? new Date(now()).toISOString();
    return { repository: null, checkedAt, runs: runs.slice(0, limit), unavailable };
  }

  /** The newest runs across every repository this caller can reach. A repository GitHub would not answer for is named, not fatal. */
  async function allRuns(principal: Principal, limit: number, fresh: boolean) {
    const repositories = await reachableRepositories(principal);
    const lists = await Promise.all(repositories.map((r) => answerAbout("runs", r, fresh).catch((err) => {
      if (err instanceof DatabaseUnavailable) throw err;
      return null;
    })));
    const unavailable = repositories.filter((_, i) => lists[i] === null);
    if (repositories.length && unavailable.length === repositories.length) throw new HttpError(502, { error: "Could not load workflow runs from GitHub" });
    if (principal.kind === "operator" && !unavailable.length) await store.rememberAllRuns(source, repositories);
    return mergeRuns(lists.filter((l) => l !== null) as RunsAnswer[], limit, unavailable);
  }

  /** The run list the Runs page opens on, from what is saved: null when nothing is. */
  async function knownRuns(repository: string) {
    const lists = (await store.savedRuns(source, repository)) as RunsAnswer[];
    return !lists.length ? null : repository ? lists[0] : mergeRuns(lists);
  }

  return { detach, answerAbout, answerFor, allRuns, knownRuns };
}
