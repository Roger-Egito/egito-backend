/**
 * The portfolio function's rules, with no Deno APIs, so Node tests import it directly:
 * roles and what each one may do, which repo paths can change, turning saved changes into
 * one commit, and the commit message.
 */

export const ROLES = ['owner', 'admin', 'moderator', 'editor'] as const;
export type Role = (typeof ROLES)[number];

const RANK: Record<Role, number> = { owner: 4, admin: 3, moderator: 2, editor: 1 };

/** True when `role` is `least` or higher. No role is below every role. */
export function atLeast(role: Role | null, least: Role): boolean {
  return role !== null && RANK[role] >= RANK[least];
}

export const ACTIONS = ['content', 'commit', 'status', 'restore', 'publish', 'analytics', 'history', 'version', 'pending', 'words'] as const;
export type Action = (typeof ACTIONS)[number];

/**
 * The lowest role allowed to run each action. Changes are marked ready, then approved by an
 * Admin (the review and board migrations), and the Owner publishes them: commit puts the
 * approved ones on draft, and publish takes draft live once its build check passes.
 */
export const ACTION_ROLE: Record<Action, Role> = {
  content: 'editor',
  commit: 'owner',
  status: 'editor',
  restore: 'editor',
  publish: 'owner',
  analytics: 'admin',
  history: 'editor',
  version: 'editor',
  pending: 'editor',
  words: 'editor',
};

export function isAction(value: unknown): value is Action {
  return typeof value === 'string' && (ACTIONS as readonly string[]).includes(value);
}

export const GAMES_DIR = 'src/content/games';
export const ORDER_PATH = `${GAMES_DIR}/order.json`;
/** The games that play behind the hero. Any member may change it, like the order, so deleting a game can take it out. */
export const HERO_PATH = `${GAMES_DIR}/hero.json`;
/** The hero's encoded clips, <slug>-<height>.mp4. The repo's encode script writes them, never the panel. */
const HERO_CLIP = /^src\/assets\/hero\/([a-z0-9]+(?:-[a-z0-9]+)*)-\d+\.mp4$/;
export const TAGS_PATH = 'src/config/tags.json';
export const CONFIG_PATHS = ['src/config/theme.json', 'src/config/site.json', TAGS_PATH, 'src/config/cvs.json'] as const;
export const BANNER_PATH = 'src/assets/banner.webp';

const SLUG = '[a-z0-9]+(?:-[a-z0-9]+)*';
const GAME_FILE = new RegExp(`^${GAMES_DIR}/(${SLUG})\\.(?:mdx|webp|mp4)$`);
const GAME_MEDIA = new RegExp(`^${GAMES_DIR}/(${SLUG})/[a-z0-9]+(?:[_-][a-z0-9]+)*\\.(?:webp|mp4)$`);
/** A tag's logo. WebP only, since an SVG can carry scripts. */
const TAG_LOGO = new RegExp(`^src/assets/tags/${SLUG}\\.webp$`);
const CV = /^public\/[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*\.pdf$/;

/**
 * The lowest role that may change a path of the portfolio repo, or null if nobody may.
 * The same list as portfolio_path_role() in the portfolio migration, which gates what can
 * be saved. This copy is the commit's second guard. test/portfolio-paths.test.ts runs
 * both on the same paths so they can't drift apart.
 */
export function requiredRole(path: string): Role | null {
  if (path === ORDER_PATH || path === HERO_PATH || GAME_FILE.test(path) || GAME_MEDIA.test(path)) return 'editor';
  if ((CONFIG_PATHS as readonly string[]).includes(path) || path === BANNER_PATH || TAG_LOGO.test(path) || CV.test(path)) return 'admin';
  return null;
}

/** The folder beside the games' own, for pictures and clips any page can use. */
const SHARED = 'shared';

/** The game a path belongs to (its page, cover, clip or folder), or null. */
export function gameOf(path: string): string | null {
  const folder = GAME_MEDIA.exec(path)?.[1];
  return GAME_FILE.exec(path)?.[1] ?? (folder && folder !== SHARED ? folder : null);
}

/** The games with encoded hero clips, the ones hero.json can list. */
export function heroReady(paths: Iterable<string>): string[] {
  const slugs = new Set<string>();
  for (const path of paths) {
    const slug = HERO_CLIP.exec(path)?.[1];
    if (slug) slugs.add(slug);
  }
  return [...slugs].sort();
}

export const isSlug = (value: unknown): value is string => typeof value === 'string' && new RegExp(`^${SLUG}$`).test(value);

export const gamePagePath = (slug: string) => `${GAMES_DIR}/${slug}.mdx`;

/** Files the panel edits as text. Everything else it can change is an upload. */
export const isTextPath = (path: string) => /\.(?:mdx|json)$/.test(path);

/** What the panel loads to edit: game pages, the order, and the config files. */
export function isEditableText(path: string): boolean {
  return isTextPath(path) && requiredRole(path) !== null;
}

export function contentTypeOf(path: string): string {
  if (path.endsWith('.webp')) return 'image/webp';
  if (path.endsWith('.mp4')) return 'video/mp4';
  if (path.endsWith('.pdf')) return 'application/pdf';
  if (path.endsWith('.json')) return 'application/json';
  return 'text/plain';
}

/** A game's files in a tree: its page, cover and clip, and everything in its folder. */
export function gameFiles(slug: string, paths: Iterable<string>): string[] {
  return [...paths].filter((path) => gameOf(path) === slug).sort();
}

// Saved changes --------------------------------------------------------------------------

export type ChangeKind = 'text' | 'file' | 'delete';

/** A row of portfolio_changes. */
export interface Change {
  path: string;
  kind: ChangeKind;
  content: string | null;
  baseSha: string | null;
  updatedBy: string | null;
  updatedAt: string;
  /** When an Admin approved it for publishing, or null. */
  approvedAt: string | null;
  /** The library's CV that a PDF was built from. Null for any other file. */
  cv: CvPdf | null;
}

/** A CV, and the versions of its text and its layout that a PDF of it has. */
export interface CvPdf {
  id: string;
  version: number;
  layoutId: string | null;
  layoutVersion: number | null;
}

/** A file in a git tree, as the Git Data API lists it. */
export interface TreeFile {
  path: string;
  sha: string;
  mode: string;
  size?: number;
}

/**
 * Splits saved changes into what may be committed and what's outside the allowlist. The
 * database refuses those already, so a skipped path means something got past it.
 */
export function allowedChanges(changes: Change[]): { allowed: Change[]; skipped: string[] } {
  const allowed = changes.filter((change) => requiredRole(change.path) !== null);
  const skipped = changes.filter((change) => requiredRole(change.path) === null).map((change) => change.path);
  return { allowed, skipped };
}

/**
 * Changes made to a file that moved on since it was opened: the file's SHA on draft is no
 * longer the one the editor started from. A new file conflicts if it now exists. Deleting
 * a file that's already gone is no conflict.
 */
export function conflicts(changes: Change[], tree: Map<string, TreeFile>): string[] {
  return changes
    .filter((change) => {
      const current = tree.get(change.path)?.sha ?? null;
      if (change.kind === 'delete' && current === null) return false;
      return current !== change.baseSha;
    })
    .map((change) => change.path);
}

/** A tree entry for the Git Data API's create-a-tree call. A null sha deletes the path. */
export interface TreeEntry {
  path: string;
  mode: string;
  type: 'blob';
  sha?: string | null;
  content?: string;
}

/**
 * The tree entries for a commit. Text goes inline, uploads by the blob SHA already
 * created for them (`blobs`, by path), deletes as a null SHA. Files keep their mode.
 * Deleting what's already gone needs no entry.
 */
export function treeEntries(changes: Change[], tree: Map<string, TreeFile>, blobs: Map<string, string>): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const change of changes) {
    const mode = tree.get(change.path)?.mode ?? '100644';
    if (change.kind === 'text') entries.push({ path: change.path, mode, type: 'blob', content: change.content ?? '' });
    else if (change.kind === 'file') {
      const sha = blobs.get(change.path);
      if (!sha) throw new Error(`No blob was made for ${change.path}`);
      entries.push({ path: change.path, mode, type: 'blob', sha });
    } else if (tree.has(change.path)) entries.push({ path: change.path, mode, type: 'blob', sha: null });
  }
  return entries;
}

// The game order -------------------------------------------------------------------------

export function parseOrder(json: string): string[] {
  const order: unknown = JSON.parse(json);
  if (!Array.isArray(order) || !order.every(isSlug)) throw new Error(`${ORDER_PATH} isn't a list of slugs`);
  return order;
}

export const formatOrder = (order: string[]) => `${JSON.stringify(order, null, 2)}\n`;

/** The order with `slug` back at `position`, or at the end if the list got shorter. */
export function insertAt(order: string[], slug: string, position: number): string[] {
  const without = order.filter((s) => s !== slug);
  const at = Math.min(Math.max(position, 0), without.length);
  return [...without.slice(0, at), slug, ...without.slice(at)];
}

/**
 * Games a commit deletes (their page is deleted) with where they stood in the order before
 * it, so a restore can put them back there.
 */
export function deletedGames(changes: Change[], orderBefore: string[]): { slug: string; position: number; deletedBy: string | null }[] {
  return changes.flatMap((change) => {
    const slug = gameOf(change.path);
    if (change.kind !== 'delete' || !slug || change.path !== gamePagePath(slug)) return [];
    const index = orderBefore.indexOf(slug);
    return [{ slug, position: index === -1 ? orderBefore.length : index, deletedBy: change.updatedBy }];
  });
}

/** Games a commit brings back (their page is written where none was). */
export function createdGames(changes: Change[], tree: Map<string, TreeFile>): string[] {
  return changes.flatMap((change) => {
    const slug = gameOf(change.path);
    return change.kind === 'text' && slug && change.path === gamePagePath(slug) && !tree.has(change.path) ? [slug] : [];
  });
}

// The commit message ---------------------------------------------------------------------

/** The `title:` of a game page's frontmatter, if it has one on a single line. */
export function titleOf(mdx: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(mdx)?.[1];
  const line = frontmatter?.split(/\r?\n/).find((l) => /^title:\s*\S/.test(l));
  if (!line) return null;
  return line.replace(/^title:\s*/, '').replace(/^(["'])(.*)\1$/, '$2').trim() || null;
}

/**
 * What one commit changed, as a short imperative line naming who made the changes, like
 * "Update Cursed Blight page (Ana)". `titles` maps a game's slug to its title. `names`
 * maps a user id to the name to show.
 */
export function commitMessage(changes: Change[], tree: Map<string, TreeFile>, titles: Map<string, string>, names: Map<string, string>): string {
  const parts = new Map<string, string>();
  const games = new Set<string>();
  for (const change of changes) {
    const slug = gameOf(change.path);
    if (slug) {
      games.add(slug);
      continue;
    }
    if (change.path === ORDER_PATH) parts.set('order', 'Reorder games');
    else if (change.path === HERO_PATH) parts.set('hero', 'Change the hero games');
    else if (change.path === 'src/config/theme.json') parts.set('theme', 'Update theme colors');
    else if (change.path === 'src/config/site.json') parts.set('site', 'Update site info');
    else if (change.path === TAGS_PATH || TAG_LOGO.test(change.path)) parts.set('tags', 'Update tags');
    else if (change.path === BANNER_PATH) parts.set('banner', 'Update header background');
    else if (GAME_MEDIA.test(change.path)) parts.set('shared', 'Update shared media');
    else parts.set('cvs', 'Update CVs');
  }
  for (const slug of [...games].sort()) {
    const page = gamePagePath(slug);
    const pageChange = changes.find((change) => change.path === page);
    const verb = pageChange?.kind === 'delete' ? 'Delete' : pageChange?.kind === 'text' && !tree.has(page) ? 'Add' : 'Update';
    parts.set(`game:${slug}`, `${verb} ${titles.get(slug) ?? slug} page`);
  }

  const lines = [...parts.values()];
  const summary =
    lines.length <= 2
      ? lines.map((line, i) => (i === 0 ? line : line[0].toLowerCase() + line.slice(1))).join(' and ')
      : `Update ${lines.length} parts of the site`;
  const who = authorsOf(changes, names);
  return who.length ? `${summary} (${who.join(', ')})` : summary;
}

/**
 * The names of the people who saved the changes, sorted. `names` maps a user id to the name to
 * show. What Claude saved for someone counts as theirs: Claude is never named in a commit.
 */
export function authorsOf(changes: Change[], names: Map<string, string>): string[] {
  return [...new Set(changes.map((change) => change.updatedBy).filter((id) => id !== null))]
    .map((id) => names.get(id))
    .filter((name): name is string => Boolean(name))
    .sort();
}

/**
 * The address commits made for panel members carry as their author's. A .invalid domain
 * can never be a real one (RFC 2606), so GitHub can't link it to anyone's account.
 */
export const PANEL_AUTHOR_EMAIL = 'panel@portfolio.invalid';

// History --------------------------------------------------------------------------------

/** A commit as the history lists it. */
export interface HistoryEntry {
  sha: string;
  message: string;
  author: string;
  date: string;
  url: string;
  /** What the commit changed, in the site history's three groups. Only the site history has it. */
  touched?: Touched;
}

/** Which of the panel's groups a commit changed: the site settings, which games, and the code. */
export interface Touched {
  settings: boolean;
  games: string[];
  code: boolean;
}

export function touchedBy(paths: string[]): Touched {
  const games = new Set<string>();
  let settings = false;
  let code = false;
  for (const path of paths) {
    const game = gameOf(path);
    if (game) games.add(game);
    else if (requiredRole(path) !== null) settings = true;
    else code = true;
  }
  return { settings, games: [...games].sort(), code };
}

/** Code files the history lists without their text. Lock files are machine-written, and a large file is too long to read in a diff. */
export const CODE_SIZE_LIMIT = 200_000;
const LOCK_FILE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|deno\.lock|[^/]+\.lock)$/;
const BINARY_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|mp4|webm|mov|mp3|ogg|wav|pdf|zip|gz|woff2?|ttf|otf|eot|wasm|glb|gltf|bin|psd|blend|unitypackage)$/i;

/** How many code files of one commit get their text. A commit with more (like the first one) lists the rest by name. */
export const CODE_FILES_LIMIT = 50;

export type Omitted = 'lock' | 'binary' | 'large' | 'many';

export function omittedCode(path: string, size: number | undefined): Omitted | null {
  if (LOCK_FILE.test(path)) return 'lock';
  if (BINARY_FILE.test(path)) return 'binary';
  if ((size ?? 0) > CODE_SIZE_LIMIT) return 'large';
  return null;
}

/** The repo paths whose commits make up a game's history: its page, cover, clip and folder. */
export function historyPaths(slug: string): string[] {
  return [gamePagePath(slug), `${GAMES_DIR}/${slug}.webp`, `${GAMES_DIR}/${slug}.mp4`, `${GAMES_DIR}/${slug}`];
}

/** Several paths' commit lists as one, newest first, each commit once, at most `limit` long. */
export function mergeHistory(lists: HistoryEntry[][], limit: number): HistoryEntry[] {
  const bySha = new Map(lists.flat().map((entry) => [entry.sha, entry]));
  return [...bySha.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
}

export type FileStatus = 'added' | 'modified' | 'removed';

/**
 * The files a commit changed compared to its parent, among those `keep` accepts, sorted.
 * Trees map paths to files, as GitHub.files() reads them.
 */
export function changedBetween(before: Map<string, TreeFile>, after: Map<string, TreeFile>, keep: (path: string) => boolean): { path: string; status: FileStatus }[] {
  const paths = new Set([...before.keys(), ...after.keys()].filter(keep));
  return [...paths]
    .sort()
    .flatMap((path): { path: string; status: FileStatus }[] => {
      const was = before.get(path)?.sha;
      const is = after.get(path)?.sha;
      if (was === is) return [];
      return [{ path, status: was === undefined ? 'added' : is === undefined ? 'removed' : 'modified' }];
    });
}

/** The name a member goes by in commit messages: their display name, else their email's local part. */
export function nameOf(member: { displayName: string; email: string | null }): string {
  return member.displayName.trim() || member.email?.split('@')[0] || '';
}

// Draft status ---------------------------------------------------------------------------

export type ChecksState = 'success' | 'failure' | 'pending' | 'missing';

/** A run of checks.yml, as the Actions API lists it. */
export interface WorkflowRun {
  status: string;
  conclusion: string | null;
  html_url: string;
}

/** The checks' state for a commit, from the newest run of checks.yml on it. */
export function checksState(run: WorkflowRun | undefined): ChecksState {
  if (!run) return 'missing';
  if (run.status !== 'completed') return 'pending';
  return run.conclusion === 'success' ? 'success' : 'failure';
}

// Bytes ----------------------------------------------------------------------------------

/** Base64 for the GitHub API, in chunks so large uploads don't overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** GitHub's base64 comes wrapped in newlines. */
export function fromBase64(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
