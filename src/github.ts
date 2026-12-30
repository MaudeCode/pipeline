import type { AttemptOutcome, DispatchRequest, UsageRow } from "./store";
import { GitHubActions, LOG_LIMIT_BYTES, type RunActionResult, type RunFilter, type WorkflowJob, type WorkflowRun } from "./github-actions";
import { GitHubReleases, type ReleaseState, type TagRef, type UnreleasedCommit } from "./github-releases";
import { GitHubError, GitHubTransport, orNotFound, type Answer, type Cause, type GitHubOptions } from "./github-transport";
import { GitHubWorkflows, readWorkflow, WORKFLOWS, type Workflow } from "./github-workflows";

export { GitHubError, LOG_LIMIT_BYTES, orNotFound, readWorkflow, WORKFLOWS };
export type { Answer, Cause, ReleaseState, RunActionResult, TagRef, UnreleasedCommit, Workflow, WorkflowJob, WorkflowRun };

/**
 * GitHub App client. The repositories it can reach are the ones the App is installed on,
 * listed from GitHub. Dispatch tokens are minted per repository, limited to that repository
 * and `actions: write`, cached until shortly before expiry, and never leave this module
 * except in the Authorization header.
 */
export class GitHubClient {
  private readonly transport: GitHubTransport;
  private readonly workflows: GitHubWorkflows;
  private readonly releases: GitHubReleases;
  private readonly actions: GitHubActions;
  /** What each installation's newest answer said is left of its rate limit, and when (epoch ms) that starts over. */
  readonly remaining: GitHubTransport["remaining"];

  constructor(opts: GitHubOptions) {
    this.transport = new GitHubTransport(opts);
    this.remaining = this.transport.remaining;
    this.workflows = new GitHubWorkflows(this.transport);
    this.releases = new GitHubReleases(this.transport, this.workflows);
    this.actions = new GitHubActions(this.transport);
  }

  countAs<T>(cause: Cause, work: () => T): T {
    return this.transport.countAs(cause, work);
  }

  count(...rows: UsageRow[]): void {
    this.transport.count(...rows);
  }

  takeUsage(): UsageRow[] {
    return this.transport.takeUsage();
  }

  block(installation: number, endsAt: number): void {
    this.transport.block(installation, endsAt);
  }

  limited(repository?: string): boolean {
    return this.transport.limited(repository);
  }

  invalidateReads(repository?: string): void {
    this.transport.invalidateReads(repository);
  }

  appEvents() {
    return this.actions.appEvents();
  }

  deliveriesSince(seen: string | null, maxPages: number) {
    return this.actions.deliveriesSince(seen, maxPages);
  }

  invalidateInstalled(): void {
    this.transport.invalidateInstalled();
  }

  installedRepositories(): Promise<string[]> {
    return this.transport.installedRepositories();
  }

  repositoryById(id: number): Promise<string | null> {
    return this.transport.repositoryById(id);
  }

  canonicalRepository(repository: string): Promise<string | null> {
    return this.transport.canonicalRepository(repository);
  }

  dispatch(req: DispatchRequest): Promise<AttemptOutcome> {
    return this.actions.dispatch(req);
  }

  listWorkflows(repository: string) {
    return this.workflows.listWorkflows(repository);
  }

  listRefs(repository: string) {
    return this.workflows.listRefs(repository);
  }

  listDispatchRuns(repository: string, workflow: string, since: number): Promise<WorkflowRun[]> {
    return this.actions.listDispatchRuns(repository, workflow, since);
  }

  getRun(repository: string, runId: number): Promise<WorkflowRun> {
    return this.actions.getRun(repository, runId);
  }

  rerunRun(repository: string, runId: number, failedOnly = false): Promise<RunActionResult> {
    return this.actions.rerunRun(repository, runId, failedOnly);
  }

  cancelRun(repository: string, runId: number): Promise<RunActionResult> {
    return this.actions.cancelRun(repository, runId);
  }

  flagManifest(repository: string, pinned?: string) {
    return this.releases.flagManifest(repository, pinned);
  }

  releaseState(repository: string): Promise<ReleaseState> {
    return this.releases.releaseState(repository);
  }

  unreleased(repository: string, base: string, head: string): Promise<{ count: number; commits: UnreleasedCommit[] }> {
    return this.releases.unreleased(repository, base, head);
  }

  isAncestor(repository: string, sha: string, head: string): Promise<boolean> {
    return this.releases.isAncestor(repository, sha, head);
  }

  peelTag(repository: string, ref: TagRef): Promise<string> {
    return this.releases.peelTag(repository, ref);
  }

  taggedCommit(repository: string, tag: string): Promise<string | null> {
    return this.releases.taggedCommit(repository, tag);
  }

  tagged(repository: string, ref: TagRef, head?: { sha: string; committedAt: string | null }): Promise<{ commit: string; at: number | null }> {
    return this.releases.tagged(repository, ref, head);
  }

  createTag(repository: string, tag: string, sha: string, message: string): Promise<"created" | "exists"> {
    return this.releases.createTag(repository, tag, sha, message);
  }

  listRuns(repository: string, filter: RunFilter): Promise<WorkflowRun[]> {
    return this.actions.listRuns(repository, filter);
  }

  listJobs(repository: string, runId: number): Promise<WorkflowJob[]> {
    return this.actions.listJobs(repository, runId);
  }

  getJob(repository: string, jobId: number): Promise<WorkflowJob> {
    return this.actions.getJob(repository, jobId);
  }

  jobLog(repository: string, jobId: number): Promise<{ text: string; truncated: boolean }> {
    return this.actions.jobLog(repository, jobId);
  }
}
