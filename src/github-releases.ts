import { signedTag } from "./signing";
import { CONTENTS, CONTENTS_WRITE, GitHubError, orNotFound, repoPath, type GitHubTransport, type Installed } from "./github-transport";
import { WORKFLOWS, type GitHubWorkflows } from "./github-workflows";

/** A tag may be of another tag. Anyone who can push tags decides how deep that goes, and each level is a request. */
const TAG_DEPTH_LIMIT = 5;

/** What a tag's ref points at: a commit, or an annotated tag object. */
export type TagRef = { sha: string; type: string };
export type ReleaseState = {
  defaultBranch: string;
  /** The repository's page on GitHub, the base of its tag and compare links. */
  htmlUrl: string;
  head: { sha: string; message: string; committedAt: string | null; url: string | null };
  /** Every tag name starting with "v". */
  tags: string[];
  /** What each of them points at. */
  refs: Map<string, TagRef>;
  /** The release workflow's file when the repository releases by dispatch (tag last), or null when it releases by tag. */
  workflow: string | null;
  /** The TestFlight Public workflow's file when the repository has one that takes `tag` by dispatch, else null. */
  publicWorkflow: string | null;
  /** The staging deployment and production promotion workflows' files, each when it takes `sha` by dispatch, else null. */
  stagingWorkflow: string | null;
  promoteWorkflow: string | null;
  rebuild: boolean;
  buildIntent: boolean;
};
/** `message` is the first line; `body` is all of it. */
export type UnreleasedCommit = { sha: string; message: string; body: string; author: string | null; committedAt: string | null; url: string | null };

export class GitHubReleases {
  constructor(
    private transport: GitHubTransport,
    private workflows: GitHubWorkflows,
  ) {}

  private defaultHead(target: Installed, branch: string) {
    return this.transport.get<{ sha: string; html_url?: string; commit: { message: string; committer?: { date?: string } } }>(
      target, `/commits/${encodeURIComponent(branch)}`, "Reading the default branch failed", CONTENTS);
  }

  /** Resolve the branch once, then read the declaration at that exact commit. */
  async flagManifest(repository: string, pinned?: string) {
    const target = await this.transport.installedOrThrow(repository);
    let sha = pinned;
    if (!sha) {
      const repo = await this.transport.get<{ default_branch: string }>(target, "", "Reading repository failed");
      sha = (await this.defaultHead(target, repo.default_branch)).sha;
    }
    const file = await orNotFound(
      this.transport.get<{ type: string; encoding: string; content: string; sha: string }>(
        target, `/contents/.github/feature-flags.json?ref=${sha}`, "Reading feature flags failed", CONTENTS),
      null,
    );
    if (!file) return { sha, blob: null, contents: null };
    const contents = file.type === "file" && file.encoding === "base64" && typeof file.content === "string"
      ? Buffer.from(file.content, "base64").toString("utf8") : "";
    return { sha, blob: file.sha, contents };
  }

  /** The default branch's head and the repository's v* tags, read fresh. Needs Contents: read. */
  async releaseState(repository: string): Promise<ReleaseState> {
    const target = await this.transport.installedOrThrow(repository);
    // Resolve the shared permission before starting any reads so a refusal cannot strand sibling requests.
    const token = await this.transport.repositoryToken(target, CONTENTS);
    const [branch, refs, workflow, publicWorkflow, stagingWorkflow, promoteWorkflow] = await Promise.all([
      this.transport
        .get<{ default_branch: string; html_url: string }>(target, "", "Reading repository failed", CONTENTS)
        .then(async (repo) => ({ repo, commit: await this.defaultHead(target, repo.default_branch) })),
      this.transport.paginate(`${repoPath(target)}/git/matching-refs/tags/v?per_page=100`, token, (b) => b as { ref: string; object: TagRef }[], "Listing tags failed"),
      this.workflows.releaseWorkflow(target),
      this.workflows.contractWorkflow(target, WORKFLOWS.testflightPublic, "takesTag"),
      this.workflows.contractWorkflow(target, WORKFLOWS.deployStaging, "takesSha"),
      this.workflows.contractWorkflow(target, WORKFLOWS.promoteProduction, "takesSha"),
    ]);
    const { repo, commit } = branch;
    const tags = new Map(refs.items.map((r) => [r.ref.replace(/^refs\/tags\//, ""), r.object]));
    return {
      defaultBranch: repo.default_branch,
      htmlUrl: repo.html_url,
      head: { sha: commit.sha, message: commit.commit.message.split("\n")[0]!, committedAt: commit.commit.committer?.date ?? null, url: commit.html_url ?? null },
      tags: [...tags.keys()],
      refs: tags,
      workflow: workflow?.file ?? null,
      rebuild: workflow?.rebuild ?? false,
      buildIntent: workflow?.buildIntent ?? false,
      publicWorkflow,
      stagingWorkflow,
      promoteWorkflow,
    };
  }

  /** How many commits `head` is ahead of `base`, and those commits, newest first. */
  async unreleased(repository: string, base: string, head: string): Promise<{ count: number; commits: UnreleasedCommit[] }> {
    const path = `/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
    type Raw = { sha: string; html_url?: string; commit: { message: string; author?: { name?: string; date?: string } } };
    const body = await this.transport.get<{ ahead_by: number; commits?: Raw[] }>(repository, path, "Comparing commits failed", CONTENTS);
    // ponytail: GitHub lists a comparison oldest first, 250 a page; past that the newest are on a later page and only the count is exact.
    const commits = (body.ahead_by <= 250 ? (body.commits ?? []) : []).toReversed();
    return {
      count: body.ahead_by,
      commits: commits.map((c) => ({ sha: c.sha, message: c.commit.message.split("\n")[0]!, body: c.commit.message, author: c.commit.author?.name ?? null, committedAt: c.commit.author?.date ?? null, url: c.html_url ?? null })),
    };
  }

  /** Whether commit `sha` is `head` or an ancestor of it. */
  async isAncestor(repository: string, sha: string, head: string): Promise<boolean> {
    if (sha === head) return true;
    return orNotFound(
      this.transport.get<{ behind_by: number }>(repository, `/compare/${sha}...${head}?per_page=1`, "Comparing commits failed", CONTENTS).then((r) => r.behind_by === 0),
      false,
    );
  }

  /** What a tag's ref points at. Null when there is no such tag. */
  private tagRef(repository: string, tag: string): Promise<TagRef | null> {
    return orNotFound(
      this.transport.get<{ object: TagRef }>(repository, `/git/ref/tags/${encodeURIComponent(tag)}`, "Reading tag failed", CONTENTS).then((r) => r.object),
      null,
    );
  }

  /** The commit `ref` leads to, through annotated tag objects, and the date of the first of those that has one. */
  private async peel(repository: string, ref: TagRef): Promise<{ commit: string; date?: string }> {
    let date: string | undefined;
    let name: string | undefined;
    for (let depth = 0; ref.type === "tag"; depth++) {
      if (depth === TAG_DEPTH_LIMIT) throw new GitHubError(`Tag ${name} is nested more than ${TAG_DEPTH_LIMIT} deep`, null);
      const tag = await this.transport.get<{ tag: string; object: TagRef; tagger?: { date?: string } }>(repository, `/git/tags/${ref.sha}`, "Reading tag failed", CONTENTS);
      name ??= tag.tag;
      date ??= tag.tagger?.date;
      ref = tag.object;
    }
    return { commit: ref.sha, date };
  }

  /** The commit a known tag ref points at, peeling annotated tag objects when needed. */
  async peelTag(repository: string, ref: TagRef): Promise<string> {
    return (await this.peel(repository, ref)).commit;
  }

  /** The commit a tag points at, through an annotated tag object; null when there is no such tag. */
  async taggedCommit(repository: string, tag: string): Promise<string | null> {
    const ref = await this.tagRef(repository, tag);
    return ref && (await this.peel(repository, ref)).commit;
  }

  /**
   * The commit a tag is of, and when the tag was made, in epoch ms: an annotated tag's own date, else its commit's.
   * A lightweight tag on an older commit reads as older than it is, which only brings an automatic patch forward.
   */
  async tagged(repository: string, ref: TagRef, head?: { sha: string; committedAt: string | null }): Promise<{ commit: string; at: number | null }> {
    const { commit, date } = await this.peel(repository, ref);
    const at = date ?? (head?.sha === commit
      ? head.committedAt
      : (await this.transport.get<{ commit: { committer?: { date?: string } } }>(repository, `/commits/${commit}`, "Reading the tagged commit failed", CONTENTS)).commit.committer?.date);
    return { commit, at: at ? Date.parse(at) : null };
  }

  /**
   * Create annotated tag `tag` at `sha`: the tag object, then its ref, which is what starts a tag-triggered workflow.
   * "exists" when the ref is already there. Any other refusal throws with GitHub's message.
   */
  async createTag(repository: string, tag: string, sha: string, message: string): Promise<"created" | "exists"> {
    const target = await this.transport.installedOrThrow(repository);
    const token = await this.transport.repositoryToken(target, CONTENTS_WRITE);
    const signer = this.transport.tagSigner;
    const content = signer ? signedTag(signer, tag, sha, message, this.transport.now()) : { message };
    const object = await this.transport.request("POST", `${repoPath(target)}/git/tags`, token, { tag, object: sha, type: "commit", ...content });
    if (!object.ok) throw await this.transport.fail(object, "Creating the tag failed");
    const ref = await this.transport.request("POST", `${repoPath(target)}/git/refs`, token, { ref: `refs/tags/${tag}`, sha: ((await object.json()) as { sha: string }).sha });
    if (ref.ok) return "created";
    const error = await this.transport.fail(ref, "Creating the tag failed");
    if (ref.status === 422 && /already exists/i.test(error.message)) return "exists";
    throw error;
  }
}
