import { CONTENTS, LISTING_TTL_MS, orNotFound, repoPath, type GitHubTransport, type Installed } from "./github-transport";

/** Contract workflow filenames in `.github/workflows/`, by `RELEASES.md` in `MaudeCode/.github`. */
export const WORKFLOWS = {
  release: "release.yml",
  testflightPublic: "testflight-public.yml",
  deployStaging: "deploy-staging.yml",
  promoteProduction: "promote-production.yml",
  ci: "ci.yml",
} as const;
/** Branch and tag lists stop after this many pages of 100. */
const REF_PAGE_LIMIT = 10;
/** Parsed workflow blobs kept in memory, least recently used first. */
const WORKFLOW_BLOB_LIMIT = 1_024;

export type Workflow = { id: number; name: string; file: string; dispatchable: boolean | null };
type WorkflowList = { workflows: Workflow[]; filtered: boolean };
type RefList = { defaultBranch: string; branches: string[]; tags: string[]; available: boolean; truncated: boolean };
/**
 * What a workflow file declares: a workflow_dispatch trigger, one taking `tag` (`takesTag`, as TestFlight Public does)
 * or `sha` (`takesSha`, as the deployments do) or both (a tag-last release).
 */
type WorkflowFile = { dispatch: boolean; takesTag: boolean; takesSha: boolean; release: boolean; rebuild: boolean; buildIntent: boolean };

/**
 * What a workflow file declares. `on:` may name workflow_dispatch as a string, in a list or as a key; only the key
 * form has inputs. An unparseable file declares nothing.
 */
export function readWorkflow(yaml: string): WorkflowFile {
  let doc: { on?: unknown } | null;
  try {
    doc = Bun.YAML.parse(yaml) as typeof doc;
  } catch {
    return { dispatch: false, takesTag: false, takesSha: false, release: false, rebuild: false, buildIntent: false };
  }
  const on = doc?.on;
  const trigger = typeof on === "object" && on !== null && !Array.isArray(on) ? (on as Record<string, unknown>).workflow_dispatch : undefined;
  const inputs = (trigger as { inputs?: unknown } | null | undefined)?.inputs;
  const takes = (input: string) => typeof inputs === "object" && inputs !== null && input in inputs;
  const [takesTag, takesSha] = [takes("tag"), takes("sha")];
  return {
    dispatch: typeof on === "string" ? on === "workflow_dispatch" : Array.isArray(on) ? on.includes("workflow_dispatch") : typeof on === "object" && on !== null && "workflow_dispatch" in on,
    takesTag,
    takesSha,
    rebuild: takesTag && (inputs as { rebuild?: { type?: string } }).rebuild?.type === "boolean",
    buildIntent: takes("build_intent") && (inputs as { build_intent?: { type?: string } }).build_intent?.type === "string",
    release: takesTag && takesSha,
  };
}

export class GitHubWorkflows {
  /** Parsed workflow blobs by SHA, least recently used first. Failed loads are dropped. */
  private workflowBlobs = new Map<string, Promise<WorkflowFile>>();

  constructor(private transport: GitHubTransport) {}

  /** A result derived from a cached directory must expire with that directory. */
  private workflowListing<T>(kind: string, repository: string, load: () => Promise<T>): Promise<T> {
    const loadedAt = this.transport.listingLoadedAt("workflow-directory", repository);
    const now = this.transport.now();
    const since = loadedAt !== undefined && now - loadedAt < LISTING_TTL_MS ? loadedAt : now;
    return this.transport.listing(kind, repository, load, LISTING_TTL_MS, since);
  }

  /** Active workflows; with Contents: read, only those with a workflow_dispatch trigger. */
  listWorkflows(repository: string): Promise<WorkflowList> {
    return this.workflowListing("workflows", repository, () => this.loadWorkflows(repository));
  }

  private async activeWorkflows(target: Installed): Promise<{ id: number; name: string; path: string; file: string }[]> {
    const token = await this.transport.repositoryToken(target);
    const { items } = await this.transport.paginate(
      `${repoPath(target)}/actions/workflows?per_page=100`,
      token,
      (b) => (b as { workflows: { id: number; name: string; path: string; state: string }[] }).workflows,
      "Listing workflows failed",
    );
    return items
      .filter((w) => w.state === "active")
      .map((w) => ({ id: w.id, name: w.name, path: w.path, file: w.path.split("/").pop()! }));
  }

  private async loadWorkflows(repository: string): Promise<WorkflowList> {
    const target = await this.transport.installedOrThrow(repository);
    const active = await this.activeWorkflows(target);
    const verdicts = await this.transport.withContents(() => this.dispatchableFiles(target, active.map((w) => w.path)));
    const workflows = active.map((w) => ({
      id: w.id,
      name: w.name,
      file: w.file,
      dispatchable: verdicts ? (verdicts.get(w.path) ?? false) : null,
    }));
    return verdicts ? { workflows: workflows.filter((w) => w.dispatchable), filtered: true } : { workflows, filtered: false };
  }

  /** Dispatchability of the given workflow paths. A path missing from .github/workflows (a dynamic workflow) is not dispatchable. */
  private async dispatchableFiles(target: Installed, paths: string[]): Promise<Map<string, boolean>> {
    const wanted = (await this.workflowDirectory(target)).filter((f) => paths.includes(f.path));
    return new Map(await Promise.all(wanted.map(async (f) => [f.path, (await this.workflowFile(target, f.sha)).dispatch] as const)));
  }

  /** The files in .github/workflows on the default branch; none without the directory. Needs Contents: read. */
  private workflowDirectory(target: Installed): Promise<{ path: string; sha: string }[]> {
    return this.transport.listing("workflow-directory", target.fullName, () =>
      orNotFound(
        this.transport.get<{ path: string; sha: string; type: string }[]>(target, "/contents/.github/workflows", "Listing workflow files failed", CONTENTS).then((files) => files.filter((f) => f.type === "file")),
        [],
      ),
    );
  }

  private workflowFile(target: Installed, sha: string): Promise<WorkflowFile> {
    // Blob contents are immutable. Share pending reads too, dropping failures like any other listing.
    const key = sha.toLowerCase();
    const hit = this.workflowBlobs.get(key);
    if (hit) {
      this.workflowBlobs.delete(key);
      this.workflowBlobs.set(key, hit);
      return hit;
    }
    const value = (async () => {
      const blob = await this.transport.get<{ content: string }>(target, `/git/blobs/${sha}`, "Reading workflow file failed", CONTENTS);
      return readWorkflow(Buffer.from(blob.content, "base64").toString("utf8"));
    })();
    this.workflowBlobs.set(key, value);
    while (this.workflowBlobs.size > WORKFLOW_BLOB_LIMIT) this.workflowBlobs.delete(this.workflowBlobs.keys().next().value!);
    value.catch(() => this.workflowBlobs.get(key) === value && this.workflowBlobs.delete(key));
    return value;
  }

  /**
   * The workflow a repository releases through by dispatch (tag last): release.yml, or when there is none, a workflow
   * named Release, if it takes `tag` and `sha` by workflow_dispatch. Null when the repository releases by tag.
   */
  releaseWorkflow(target: Installed): Promise<{ file: string; rebuild: boolean; buildIntent: boolean } | null> {
    return this.workflowListing("release-workflow", target.fullName, async () => {
      const files = await this.workflowDirectory(target);
      if (!files.length) return null;
      // One file is read: release.yml, or the first active dispatchable workflow GitHub lists under the name Release.
      // The directory can hold anything a collaborator pushed, so unrelated workflow files are never read.
      const releaseFile = files.find((f) => f.path === `.github/workflows/${WORKFLOWS.release}`);
      if (releaseFile) {
        const definition = await this.workflowFile(target, releaseFile.sha);
        return definition.release ? { file: WORKFLOWS.release, rebuild: definition.rebuild, buildIntent: definition.buildIntent } : null;
      }
      const candidates = (await this.activeWorkflows(target))
        .filter((w) => w.name === "Release")
        .map((w) => files.find((f) => f.path === w.path))
        .filter((f): f is { path: string; sha: string } => f !== undefined);
      for (const candidate of candidates) {
        const definition = await this.workflowFile(target, candidate.sha);
        if (!definition.dispatch) continue;
        return definition.release
          ? { file: candidate.path.split("/").pop()!, rebuild: definition.rebuild, buildIntent: definition.buildIntent }
          : null;
      }
      return null;
    });
  }

  /**
   * A workflow the contract (RELEASES.md in MaudeCode/.github) names by its file, `name`, if it takes `input` by
   * workflow_dispatch. Only that file is read. Null without one.
   */
  contractWorkflow(target: Installed, name: string, input: "takesTag" | "takesSha"): Promise<string | null> {
    return this.workflowListing(name, target.fullName, async () => {
      const file = (await this.workflowDirectory(target)).find((f) => f.path === `.github/workflows/${name}`);
      return file && (await this.workflowFile(target, file.sha))[input] ? name : null;
    });
  }

  /** The default branch first, then the other branches, then tags. Without Contents: read, only the default branch. */
  listRefs(repository: string): Promise<RefList> {
    return this.transport.listing("refs", repository, () => this.loadRefs(repository));
  }

  private async loadRefs(repository: string): Promise<RefList> {
    const target = await this.transport.installedOrThrow(repository);
    const { default_branch: defaultBranch } = await this.transport.get<{ default_branch: string }>(target, "", "Reading repository failed");
    const names = (b: unknown) => (b as { name: string }[]).map((r) => r.name);
    const listed = await this.transport.withContents(async () => {
      const token = await this.transport.repositoryToken(target, CONTENTS);
      const list = (kind: string) => this.transport.paginate(`${repoPath(target)}/${kind}?per_page=100`, token, names, `Listing ${kind} failed`, REF_PAGE_LIMIT);
      return Promise.all([list("branches"), list("tags")]);
    });
    if (!listed) return { defaultBranch, branches: [defaultBranch], tags: [], available: false, truncated: false };
    const [branches, tags] = listed;
    return {
      defaultBranch,
      branches: [defaultBranch, ...branches.items.filter((b) => b !== defaultBranch)],
      tags: tags.items,
      available: true,
      truncated: branches.truncated || tags.truncated,
    };
  }
}
