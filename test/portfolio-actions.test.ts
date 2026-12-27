/**
 * The portfolio function's actions (supabase/functions/portfolio/actions.ts) against an
 * in-memory git with GitHub's calls, and an in-memory store in place of Supabase.
 */
import { beforeEach, describe, expect, test } from 'vitest';
import { commit, content, type Deletion, history, type Member, type NewChange, pending, publish, Refusal, restore, status, type Store, version, words } from '../supabase/functions/portfolio/actions.ts';
import type { GitHubApi, MergeResult, PullRequest } from '../supabase/functions/portfolio/github.ts';
import { type Change, type CvPdf, fromBase64, PANEL_AUTHOR_EMAIL, toBase64, type TreeEntry, type TreeFile, type WorkflowRun } from '../supabase/functions/portfolio/logic.ts';
import { wordPattern } from '../supabase/functions/portfolio/words.ts';

const text = (s: string) => toBase64(new TextEncoder().encode(s));
const untext = (base64: string) => new TextDecoder().decode(fromBase64(base64));

interface Commit {
  tree: string;
  parents: string[];
  message: string;
  author?: { name: string; email: string };
}

/** Just enough of git and GitHub: blobs, trees, commits, branches, merges, pull requests, workflow runs. */
class FakeGitHub implements GitHubApi {
  repo = 'roger/portfolio';
  blobs = new Map<string, string>();
  trees = new Map<string, Map<string, TreeFile>>();
  commits = new Map<string, Commit>();
  branches = new Map<string, string>();
  pulls: (PullRequest & { open: boolean; head_ref: string })[] = [];
  runs = new Map<string, WorkflowRun>();
  merges: { number: number; sha: string }[] = [];
  private next = 0;

  private id() {
    return (++this.next).toString(16).padStart(40, '0');
  }

  addBlob(base64: string) {
    const sha = this.id();
    this.blobs.set(sha, base64);
    return sha;
  }

  private addTree(files: Map<string, TreeFile>) {
    const sha = this.id();
    this.trees.set(sha, files);
    return sha;
  }

  /** A commit with these files (text, or bytes as base64 prefixed "b64:"), on top of `parent`'s tree. */
  write(branch: string, files: Record<string, string | null>, message = 'Edit') {
    const parent = this.branches.get(branch);
    const tree = new Map(parent ? this.trees.get(this.commits.get(parent)!.tree)! : []);
    for (const [path, value] of Object.entries(files)) {
      if (value === null) tree.delete(path);
      else {
        const base64 = value.startsWith('b64:') ? value.slice(4) : text(value);
        tree.set(path, { path, mode: '100644', sha: this.addBlob(base64), size: fromBase64(base64).length });
      }
    }
    const sha = this.id();
    this.commits.set(sha, { tree: this.addTree(tree), parents: parent ? [parent] : [], message });
    this.branches.set(branch, sha);
    return sha;
  }

  filesAt(branch: string): Record<string, string> {
    const tree = this.trees.get(this.commits.get(this.branches.get(branch)!)!.tree)!;
    return Object.fromEntries([...tree.values()].map((f) => [f.path, untext(this.blobs.get(f.sha)!)]));
  }

  private ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const queue = [sha];
    while (queue.length) {
      const s = queue.shift()!;
      if (seen.has(s)) continue;
      seen.add(s);
      queue.push(...this.commits.get(s)!.parents);
    }
    return seen;
  }

  async branchSha(branch: string) {
    return this.branches.get(branch) ?? null;
  }
  async createBranch(branch: string, sha: string) {
    this.branches.set(branch, sha);
  }
  async moveBranch(branch: string, sha: string) {
    if (!this.ancestors(sha).has(this.branches.get(branch)!)) throw new Error('not a fast-forward');
    this.branches.set(branch, sha);
  }
  async merge(base: string, head: string, message: string): Promise<MergeResult> {
    const b = this.branches.get(base)!;
    const h = this.branches.get(head)!;
    if (this.ancestors(b).has(h)) return 'up to date';
    const fromBase = this.ancestors(b);
    const common = [...this.ancestors(h)].find((s) => fromBase.has(s))!;
    const [bt, ht, ct] = [b, h, common].map((s) => this.trees.get(this.commits.get(s)!.tree)!);
    const merged = new Map<string, TreeFile>();
    for (const path of new Set([...bt.keys(), ...ht.keys()])) {
      const [x, y, o] = [bt.get(path), ht.get(path), ct.get(path)];
      const pick = y?.sha === o?.sha ? x : x?.sha === o?.sha ? y : x?.sha === y?.sha ? x : 'conflict';
      if (pick === 'conflict') return 'conflict';
      if (pick) merged.set(path, pick);
    }
    const sha = this.id();
    this.commits.set(sha, { tree: this.addTree(merged), parents: [b, h], message });
    this.branches.set(base, sha);
    return 'merged';
  }
  async commit(sha: string) {
    const c = this.commits.get(sha)!;
    return { tree: c.tree, parents: c.parents };
  }
  async files(commitSha: string) {
    return new Map(this.trees.get(this.commits.get(commitSha)!.tree)!);
  }
  async blob(sha: string) {
    return this.blobs.get(sha)!;
  }
  async createBlob(base64: string) {
    return this.addBlob(base64);
  }
  async createTree(baseTree: string, entries: TreeEntry[]) {
    const tree = new Map(this.trees.get(baseTree)!);
    for (const entry of entries) {
      if (entry.sha === null) tree.delete(entry.path);
      else tree.set(entry.path, { path: entry.path, mode: entry.mode, sha: entry.sha ?? this.addBlob(text(entry.content!)) });
    }
    return this.addTree(tree);
  }
  async createCommit(message: string, tree: string, parent: string, author?: { name: string; email: string }) {
    const sha = this.id();
    this.commits.set(sha, { tree, parents: [parent], message, author });
    return sha;
  }
  private changedIn(c: Commit) {
    const after = this.trees.get(c.tree)!;
    const before = c.parents[0] ? this.trees.get(this.commits.get(c.parents[0])!.tree)! : new Map<string, TreeFile>();
    return [...new Set([...after.keys(), ...before.keys()])].filter((file) => after.get(file)?.sha !== before.get(file)?.sha).sort();
  }
  async touched(sha: string) {
    return this.changedIn(this.commits.get(sha)!);
  }
  /** Like GitHub's commit list: with a path, commits that changed the file or anything in the folder. Merges are left out. */
  async history(branch: string, path: string | null, limit: number) {
    const under = (file: string) => path === null || file === path || file.startsWith(`${path}/`);
    const touched = (c: Commit) => this.changedIn(c).some(under);
    // Ids grow with each object made, so a later commit sorts after an earlier one.
    return [...this.ancestors(this.branches.get(branch)!)]
      .sort()
      .reverse()
      .map((sha) => [sha, this.commits.get(sha)!] as const)
      .filter(([, c]) => c.parents.length < 2 && touched(c))
      .slice(0, limit)
      .map(([sha, c]) => ({
        sha,
        message: c.message,
        author: c.author?.name ?? 'Roger',
        date: new Date(Date.UTC(2026, 0, 1) + parseInt(sha, 16) * 60000).toISOString(),
        url: `https://github.com/${this.repo}/commit/${sha}`,
      }));
  }
  async openPull(head: string, base: string) {
    const pull = this.pulls.find((p) => p.open && p.head_ref === head && base === 'main');
    return pull ? { ...pull, head: { sha: this.branches.get(head)! } } : null;
  }
  async createPull(head: string) {
    const pull = { number: this.pulls.length + 1, html_url: `https://github.com/${this.repo}/pull/${this.pulls.length + 1}`, head: { sha: '' }, open: true, head_ref: head };
    this.pulls.push(pull);
    return pull;
  }
  async mergePull(number: number, sha: string) {
    this.merges.push({ number, sha });
    this.pulls.find((p) => p.number === number)!.open = false;
    return this.write('main', {}, 'Publish draft');
  }
  async latestRun(_workflow: string, sha: string) {
    return this.runs.get(sha);
  }
  async mergeBase(base: string, head: string) {
    const shared = this.ancestors(this.branches.get(base) ?? base);
    return [...this.ancestors(this.branches.get(head) ?? head)].find((sha) => shared.has(sha))!;
  }
  async changedFiles(base: string, head: string) {
    const [before, after] = await Promise.all([this.files(this.branches.get(base)!), this.files(this.branches.get(head)!)]);
    return [...new Set([...before.keys(), ...after.keys()])]
      .filter((path) => before.get(path)?.sha !== after.get(path)?.sha)
      .sort()
      .map((path) => ({ path, status: !before.has(path) ? 'added' : !after.has(path) ? 'removed' : 'modified' }));
  }
}

class FakeStore implements Store {
  rows: Change[] = [];
  uploads = new Map<string, Uint8Array>();
  deletions = new Map<string, Deletion & { deletedBy: string | null }>();
  people: Member[] = [
    { userId: 'ana', role: 'admin', displayName: 'Ana' },
    { userId: 'ed', role: 'editor', displayName: 'Ed' },
  ];
  private clock = 0;
  /** Who saves through save(), as the session would stamp it. */
  caller = 'ed';

  /** A saved change, approved unless `approved` is false. */
  add(path: string, kind: Change['kind'], value: string | null, baseSha: string | null, updatedBy = 'ana', approved = true) {
    if (kind === 'file') this.uploads.set(path, new TextEncoder().encode(value!));
    this.rows = this.rows.filter((r) => r.path !== path);
    this.rows.push({ path, kind, content: kind === 'text' ? value : null, baseSha, updatedBy, updatedAt: `t${++this.clock}`, approvedAt: approved ? 'approved' : null, cv: null });
  }

  async changes() {
    return this.rows.map((r) => ({ ...r }));
  }
  async media(path: string) {
    const bytes = this.uploads.get(path);
    if (!bytes) throw new Error(`no upload ${path}`);
    return bytes;
  }
  async members() {
    return this.people;
  }
  lists = { never: ['Moon Farm'], companies: [{ name: 'Star Studio', aliases: ['star'], words: ['shiny button', 'sparkle'] }, { name: 'Acme', aliases: [], words: ['shiny'] }] };
  async wordLists() {
    return this.lists;
  }
  async deletion(slug: string) {
    return this.deletions.get(slug) ?? null;
  }
  async save(changes: NewChange[], uploads: { path: string; bytes: Uint8Array }[]) {
    for (const u of uploads) this.uploads.set(u.path, u.bytes);
    for (const c of changes) {
      this.rows = this.rows.filter((r) => r.path !== c.path);
      this.rows.push({ ...c, updatedBy: this.caller, updatedAt: `t${++this.clock}`, approvedAt: null, cv: null });
    }
  }
  /** What the site's PDFs were recorded as, with how many changes were still there. */
  pdfs: [string, CvPdf | null, number][] = [];
  async recordPdf(path: string, cv: CvPdf | null) {
    this.pdfs.push([path, cv, this.rows.length]);
  }
  async clear(changes: Change[]) {
    for (const c of changes) {
      const before = this.rows.length;
      this.rows = this.rows.filter((r) => !(r.path === c.path && r.updatedAt === c.updatedAt));
      if (this.rows.length < before && c.kind === 'file') this.uploads.delete(c.path);
    }
  }
  async recordDeletions(rows: { slug: string; commitSha: string; position: number; deletedBy: string | null }[]) {
    for (const row of rows) this.deletions.set(row.slug, row);
  }
  async forgetDeletions(slugs: string[]) {
    for (const slug of slugs) this.deletions.delete(slug);
  }
  /** How many changes were still there each time the panels were told. */
  announced: number[] = [];
  async announce() {
    this.announced.push(this.rows.length);
  }
}

const SITE = {
  'src/content/games/order.json': '[\n  "cursed-blight",\n  "destrua",\n  "hotel-77"\n]\n',
  'src/content/games/cursed-blight.mdx': '---\ntitle: Cursed Blight\n---\n\nGrim.',
  'src/content/games/destrua.mdx': '---\ntitle: Destrua\n---\n\nBoom.',
  'src/content/games/destrua.webp': 'b64:' + toBase64(new Uint8Array([1, 2, 3])),
  'src/content/games/destrua/boot.webp': 'b64:' + toBase64(new Uint8Array([4, 5])),
  'src/content/games/hotel-77.mdx': '---\ntitle: Hotel 77\n---\n',
  'src/config/theme.json': '{"bg": "#151515"}\n',
  'src/config/tags.ts': 'export const tags = [];\n',
  'package.json': '{}\n',
};

let gh: FakeGitHub;
let store: FakeStore;
const shaOf = async (branch: string, path: string) => (await gh.files(gh.branches.get(branch)!)).get(path)?.sha ?? null;

beforeEach(() => {
  gh = new FakeGitHub();
  store = new FakeStore();
  gh.write('main', SITE, 'Initial');
});

describe('content', () => {
  test('reads from main while there is no draft, with each file\'s SHA, and lists media', async () => {
    const result = await content(gh);
    expect(result.branch).toBe('main');
    expect(result.files.map((f) => f.path).sort()).toEqual([
      'src/config/theme.json',
      'src/content/games/cursed-blight.mdx',
      'src/content/games/destrua.mdx',
      'src/content/games/hotel-77.mdx',
      'src/content/games/order.json',
    ]);
    const order = result.files.find((f) => f.path === 'src/content/games/order.json')!;
    expect(order.content).toBe(SITE['src/content/games/order.json']);
    expect(order.sha).toBe(await shaOf('main', 'src/content/games/order.json'));
    expect(result.media.map((m) => m.path).sort()).toEqual(['src/content/games/destrua.webp', 'src/content/games/destrua/boot.webp']);
  });

  test('reads from draft once it exists', async () => {
    gh.branches.set('draft', gh.branches.get('main')!);
    gh.write('draft', { 'src/content/games/destrua.mdx': 'draft version' });
    const result = await content(gh);
    expect(result.branch).toBe('draft');
    expect(result.files.find((f) => f.path === 'src/content/games/destrua.mdx')!.content).toBe('draft version');
  });

  test('has no built assets until the draft check has run', async () => {
    expect((await content(gh)).assets).toBeNull();
  });

  test('brings the built schema and stylesheet, and the draft commit they came from', async () => {
    gh.write('panel-assets', { 'editor-schema.json': '{"version":1}', 'article.css': '.long-form {}', 'source.json': '{"sha":"abc123"}' });
    expect((await content(gh)).assets).toEqual({ builtFrom: 'abc123', schema: '{"version":1}', articleCss: '.long-form {}' });
  });
});

describe('words to avoid', () => {
  const PAGE = 'src/content/games/destrua.mdx';

  test("a private name stops the commit, in a file's text or in its name, and commits nothing", async () => {
    store.add(PAGE, 'text', 'Made for **Moon** Farm.', await shaOf('main', PAGE));
    store.add('src/content/games/destrua/moon-farm-1.webp', 'file', 'x', null);
    store.add('src/content/games/hotel-77.mdx', 'text', 'new hotel', await shaOf('main', 'src/content/games/hotel-77.mdx'));
    const refused = await commit(gh, store).catch((error: unknown) => error as Refusal);
    expect(refused).toMatchObject({ status: 409, details: { files: [PAGE, 'src/content/games/destrua/moon-farm-1.webp'] } });
    expect(gh.branches.has('draft')).toBe(false);
    expect(store.rows).toHaveLength(3);
    // The rest can still go without them.
    expect((await commit(gh, store, ['src/content/games/hotel-77.mdx'])).files).toEqual(['src/content/games/hotel-77.mdx']);
  });

  test("a file with a private name can be deleted, and a company's word goes through", async () => {
    store.lists.never = ['destrua'];
    store.add(PAGE, 'delete', null, await shaOf('main', PAGE));
    store.add('src/content/games/hotel-77.mdx', 'text', 'Star Studio: the shiny button', await shaOf('main', 'src/content/games/hotel-77.mdx'));
    expect((await commit(gh, store)).files).toHaveLength(2);
  });

  test('says what it found, as it was written, and never what else is listed', async () => {
    const asked = await words(store, [
      { path: PAGE, content: 'MoonFarm, **Moon** farm and MOON FARM. The shiny button.' },
      { path: 'src/content/games/hotel-77.mdx', content: 'At Star, I drew the shiny\nbutton and its sparkles.' },
      { path: 'src/config/site.json', content: '{"bio": "Star Studio, shiny button"}' },
    ]);
    expect(asked.listed).toBe(true);
    expect(asked.found).toEqual([
      { path: PAGE, company: null, text: 'Moon farm', inName: false },
      { path: 'src/content/games/hotel-77.mdx', company: 'Star Studio', text: 'shiny button', inName: false },
    ]);
    store.lists.never = [];
    expect(await words(store, [])).toEqual({ found: [], listed: false });
  });

  test('finds a name however it is put together, and not inside another word', () => {
    const has = (word: string, text: string) => wordPattern(word).test(text);
    for (const text of ['moon-farm2.webp', 'Moon_Farm', "Moon Farm's", 'Moon<br />Farm', '*Moon* **Farm**']) expect(has('Moon Farm', text)).toBe(true);
    for (const text of ['Moon Farmer', 'Honeymoon farm', 'Moon. Farm', 'Moon and Farm']) expect(has('Moon Farm', text)).toBe(false);
    expect(has('two-headed', 'a two headed')).toBe(true);
    expect(has("farmer's hat", 'the farmer\u2019s hat')).toBe(true);
    expect(has('Project 7', 'Project 77')).toBe(false);
    expect(has('C++', 'C++ and')).toBe(true);
    expect(has('*', 'a * b')).toBe(false);
  });
});

describe('commit', () => {
  test('commits only approved changes, and leaves the rest saved', async () => {
    store.add('src/content/games/destrua.mdx', 'text', 'new destrua', await shaOf('main', 'src/content/games/destrua.mdx'));
    store.add('src/content/games/hotel-77.mdx', 'text', 'new hotel', await shaOf('main', 'src/content/games/hotel-77.mdx'), 'ed', false);
    const result = await commit(gh, store);
    expect(result.files).toEqual(['src/content/games/destrua.mdx']);
    expect(gh.filesAt('draft')['src/content/games/hotel-77.mdx']).toBe(SITE['src/content/games/hotel-77.mdx']);
    expect(store.rows.map((row) => row.path)).toEqual(['src/content/games/hotel-77.mdx']);
  });

  test('refuses a chosen change that is not approved, and commits nothing', async () => {
    store.add('src/content/games/destrua.mdx', 'text', 'new destrua', await shaOf('main', 'src/content/games/destrua.mdx'));
    store.add('src/content/games/hotel-77.mdx', 'text', 'new hotel', await shaOf('main', 'src/content/games/hotel-77.mdx'), 'ed', false);
    const refused = commit(gh, store, ['src/content/games/destrua.mdx', 'src/content/games/hotel-77.mdx']);
    await expect(refused).rejects.toBeInstanceOf(Refusal);
    await expect(refused).rejects.toMatchObject({ details: { files: ['src/content/games/hotel-77.mdx'] } });
    expect(gh.branches.has('draft')).toBe(false);
    expect(store.rows).toHaveLength(2);
  });

  test('names the people who saved the changes as its author, with an address no account can have', async () => {
    store.add('src/content/games/destrua.mdx', 'text', 'new destrua', await shaOf('main', 'src/content/games/destrua.mdx'), 'ed');
    store.add('src/content/games/hotel-77.mdx', 'text', 'new hotel', await shaOf('main', 'src/content/games/hotel-77.mdx'), 'ana');
    await commit(gh, store);
    expect(gh.commits.get(gh.branches.get('draft')!)!.author).toEqual({ name: 'Ana, Ed', email: PANEL_AUTHOR_EMAIL });
  });

  test('leaves the author to GitHub when nobody who saved is still a member', async () => {
    store.add('src/content/games/destrua.mdx', 'text', 'new destrua', await shaOf('main', 'src/content/games/destrua.mdx'), 'gone');
    await commit(gh, store);
    expect(gh.commits.get(gh.branches.get('draft')!)!.author).toBeUndefined();
  });

  test('makes draft from main, commits every saved change once, opens the pull request and clears what it committed', async () => {
    store.add('src/content/games/cursed-blight.mdx', 'text', '---\ntitle: Cursed Blight\n---\n\nGrimmer.', await shaOf('main', 'src/content/games/cursed-blight.mdx'));
    store.add('src/content/games/cursed-blight/chest.webp', 'file', 'chest', null);

    const result = await commit(gh, store);

    expect(result.message).toBe('Update Cursed Blight page (Ana)');
    expect(result.pull).toEqual({ number: 1, url: 'https://github.com/roger/portfolio/pull/1' });
    expect(gh.filesAt('draft')['src/content/games/cursed-blight.mdx']).toContain('Grimmer.');
    expect(gh.filesAt('draft')['src/content/games/cursed-blight/chest.webp']).toBe('chest');
    expect(gh.commits.get(gh.branches.get('draft')!)!.parents).toEqual([gh.branches.get('main')]);
    expect(gh.filesAt('main')['src/content/games/cursed-blight.mdx']).toBe(SITE['src/content/games/cursed-blight.mdx']);
    expect(store.rows).toEqual([]);
    expect(store.uploads.size).toBe(0);
  });

  test('commits only the paths it was given and leaves the other saved changes waiting', async () => {
    store.add('src/content/games/destrua.mdx', 'text', 'new destrua', await shaOf('main', 'src/content/games/destrua.mdx'));
    store.add('src/content/games/hotel-77.mdx', 'text', 'new hotel', await shaOf('main', 'src/content/games/hotel-77.mdx'));

    const result = await commit(gh, store, ['src/content/games/destrua.mdx']);

    expect(result.files).toEqual(['src/content/games/destrua.mdx']);
    expect(gh.filesAt('draft')['src/content/games/destrua.mdx']).toBe('new destrua');
    expect(gh.filesAt('draft')['src/content/games/hotel-77.mdx']).toBe(SITE['src/content/games/hotel-77.mdx']);
    expect(store.rows.map((row) => row.path)).toEqual(['src/content/games/hotel-77.mdx']);
  });

  test('records which CV a PDF is before clearing it, and that one uploaded by hand is none', async () => {
    const cv = { id: 'some-cv', version: 4, layoutId: 'some-layout', layoutVersion: 2 };
    store.add('public/Roger_Egito_CV.pdf', 'file', 'general', null);
    store.add('public/Roger_Egito_CV_Designer.pdf', 'file', 'designer', null);
    store.rows[1].cv = cv;
    store.add('src/content/games/destrua.mdx', 'text', 'new destrua', await shaOf('main', 'src/content/games/destrua.mdx'));

    await commit(gh, store);

    expect(store.pdfs).toEqual([['public/Roger_Egito_CV.pdf', null, 3], ['public/Roger_Egito_CV_Designer.pdf', cv, 3]]);
    expect(store.rows).toEqual([]);
  });

  test('merges main into draft first, so edits made on main stay', async () => {
    gh.branches.set('draft', gh.branches.get('main')!);
    gh.write('draft', { 'src/content/games/hotel-77.mdx': 'draft edit' });
    gh.write('main', { 'src/config/tags.ts': 'export const tags = ["new"];\n' });
    store.add('src/content/games/destrua.mdx', 'text', 'new destrua', await shaOf('main', 'src/content/games/destrua.mdx'));

    await commit(gh, store);

    const files = gh.filesAt('draft');
    expect(files['src/config/tags.ts']).toContain('"new"');
    expect(files['src/content/games/hotel-77.mdx']).toBe('draft edit');
    expect(files['src/content/games/destrua.mdx']).toBe('new destrua');
  });

  test('stops when draft and main conflict', async () => {
    gh.branches.set('draft', gh.branches.get('main')!);
    gh.write('draft', { 'src/content/games/hotel-77.mdx': 'draft edit' });
    gh.write('main', { 'src/content/games/hotel-77.mdx': 'main edit' });
    store.add('src/content/games/destrua.mdx', 'text', 'x', await shaOf('main', 'src/content/games/destrua.mdx'));
    await expect(commit(gh, store)).rejects.toThrow(/conflicts with main/);
    expect(store.rows).toHaveLength(1);
  });

  test('refuses everything when a file changed since it was opened, and keeps the saved changes', async () => {
    const opened = await shaOf('main', 'src/content/games/destrua.mdx');
    store.add('src/content/games/destrua.mdx', 'text', 'mine', opened);
    store.add('src/content/games/hotel-77.mdx', 'text', 'also mine', await shaOf('main', 'src/content/games/hotel-77.mdx'));
    gh.write('main', { 'src/content/games/destrua.mdx': 'someone else, by hand' });
    const draftBefore = gh.branches.get('draft');

    const refusal = await commit(gh, store).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(Refusal);
    expect((refusal as Refusal).status).toBe(409);
    expect((refusal as Refusal).details).toEqual({ files: ['src/content/games/destrua.mdx'] });
    expect(gh.filesAt('draft')['src/content/games/hotel-77.mdx']).toBe(SITE['src/content/games/hotel-77.mdx']);
    expect(draftBefore).toBe(undefined);
    expect(store.rows).toHaveLength(2);
  });

  test('skips a path outside the allowlist even if it got saved somehow', async () => {
    store.add('package.json', 'text', '{"scripts": {"build": "curl evil"}}', await shaOf('main', 'package.json'));
    store.add('src/content/games/destrua.mdx', 'text', 'x', await shaOf('main', 'src/content/games/destrua.mdx'));
    const result = await commit(gh, store);
    expect(result.skipped).toEqual(['package.json']);
    expect(gh.filesAt('draft')['package.json']).toBe('{}\n');
    expect(result.files).toEqual(['src/content/games/destrua.mdx']);
  });

  test('with nothing saved, does nothing', async () => {
    expect(await commit(gh, store)).toEqual({ commit: null, message: null, files: [], skipped: [], pull: null });
    expect(gh.branches.has('draft')).toBe(false);
  });

  test('reuses the open pull request', async () => {
    store.add('src/content/games/destrua.mdx', 'text', 'one', await shaOf('main', 'src/content/games/destrua.mdx'));
    await commit(gh, store);
    store.add('src/content/games/destrua.mdx', 'text', 'two', await shaOf('draft', 'src/content/games/destrua.mdx'));
    const second = await commit(gh, store);
    expect(second.pull!.number).toBe(1);
    expect(gh.pulls).toHaveLength(1);
  });

  test('refuses a file that was replaced while the commit was reading it, and commits nothing', async () => {
    store.add('src/content/games/destrua.webp', 'file', 'approved', await shaOf('main', 'src/content/games/destrua.webp'));
    const media = store.media.bind(store);
    store.media = async (path) => {
      store.add(path, 'file', 'swapped', await shaOf('main', path), 'ed', false);
      return media(path);
    };
    await expect(commit(gh, store)).rejects.toMatchObject({ status: 409, details: { files: ['src/content/games/destrua.webp'] } });
    expect(await shaOf('draft', 'src/content/games/destrua.webp')).toBe(await shaOf('main', 'src/content/games/destrua.webp'));
    expect(store.rows).toMatchObject([{ path: 'src/content/games/destrua.webp', approvedAt: null }]);
  });

  test("doesn't clear a change saved again while the commit ran", async () => {
    store.add('src/content/games/destrua.mdx', 'text', 'first', await shaOf('main', 'src/content/games/destrua.mdx'));
    const changes = store.changes.bind(store);
    store.changes = async () => {
      const read = await changes();
      store.add('src/content/games/destrua.mdx', 'text', 'second', read[0].baseSha);
      return read;
    };
    await commit(gh, store);
    expect(gh.filesAt('draft')['src/content/games/destrua.mdx']).toBe('first');
    expect(store.rows.map((r) => r.content)).toEqual(['second']);
  });
});

describe('deleting and restoring a game', () => {
  async function deleteDestrua() {
    for (const path of ['src/content/games/destrua.mdx', 'src/content/games/destrua.webp', 'src/content/games/destrua/boot.webp']) {
      store.add(path, 'delete', null, await shaOf('main', path), 'ed');
    }
    store.add('src/content/games/order.json', 'text', '[\n  "cursed-blight",\n  "hotel-77"\n]\n', await shaOf('main', 'src/content/games/order.json'), 'ed');
    return commit(gh, store);
  }

  test('a commit that deletes a game records it with its commit and old position', async () => {
    const result = await deleteDestrua();
    expect(result.message).toBe('Reorder games and delete Destrua page (Ed)');
    expect(Object.keys(gh.filesAt('draft')).filter((p) => p.includes('destrua'))).toEqual([]);
    expect(store.deletions.get('destrua')).toEqual({ slug: 'destrua', commitSha: result.commit, position: 1, deletedBy: 'ed' });
  });

  test('restore saves its files and its place in the order back as changes, and the next commit brings it back', async () => {
    await deleteDestrua();
    store.caller = 'ana';

    const restored = await restore(gh, store, 'destrua');
    expect(restored.files).toEqual(['src/content/games/destrua.mdx', 'src/content/games/destrua.webp', 'src/content/games/destrua/boot.webp', 'src/content/games/order.json']);
    expect(store.rows.find((r) => r.path === 'src/content/games/order.json')!.content).toBe('[\n  "cursed-blight",\n  "destrua",\n  "hotel-77"\n]\n');
    expect([...store.uploads.get('src/content/games/destrua.webp')!]).toEqual([1, 2, 3]);
    // A restore is saved like any edit, so it waits for approval.
    expect((await commit(gh, store)).files).toEqual([]);
    for (const row of store.rows) row.approvedAt = 'approved';

    const result = await commit(gh, store);
    expect(result.message).toBe('Reorder games and add Destrua page (Ana)');
    expect(gh.filesAt('draft')['src/content/games/destrua.mdx']).toBe(SITE['src/content/games/destrua.mdx']);
    expect(gh.filesAt('draft')['src/content/games/order.json']).toBe(SITE['src/content/games/order.json']);
    expect(store.deletions.has('destrua')).toBe(false);
  });

  test('restore builds on an order change that is already saved', async () => {
    await deleteDestrua();
    store.add('src/content/games/order.json', 'text', '[\n  "hotel-77",\n  "cursed-blight"\n]\n', await shaOf('draft', 'src/content/games/order.json'));
    await restore(gh, store, 'destrua');
    expect(store.rows.find((r) => r.path === 'src/content/games/order.json')!.content).toBe('[\n  "hotel-77",\n  "destrua",\n  "cursed-blight"\n]\n');
  });

  test("refuses a game that isn't deleted, or that is on the site again", async () => {
    await expect(restore(gh, store, 'hotel-77')).rejects.toThrow(/isn't in the deleted games/);
    await deleteDestrua();
    gh.write('draft', { 'src/content/games/destrua.mdx': 'remade by hand' });
    await expect(restore(gh, store, 'destrua')).rejects.toThrow(/on the site already/);
  });
});

describe('history', () => {
  beforeEach(() => {
    gh.branches.set('draft', gh.branches.get('main')!);
    gh.write('draft', { 'src/content/games/destrua.mdx': '---\ntitle: Destrua\n---\n\nBigger boom.' }, 'Update Destrua page (Ana)');
    gh.write('draft', { 'package.json': '{"v": 2}\n' }, 'Bump the version');
    gh.write('draft', { 'src/content/games/destrua/boot.webp': 'b64:' + toBase64(new Uint8Array([9])) }, 'Replace a Destrua picture');
    gh.write('draft', { 'src/content/games/hotel-77.mdx': 'hotel' }, 'Update Hotel 77 page');
    gh.write('draft', { 'src/config/theme.json': '{"bg": "#000"}\n' }, 'Update theme colors');
  });

  test("a game's history lists the commits that changed its page, cover or pictures, newest first", async () => {
    const result = await history(gh, 'destrua');
    expect(result.branch).toBe('draft');
    expect(result.entries.map((entry) => entry.message)).toEqual(['Replace a Destrua picture', 'Update Destrua page (Ana)', 'Initial']);
    expect(result.more).toBe(false);
  });

  test("the site's history lists every commit, with the settings, games and code each one changed", async () => {
    const entries = (await history(gh)).entries;
    expect(entries.map((entry) => [entry.message, entry.touched])).toEqual([
      ['Update theme colors', { settings: true, games: [], code: false }],
      ['Update Hotel 77 page', { settings: false, games: ['hotel-77'], code: false }],
      ['Replace a Destrua picture', { settings: false, games: ['destrua'], code: false }],
      ['Bump the version', { settings: false, games: [], code: true }],
      ['Update Destrua page (Ana)', { settings: false, games: ['destrua'], code: false }],
      ['Initial', { settings: true, games: ['cursed-blight', 'destrua', 'hotel-77'], code: true }],
    ]);
  });

  test("a game's history doesn't say what each commit touched", async () => {
    expect((await history(gh, 'destrua')).entries.every((entry) => entry.touched === undefined)).toBe(true);
  });

  test('a version shows code files with their text, and leaves out the text of lock files and binaries', async () => {
    gh.write('draft', { 'src/scripts/a.ts': 'one', 'package-lock.json': '{}', 'public/logo.png': 'b64:' + toBase64(new Uint8Array([1])), 'notes': 'a\u0000b' }, 'Code');
    const files = (await version(gh, gh.branches.get('draft')!)).files;
    expect(files).toEqual([
      { path: 'notes', status: 'added', before: null, after: null, omitted: 'binary' },
      { path: 'package-lock.json', status: 'added', before: null, after: null, omitted: 'lock' },
      { path: 'public/logo.png', status: 'added', before: null, after: null, omitted: 'binary' },
      { path: 'src/scripts/a.ts', status: 'added', before: null, after: 'one' },
    ]);
  });

  test('a large code file, or one past the limit in a commit, is listed without its text', async () => {
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`src/many/${String(i).padStart(2, '0')}.ts`, 'x']));
    gh.write('draft', { ...many, 'src/big.ts': 'x'.repeat(200_001) }, 'Lots');
    const files = (await version(gh, gh.branches.get('draft')!)).files;
    expect(files.find((file) => file.path === 'src/big.ts')!.omitted).toBe('large');
    expect(files.filter((file) => file.omitted === 'many').map((file) => file.path)).toEqual(['src/many/50.ts']);
  });

  test("compared with now, a version's files are as the commit left them, and as the branch has them", async () => {
    const page = (await history(gh, 'destrua')).entries[1];
    gh.write('draft', { 'src/content/games/destrua.mdx': 'Now.' }, 'Later');
    const result = await version(gh, page.sha, undefined, 'head');
    expect(result.base).toBe(page.sha);
    expect(result.head).toBe(gh.branches.get('draft'));
    expect(result.files).toEqual([{ path: 'src/content/games/destrua.mdx', status: 'modified', before: '---\ntitle: Destrua\n---\n\nBigger boom.', after: 'Now.' }]);
    const latest = await version(gh, gh.branches.get('draft')!, undefined, 'head');
    expect(latest.base).toBe(latest.head);
    expect(latest.files.map((file) => file.status)).toEqual(['unchanged']);
    const theme = (await history(gh)).entries.find((entry) => entry.message === 'Update theme colors')!;
    expect((await version(gh, theme.sha, undefined, 'head')).files.map((file) => file.status)).toEqual(['unchanged']);
  });

  test('a version shows a text file before and after, and a picture by its path', async () => {
    const [picture, page] = (await history(gh, 'destrua')).entries;
    expect((await version(gh, page.sha)).files).toEqual([
      { path: 'src/content/games/destrua.mdx', status: 'modified', before: SITE['src/content/games/destrua.mdx'], after: '---\ntitle: Destrua\n---\n\nBigger boom.' },
    ]);
    expect((await version(gh, picture.sha)).files).toEqual([{ path: 'src/content/games/destrua/boot.webp', status: 'modified', before: null, after: null }]);
  });

  test("a game's version holds only that game's files, and the site's holds the code too", async () => {
    const initial = (await history(gh, 'destrua')).entries.at(-1)!;
    const files = (await version(gh, initial.sha, 'destrua')).files;
    expect(files.map((file) => [file.path, file.status])).toEqual([
      ['src/content/games/destrua.mdx', 'added'],
      ['src/content/games/destrua.webp', 'added'],
      ['src/content/games/destrua/boot.webp', 'added'],
    ]);
    const all = (await version(gh, initial.sha)).files.map((file) => file.path);
    expect(all).toContain('src/config/theme.json');
    expect(all).toContain('package.json');
    expect(all).toContain('src/config/tags.ts');
  });
});

describe('pending', () => {
  test('nothing waits without a draft', async () => {
    await expect(pending(gh, ['package.json'])).rejects.toThrow(/Nothing is waiting/);
  });

  test('the asked files, on main and on draft, with new and deleted ones on one side only', async () => {
    const main = gh.branches.get('main')!;
    gh.branches.set('draft', main);
    const head = gh.write('draft', { 'src/content/games/hero.json': '["destrua"]\n', 'src/config/tags.ts': null, 'src/config/theme.json': '{"bg": "#000000"}\n', 'package.json': '{"a": 1}\n' });
    const result = await pending(gh, ['src/content/games/hero.json', 'src/config/tags.ts', 'src/config/theme.json', 'src/content/games/destrua.mdx']);
    expect([result.base, result.head]).toEqual([main, head]);
    expect(result.files).toEqual([
      { path: 'src/config/tags.ts', status: 'removed', before: SITE['src/config/tags.ts'], after: null },
      { path: 'src/config/theme.json', status: 'modified', before: SITE['src/config/theme.json'], after: '{"bg": "#000000"}\n' },
      { path: 'src/content/games/hero.json', status: 'added', before: null, after: '["destrua"]\n' },
    ]);
  });

  test("a commit made straight to main since doesn't read as the draft's change", async () => {
    gh.branches.set('draft', gh.branches.get('main')!);
    gh.write('draft', { 'package.json': '{"a": 1}\n' });
    gh.write('main', { 'src/config/theme.json': '{"bg": "#ffffff"}\n' });
    const result = await pending(gh, ['package.json', 'src/config/theme.json']);
    expect(result.files.map((file) => file.path)).toEqual(['package.json']);
  });
});

describe('status and publish', () => {
  async function draftWithPull() {
    store.add('src/content/games/destrua.mdx', 'text', 'x', await shaOf('main', 'src/content/games/destrua.mdx'));
    await commit(gh, store);
    return gh.branches.get('draft')!;
  }

  test('status without a draft', async () => {
    expect(await status(gh)).toEqual({ draft: null, pull: null, checks: 'missing', checksUrl: null, files: [] });
  });

  test("status shows the pull request, the draft head's checks and the changed files", async () => {
    const head = await draftWithPull();
    gh.runs.set(head, { status: 'in_progress', conclusion: null, html_url: 'https://github.com/run/1' });
    expect(await status(gh)).toEqual({
      draft: head,
      pull: { number: 1, url: 'https://github.com/roger/portfolio/pull/1' },
      checks: 'pending',
      checksUrl: 'https://github.com/run/1',
      files: [{ path: 'src/content/games/destrua.mdx', status: 'modified' }],
    });
  });

  test('publish is refused until checks pass on the draft head', async () => {
    await expect(publish(gh, store)).rejects.toThrow(/nothing to publish/);
    const head = await draftWithPull();
    await expect(publish(gh, store)).rejects.toThrow(/haven't run/);
    gh.runs.set(head, { status: 'in_progress', conclusion: null, html_url: '' });
    await expect(publish(gh, store)).rejects.toThrow(/still running/);
    gh.runs.set(head, { status: 'completed', conclusion: 'failure', html_url: '' });
    await expect(publish(gh, store)).rejects.toThrow(/failed/);
    expect(gh.merges).toEqual([]);
  });

  test('publish opens the pull request for a draft pushed by hand, and finds nothing to publish when draft matches main', async () => {
    gh.branches.set('draft', gh.branches.get('main')!);
    await expect(publish(gh, store)).rejects.toThrow(/nothing to publish/);
    const head = gh.write('draft', { 'src/config/tags.ts': 'export const tags = ["new"];\n' }, 'Add a tag');
    gh.runs.set(head, { status: 'completed', conclusion: 'success', html_url: '' });
    const result = await publish(gh, store);
    expect(result.pull).toBe(1);
    expect(gh.merges).toEqual([{ number: 1, sha: head }]);
  });

  test('publish merges the pull request at the head whose checks passed', async () => {
    const head = await draftWithPull();
    gh.runs.set(head, { status: 'completed', conclusion: 'success', html_url: '' });
    // The panels hear about the commit once its changes are gone, and then about the publish.
    expect(store.announced).toEqual([0]);
    const result = await publish(gh, store);
    expect(result.pull).toBe(1);
    expect(gh.merges).toEqual([{ number: 1, sha: head }]);
    expect(store.announced).toEqual([0, 0]);
  });
});
