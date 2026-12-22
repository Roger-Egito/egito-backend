/**
 * The few GitHub REST calls the portfolio function makes, over plain fetch so Node tests
 * can hand it a fake. The token is a fine-grained one for the portfolio repo only, with
 * Contents and Pull requests read/write and Actions read.
 */
import type { HistoryEntry, TreeEntry, TreeFile, WorkflowRun } from './logic.ts';

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface PullRequest {
  number: number;
  html_url: string;
  head: { sha: string };
}

export type MergeResult = 'merged' | 'up to date' | 'conflict';

/** The client's public calls, which actions.ts depends on and tests fake. */
export type GitHubApi = Pick<GitHub, keyof GitHub>;

export class GitHub {
  readonly repo: string;
  private readonly token: string;
  private readonly fetch: typeof fetch;

  /** `repo` is "owner/name". */
  constructor(repo: string, token: string, fetchImpl: typeof fetch = fetch) {
    this.repo = repo;
    this.token = token;
    this.fetch = fetchImpl;
  }

  private async call<T>(method: string, path: string, body?: unknown, allowed: number[] = []): Promise<{ status: number; data: T }> {
    const response = await this.fetch(`https://api.github.com/repos/${this.repo}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok && !allowed.includes(response.status)) {
      const detail = ((await response.json().catch(() => ({}))) as { message?: string }).message ?? response.statusText;
      throw new GitHubError(response.status, `GitHub ${method} ${path}: ${response.status} ${detail}`);
    }
    const data = response.status === 204 ? (null as T) : ((await response.json().catch(() => null)) as T);
    return { status: response.status, data };
  }

  /** The commit a branch points at, or null if there's no such branch. */
  async branchSha(branch: string): Promise<string | null> {
    const { status, data } = await this.call<{ object: { sha: string } }>('GET', `/git/ref/heads/${branch}`, undefined, [404]);
    return status === 404 ? null : data.object.sha;
  }

  async createBranch(branch: string, sha: string): Promise<void> {
    await this.call('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha });
  }

  /** Moves a branch forward. Fails if it isn't a fast-forward, so nobody's commit is lost. */
  async moveBranch(branch: string, sha: string): Promise<void> {
    await this.call('PATCH', `/git/refs/heads/${branch}`, { sha, force: false });
  }

  /** Merges `head` into `base` on GitHub, like `git merge` with a merge commit. */
  async merge(base: string, head: string, message: string): Promise<MergeResult> {
    const { status } = await this.call('POST', '/merges', { base, head, commit_message: message }, [409]);
    return status === 201 ? 'merged' : status === 204 ? 'up to date' : 'conflict';
  }

  async commit(sha: string): Promise<{ tree: string; parents: string[] }> {
    const { data } = await this.call<{ tree: { sha: string }; parents: { sha: string }[] }>('GET', `/git/commits/${sha}`);
    return { tree: data.tree.sha, parents: data.parents.map((p) => p.sha) };
  }

  /** Every file in a commit's tree, by path. */
  async files(commitSha: string): Promise<Map<string, TreeFile>> {
    const { tree } = await this.commit(commitSha);
    const { data } = await this.call<{ tree: (TreeFile & { type: string })[]; truncated: boolean }>('GET', `/git/trees/${tree}?recursive=1`);
    if (data.truncated) throw new Error('The repo tree is too large to read in one call');
    return new Map(data.tree.filter((entry) => entry.type === 'blob').map((entry) => [entry.path, { path: entry.path, sha: entry.sha, mode: entry.mode, size: entry.size }]));
  }

  /** A blob's bytes, as base64. */
  async blob(sha: string): Promise<string> {
    const { data } = await this.call<{ content: string; encoding: string }>('GET', `/git/blobs/${sha}`);
    if (data.encoding !== 'base64') throw new Error(`Unexpected blob encoding ${data.encoding}`);
    return data.content;
  }

  async createBlob(base64: string): Promise<string> {
    const { data } = await this.call<{ sha: string }>('POST', '/git/blobs', { content: base64, encoding: 'base64' });
    return data.sha;
  }

  async createTree(baseTree: string, entries: TreeEntry[]): Promise<string> {
    const { data } = await this.call<{ sha: string }>('POST', '/git/trees', { base_tree: baseTree, tree: entries });
    return data.sha;
  }

  /**
   * A commit on top of `parent`. Given an author, the commit names them, and the token's
   * account stays its committer, the one who sent it.
   */
  async createCommit(message: string, tree: string, parent: string, author?: { name: string; email: string }): Promise<string> {
    const { data } = await this.call<{ sha: string }>('POST', '/git/commits', { message, tree, parents: [parent], ...(author ? { author } : {}) });
    return data.sha;
  }

  /** The newest commits on a branch that touched a path (a file, or everything in a folder). */
  async history(branch: string, path: string | null, limit: number): Promise<HistoryEntry[]> {
    const { data } = await this.call<{ sha: string; html_url: string; commit: { message: string; author: { name: string; date: string } } }[]>(
      'GET',
      `/commits?sha=${encodeURIComponent(branch)}${path === null ? '' : `&path=${encodeURIComponent(path)}`}&per_page=${limit}`,
    );
    return data.map((entry) => ({ sha: entry.sha, message: entry.commit.message, author: entry.commit.author.name, date: entry.commit.author.date, url: entry.html_url }));
  }

  /** The paths a commit changed, compared to its first parent. GitHub lists the first 300. */
  async touched(sha: string): Promise<string[]> {
    const { data } = await this.call<{ files?: { filename: string }[] }>('GET', `/commits/${sha}`);
    return (data.files ?? []).map((file) => file.filename);
  }

  /** The open pull request from `head` into `base`, if there is one. */
  async openPull(head: string, base: string): Promise<PullRequest | null> {
    const owner = this.repo.split('/')[0];
    const { data } = await this.call<PullRequest[]>('GET', `/pulls?state=open&head=${owner}:${head}&base=${base}`);
    return data[0] ?? null;
  }

  async createPull(head: string, base: string, title: string, body: string): Promise<PullRequest> {
    const { data } = await this.call<PullRequest>('POST', '/pulls', { head, base, title, body });
    return data;
  }

  /** Merges a pull request, only if its head is still `sha` (the commit whose checks passed). */
  async mergePull(number: number, sha: string, title: string): Promise<string> {
    const { data } = await this.call<{ sha: string }>('PUT', `/pulls/${number}/merge`, { merge_method: 'merge', sha, commit_title: title });
    return data.sha;
  }

  /** The newest run of a workflow on a commit. */
  async latestRun(workflow: string, sha: string): Promise<WorkflowRun | undefined> {
    const { data } = await this.call<{ workflow_runs: WorkflowRun[] }>('GET', `/actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=1`, undefined, [404]);
    return data?.workflow_runs?.[0];
  }

  /** The newest commit two refs share, where `head` last met `base`. */
  async mergeBase(base: string, head: string): Promise<string> {
    const { data } = await this.call<{ merge_base_commit: { sha: string } }>('GET', `/compare/${base}...${head}`);
    return data.merge_base_commit.sha;
  }

  /** Files that differ between two refs. */
  async changedFiles(base: string, head: string): Promise<{ path: string; status: string }[]> {
    const { data } = await this.call<{ files?: { filename: string; status: string }[] }>('GET', `/compare/${base}...${head}`);
    return (data.files ?? []).map((file) => ({ path: file.filename, status: file.status }));
  }
}
