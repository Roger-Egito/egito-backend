/**
 * What each action of the portfolio function does, written against two ports: GitHub
 * (github.ts) and Store (the database and the media bucket). index.ts plugs in the real
 * ones. Tests plug in fakes, so this file has no Deno APIs either.
 */
import type { GitHubApi } from './github.ts';
import {
  type Change,
  type ChecksState,
  type Role,
  allowedChanges,
  checksState,
  commitMessage,
  conflicts,
  contentTypeOf,
  createdGames,
  deletedGames,
  formatOrder,
  fromBase64,
  gameFiles,
  gameOf,
  gamePagePath,
  insertAt,
  isEditableText,
  isTextPath,
  nameOf,
  ORDER_PATH,
  parseOrder,
  requiredRole,
  titleOf,
  toBase64,
  treeEntries,
} from './logic.ts';

export const MAIN = 'main';
export const DRAFT = 'draft';
export const CHECKS_WORKFLOW = 'checks.yml';

export interface Member {
  userId: string;
  role: Role;
  displayName: string;
  email: string | null;
}

export interface Deletion {
  slug: string;
  commitSha: string;
  position: number;
}

/** A change to save, as the panel would save it. */
export interface NewChange {
  path: string;
  kind: 'text' | 'file';
  content: string | null;
  baseSha: string | null;
}

export interface Store {
  /** Every saved change. */
  changes(): Promise<Change[]>;
  /** An upload waiting in the media bucket. */
  media(path: string): Promise<Uint8Array>;
  members(): Promise<Member[]>;
  deletion(slug: string): Promise<Deletion | null>;
  /** Saves changes as the caller, so the database's checks apply. Uploads go first. */
  save(changes: NewChange[], uploads: { path: string; bytes: Uint8Array; contentType: string }[]): Promise<void>;
  /** Clears committed changes and their uploads, unless someone saved them again since. */
  clear(changes: Change[]): Promise<void>;
  recordDeletions(rows: { slug: string; commitSha: string; position: number; deletedBy: string | null }[]): Promise<void>;
  forgetDeletions(slugs: string[]): Promise<void>;
}

/** A refusal the panel should show as is, with the HTTP status to send. */
export class Refusal extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const decodeText = (base64: string) => new TextDecoder().decode(fromBase64(base64));

/** The branch the panel works on: draft if it exists, else main. */
async function workingBranch(gh: GitHubApi): Promise<{ branch: string; sha: string }> {
  const draft = await gh.branchSha(DRAFT);
  if (draft) return { branch: DRAFT, sha: draft };
  const main = await gh.branchSha(MAIN);
  if (!main) throw new Error(`The repo has no ${MAIN} branch`);
  return { branch: MAIN, sha: main };
}

// content ----------------------------------------------------------------------------

export interface ContentResult {
  branch: string;
  sha: string;
  files: { path: string; sha: string; content: string }[];
  media: { path: string; sha: string; size: number | undefined }[];
}

/** The files the panel edits, with their SHAs, and the media it may replace. */
export async function content(gh: GitHubApi): Promise<ContentResult> {
  const { branch, sha } = await workingBranch(gh);
  const tree = await gh.files(sha);
  const editable = [...tree.values()].filter((file) => isEditableText(file.path));
  const files = await Promise.all(editable.map(async (file) => ({ path: file.path, sha: file.sha, content: decodeText(await gh.blob(file.sha)) })));
  const media = [...tree.values()]
    .filter((file) => !isTextPath(file.path) && requiredRole(file.path) !== null)
    .map((file) => ({ path: file.path, sha: file.sha, size: file.size }));
  return { branch, sha, files, media };
}

// commit -----------------------------------------------------------------------------

export interface CommitResult {
  commit: string | null;
  message: string | null;
  files: string[];
  skipped: string[];
  pull: { number: number; url: string } | null;
}

/**
 * Commits the saved changes to draft as one commit: main is merged into draft first (or
 * draft made from main), files that changed since they were opened stop the commit, and
 * the draft → main pull request is opened if it isn't already. Given `only`, it commits
 * just the changes to those paths and leaves the rest saved. Which changes can go without
 * which is the panel's call (groups.ts there), and the draft's build check backs it up.
 */
export async function commit(gh: GitHubApi, store: Store, only?: string[]): Promise<CommitResult> {
  const saved = await store.changes();
  const { allowed, skipped } = allowedChanges(only ? saved.filter((change) => only.includes(change.path)) : saved);
  if (allowed.length === 0) return { commit: null, message: null, files: [], skipped, pull: null };

  const main = await gh.branchSha(MAIN);
  if (!main) throw new Error(`The repo has no ${MAIN} branch`);
  if (!(await gh.branchSha(DRAFT))) await gh.createBranch(DRAFT, main);
  else if ((await gh.merge(DRAFT, MAIN, `Merge ${MAIN} into ${DRAFT}`)) === 'conflict') {
    throw new Refusal(409, `${DRAFT} conflicts with ${MAIN}. Roger has to merge them by hand before the next commit.`);
  }
  const head = (await gh.branchSha(DRAFT))!;
  const tree = await gh.files(head);

  const stale = conflicts(allowed, tree);
  if (stale.length) {
    throw new Refusal(409, 'Some files changed on the site since they were opened. Open them again and redo the edit.', { files: stale });
  }

  const blobs = new Map<string, string>();
  for (const change of allowed.filter((c) => c.kind === 'file')) {
    blobs.set(change.path, await gh.createBlob(toBase64(await store.media(change.path))));
  }
  const entries = treeEntries(allowed, tree, blobs);
  const files = entries.map((entry) => entry.path);
  if (entries.length === 0) {
    await store.clear(allowed);
    return { commit: null, message: null, files, skipped, pull: null };
  }

  const orderBefore = tree.has(ORDER_PATH) ? parseOrder(decodeText(await gh.blob(tree.get(ORDER_PATH)!.sha))) : [];
  const titles = await gameTitles(gh, allowed, tree);
  const names = new Map((await store.members()).map((member) => [member.userId, nameOf(member)]));
  const message = commitMessage(allowed, tree, titles, names);

  const { tree: baseTree } = await gh.commit(head);
  const sha = await gh.createCommit(message, await gh.createTree(baseTree, entries), head);
  await gh.moveBranch(DRAFT, sha);

  const deleted = deletedGames(allowed, orderBefore).filter((game) => tree.has(gamePagePath(game.slug)));
  if (deleted.length) await store.recordDeletions(deleted.map((game) => ({ ...game, commitSha: sha })));
  const restored = createdGames(allowed, tree);
  if (restored.length) await store.forgetDeletions(restored);

  const pull = (await gh.openPull(DRAFT, MAIN)) ?? (await gh.createPull(DRAFT, MAIN, 'Publish the draft', 'Changes saved in the admin panel. Publish from the panel once checks pass.'));
  await store.clear(allowed);
  return { commit: sha, message, files, skipped, pull: { number: pull.number, url: pull.html_url } };
}

/** Each changed game's title, from its saved page or, failing that, the page on draft. */
async function gameTitles(gh: GitHubApi, changes: Change[], tree: Map<string, { sha: string }>): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  for (const slug of new Set(changes.map((change) => gameOf(change.path)).filter((slug) => slug !== null))) {
    const page = gamePagePath(slug);
    const saved = changes.find((change) => change.path === page && change.kind === 'text')?.content;
    const onDraft = tree.get(page);
    const mdx = saved ?? (onDraft ? decodeText(await gh.blob(onDraft.sha)) : null);
    const title = mdx && titleOf(mdx);
    if (title) titles.set(slug, title);
  }
  return titles;
}

// status -----------------------------------------------------------------------------

export interface StatusResult {
  draft: string | null;
  pull: { number: number; url: string } | null;
  checks: ChecksState;
  checksUrl: string | null;
  files: { path: string; status: string }[];
}

/** The draft's state: its pull request, its checks, and what it changes. */
export async function status(gh: GitHubApi): Promise<StatusResult> {
  const draft = await gh.branchSha(DRAFT);
  if (!draft) return { draft: null, pull: null, checks: 'missing', checksUrl: null, files: [] };
  const [pull, run, files] = await Promise.all([gh.openPull(DRAFT, MAIN), gh.latestRun(CHECKS_WORKFLOW, draft), gh.changedFiles(MAIN, DRAFT)]);
  return {
    draft,
    pull: pull && { number: pull.number, url: pull.html_url },
    checks: checksState(run),
    checksUrl: run?.html_url ?? null,
    files,
  };
}

// publish ----------------------------------------------------------------------------

/** Merges the draft pull request into main, only once its checks are green. */
export async function publish(gh: GitHubApi): Promise<{ merged: string; pull: number }> {
  const pull = await gh.openPull(DRAFT, MAIN);
  if (!pull) throw new Refusal(409, 'There is nothing to publish.');
  const state = checksState(await gh.latestRun(CHECKS_WORKFLOW, pull.head.sha));
  if (state !== 'success') {
    throw new Refusal(409, state === 'pending' ? 'Checks are still running.' : state === 'missing' ? 'Checks haven\'t run on the draft yet.' : 'Checks failed on the draft.', { checks: state });
  }
  const merged = await gh.mergePull(pull.number, pull.head.sha, 'Publish draft');
  return { merged, pull: pull.number };
}

// restore ----------------------------------------------------------------------------

/**
 * Saves a deleted game's files back as changes, from the commit before the one that
 * deleted it, with its slug back at its old place in the order. Commit and publish then
 * bring it back like any other edit.
 */
export async function restore(gh: GitHubApi, store: Store, slug: string): Promise<{ files: string[] }> {
  const deletion = await store.deletion(slug);
  if (!deletion) throw new Refusal(404, `${slug} isn't in the deleted games.`);

  const { sha } = await workingBranch(gh);
  const current = await gh.files(sha);
  if (current.has(gamePagePath(slug))) throw new Refusal(409, `${slug} is on the site already.`);

  const [parent] = (await gh.commit(deletion.commitSha)).parents;
  if (!parent) throw new Error(`${deletion.commitSha} has no parent`);
  const before = await gh.files(parent);
  const paths = gameFiles(slug, before.keys());
  if (!paths.includes(gamePagePath(slug))) throw new Error(`${slug}'s page isn't in ${parent}`);

  const changes: NewChange[] = [];
  const uploads: { path: string; bytes: Uint8Array; contentType: string }[] = [];
  for (const path of paths) {
    const base64 = await gh.blob(before.get(path)!.sha);
    if (isTextPath(path)) changes.push({ path, kind: 'text', content: decodeText(base64), baseSha: null });
    else {
      uploads.push({ path, bytes: fromBase64(base64), contentType: contentTypeOf(path) });
      changes.push({ path, kind: 'file', content: null, baseSha: null });
    }
  }

  // The order the panel would commit next: a saved one if there is, else the one on the site.
  const savedOrder = (await store.changes()).find((change) => change.path === ORDER_PATH && change.kind === 'text');
  const siteOrder = current.get(ORDER_PATH);
  const order = savedOrder?.content != null ? parseOrder(savedOrder.content) : siteOrder ? parseOrder(decodeText(await gh.blob(siteOrder.sha))) : [];
  changes.push({
    path: ORDER_PATH,
    kind: 'text',
    content: formatOrder(insertAt(order, slug, deletion.position)),
    baseSha: savedOrder ? savedOrder.baseSha : (siteOrder?.sha ?? null),
  });

  await store.save(changes, uploads);
  return { files: changes.map((change) => change.path) };
}
