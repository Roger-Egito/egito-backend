/**
 * What a chat with Claude changes besides a CV or a page: the site's settings and pictures, a text
 * in several places at once, and the career context as a part of the same request. Also the checks
 * that keep a page or a setting the site can't build from being saved, and searching all of it.
 */
import type { PGlite } from '@electric-sql/pglite';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { changeSets } from '../supabase/functions/career/edits.ts';
import { checkPage, listOf } from '../supabase/functions/career/pages.ts';
import { careerServer, type Proposal } from '../supabase/functions/career/server.ts';
import { type Schema, siteProblems } from '../supabase/functions/career/site.ts';
import { databaseStore } from '../supabase/functions/career/store.ts';
import { freshDb } from './db.ts';
import { adminClient, draftOf, userClient } from './supabase.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const OTHER = '00000000-0000-0000-0000-00000000000c';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const GAMES = 'src/content/games';
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const SNAKE = '---\ntitle: Snake\nimg: ./snake.webp\ntags: [unity, programmer]\nsole: [programmer]\n---\n\n<Work section="developer">\n\nEat the apples. Eat them all.\n\n<Media image="snake/a.webp" alt="A snake" />\n\n</Work>\n';
const TAGS = { unity: { category: 'technology', label: 'Unity', icon: 'unity' }, programmer: { category: 'role', label: 'Programmer', soleLabel: 'Solo Programmer' }, puzzle: { category: 'genre', label: 'Puzzle' } };
const INFO = {
  title: 'Test Person', slogan: 'Games that move', about: { first: 'I make games.\n\nI like snakes.', second: 'More.' },
  roles: { developer: { label: 'Developer', title: 'Developer', description: 'What I programmed.' } },
  specialties: ['Unity'], email: 'test@example.com', social: [{ icon: 'github', label: 'GitHub', url: 'https://github.com/' }],
};
const THEME = { groups: { base: 'Base' }, colors: { background: { group: 'base', label: 'Background', value: '#101010', help: 'Behind everything.' } } };
const SCHEMA: Schema = {
  categories: ['technology', 'role', 'genre'].map((id) => ({ id })),
  tags: [{ id: 'unity', category: 'technology' }, { id: 'programmer', category: 'role', locked: ['It puts games on the /developer/ page.'] }, { id: 'puzzle', category: 'genre' }],
  reservedTagIds: ['released'],
  workSections: [{ id: 'developer', label: 'Game Development Work' }, { id: 'other', label: 'Other Work' }],
  roles: [{ id: 'developer', label: 'Developer', tags: ['programmer'] }],
  limits: { summary: 20 },
};
const FILES = new Map([
  [`${GAMES}/snake.mdx`, SNAKE],
  [`${GAMES}/snake.webp`, 'cover'],
  [`${GAMES}/snake/a.webp`, 'picture'],
  [`${GAMES}/snake/hero.mp4`, 'clip'],
  [`${GAMES}/pong.mdx`, '---\ntitle: Pong\ntags: []\n---\n\nHit the ball.\n'],
  [`${GAMES}/order.json`, json(['snake', 'pong'])],
  [`${GAMES}/hero.json`, json(['snake'])],
  ['src/config/tags.json', json(TAGS)],
  ['src/config/site.json', json(INFO)],
  ['src/config/theme.json', json(THEME)],
]);
const draft = draftOf(FILES, SCHEMA);
let objects: Map<string, unknown>;
let db: PGlite;
let cv: string;

async function as<T>(user: string, sql: string, params: unknown[] = [], claude = false) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)`, [user, JSON.stringify({ sub: user, ...(claude ? { client_id: 'claude' } : {}) })]);
  await db.exec('savepoint call; set role authenticated');
  try {
    return (await db.query<T>(sql, params)).rows;
  } catch (problem) {
    await db.exec('rollback to savepoint call');
    throw problem;
  } finally {
    await db.exec('reset role');
  }
}
async function answerOf(name: string, args: object = {}, user = ADMIN, from = draft) {
  const client = userClient((sql, params) => as(user, sql, params, true));
  const run = { ...databaseStore(client, adminClient({ never: ['Moon Farm'], companies: [] }, objects), from), files: async () => as<{ path: string; content: string; version: number }>(user, 'select path, content, version from public.context_files order by path'), waiting: async () => as<Proposal>(user, `select * from public.context_proposals where status = 'pending'`) };
  const response = await createMcpHandler(() => careerServer(run)).fetch(
    new Request('https://project.supabase.co/functions/v1/career', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const text = await response.text();
  const { result, error } = JSON.parse(/^data: (.+)$/m.exec(text)?.[1] ?? text);
  if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
  return result.content as { type: string; text?: string; data?: string; mimeType?: string }[];
}
const call = async (name: string, args: object = {}, user = ADMIN, from = draft) => (await answerOf(name, args, user, from))[0]!.text!;
const start = async (user = ADMIN) => /Its id is ([0-9a-f-]{36})/.exec(await call('start_request', { instructions: 'Change the site' }, user))![1]!;
const save = (request: string, kind: string, id: string, ...edits: { old_text: string; new_text: string; expected_count?: number }[]) => call('save_edit', { request, kind, id, edits });
const saved = async () => Object.fromEntries((await db.query<{ path: string; kind: string; content: string | null }>('select path, kind, content from public.portfolio_changes')).rows.map(({ path, kind, content }) => [path, content ?? kind]));
const did = async () => (await db.query<{ id: number; action: string; kind: string; item: string; settled_at: Date | null }>('select id, action, kind, item, settled_at from public.claude_actions order by id')).rows;
const revert = async (ids: number[], user = ADMIN) => (await as<{ r: { conflicts: unknown[]; uploads: string[] } }>(user, 'select public.claude_revert($1, false) as r', [ids]))[0]!.r;
const attached = async (files: object[]) => (await as<{ id: string }>(ADMIN, `insert into public.claude_requests (game, instructions, files) values ('snake', 'Add these', $1) returning id`, [JSON.stringify(files)]))[0]!.id;

beforeAll(async () => {
  db = await freshDb();
  await db.exec('begin');
  const people = [[OWNER, 'owner'], [ADMIN, 'admin'], [OTHER, 'admin'], [EDITOR, 'editor']];
  for (const [id, role] of people) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${id!.at(-1)}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
  cv = (await as<{ id: string }>(ADMIN, `insert into public.cv_documents (kind, name, content) values ('cv', 'Main', '= Work\nUnity here. Unity there.\nportfolio.example\n') returning id`))[0]!.id;
  await db.exec(`insert into public.context_files (path, content, version) values ('projects/snake.md', 'Snake was made with Unity.', 1)`);
  await db.exec('commit');
});
beforeEach(async () => {
  objects = new Map();
  await db.exec('begin');
});
afterEach(() => db.exec('rollback'));

describe("the site's settings", () => {
  test('are listed, read and changed like a page, each as an action of its own', async () => {
    const request = await start();
    expect(await call('list_items', { kind: 'site' })).toMatch(/Site info \(id info\)[^]*Colors \(id colors\)[^]*Tags \(id tags\)[^]*Game order \(id order\)[^]*Hero games \(id header\)/);
    expect(await call('read_item', { kind: 'site', id: 'info' })).toMatch(/It's JSON[^]*Games that move/);
    expect(await save(request, 'site', 'info', { old_text: 'Games that move', new_text: 'Games that stay' })).toMatch(/passes the site's checks/);
    await save(request, 'site', 'colors', { old_text: '#101010', new_text: '#202020' });
    await save(request, 'site', 'order', { old_text: '"snake",\n  "pong"', new_text: '"pong",\n  "snake"' });
    await save(request, 'site', 'tags', { old_text: '"label": "Puzzle"', new_text: '"label": "Puzzles"' });
    const now = await saved();
    expect(now['src/config/site.json']).toContain('Games that stay');
    expect(JSON.parse(now[`${GAMES}/order.json`]!)).toEqual(['pong', 'snake']);
    expect((await did()).map(({ kind, item, action }) => `${kind} ${item} ${action}`)).toEqual(['site info edit', 'site colors edit', 'site order edit', 'site tags edit']);
    expect(await call('finish_request', { request, summary: 'Done', outcome: 'done' })).toMatch(/Site info[^]*#\/site\?site/);
  });

  test('settle once their change is published', async () => {
    const request = await start();
    await save(request, 'site', 'info', { old_text: 'Games that move', new_text: 'Games that stay' });
    await db.exec(`delete from public.portfolio_changes where path = 'src/config/site.json'`);
    expect((await did())[0]!.settled_at).not.toBeNull();
  });

  test("aren't for Editors, and nothing else of the site is reached", async () => {
    const request = await start();
    await expect(call('read_item', { kind: 'site', id: 'info' }, EDITOR)).rejects.toThrow(/Only/);
    await expect(call('read_item', { kind: 'site', id: '../../astro.config' })).rejects.toThrow(/no "..\/..\/astro.config" to edit/);
    await save(request, 'site', 'info', { old_text: 'Games that move', new_text: 'Games that stay' });
    expect(await as(EDITOR, 'select id from public.claude_actions')).toEqual([]);
    expect(await as(ADMIN, 'select id from public.claude_actions')).toHaveLength(1);
  });

  test('keep the word rules, and nothing is saved when they stop it', async () => {
    const request = await start();
    await expect(save(request, 'site', 'info', { old_text: 'Games that move', new_text: 'Moon Farm' })).rejects.toThrow(/Nothing was saved/);
    expect(await saved()).toEqual({});
  });
});

describe("the site's rules", () => {
  const pages = new Map([['snake', SNAKE], ['pong', '---\ntitle: Pong\ntags: []\n---\n\nHit.\n']]);
  const now = { schema: SCHEMA, pages, tagsOf: (page: string) => ({ tags: listOf(page, 'tags'), sole: listOf(page, 'sole') }), exists: () => false, heroReady: ['snake'] };
  const stops = (id: string, before: unknown, after: unknown) => siteProblems(id, json(before), typeof after === 'string' ? after : json(after), now).stop.join('\n');

  test('for its texts', () => {
    expect(stops('info', INFO, INFO)).toBe('');
    expect(stops('info', INFO, '{ "title": }')).toMatch(/isn't JSON/);
    expect(stops('info', INFO, { ...INFO, slogan: undefined })).toMatch(/slogan can't be taken out/);
    expect(stops('info', INFO, { ...INFO, extra: 'x' })).toMatch(/no field called extra/);
    expect(stops('info', INFO, { ...INFO, about: { ...INFO.about, first: '' } })).toMatch(/about\.first is a text/);
    expect(stops('info', INFO, { ...INFO, social: [{ icon: 'x', label: 'X', url: 'javascript:alert(1)' }] })).toMatch(/isn't a link/);
    expect(siteProblems('info', json(INFO), json({ ...INFO, social: [...INFO.social, { icon: 'itch-io', label: 'itch.io', url: 'https://itch.io/' }] }), now)).toEqual({ stop: [], look: [expect.stringContaining('"itch-io"')] });
  });

  test('for its colors', () => {
    const color = (change: object) => ({ ...THEME, colors: { background: { ...THEME.colors.background, ...change } } });
    for (const value of ['#fff', 'rgb(0 0 0 / 0.5)', 'tomato']) expect(stops('colors', THEME, color({ value }))).toBe('');
    for (const value of ['', '#12', 'red; } body { display: none', 'url(https://example.com)']) expect(stops('colors', THEME, color({ value }))).toMatch(/isn't a color/);
    expect(stops('colors', THEME, color({ label: 'Back' }))).toMatch(/Only the value/);
  });

  test('for its tags', () => {
    const { puzzle, ...rest } = TAGS;
    expect(stops('tags', TAGS, rest)).toBe('');
    expect(puzzle.label).toBe('Puzzle');
    expect(stops('tags', TAGS, { programmer: TAGS.programmer })).toMatch(/snake/);
    expect(stops('tags', TAGS, { ...TAGS, programmer: { ...TAGS.programmer, category: 'genre' } })).toMatch(/\/developer\/ page/);
    expect(stops('tags', TAGS, { ...TAGS, released: { category: 'genre', label: 'Out' } })).toMatch(/has already/);
    expect(stops('tags', TAGS, { ...TAGS, New: { category: 'genre', label: 'New' } })).toMatch(/lowercase/);
    expect(stops('tags', TAGS, { ...TAGS, fun: { category: 'mood', label: 'Fun' } })).toMatch(/a category the site doesn't/);
    expect(stops('tags', TAGS, { ...TAGS, fun: { category: 'genre', label: 'puzzle' } })).toMatch(/same label/);
    expect(stops('tags', TAGS, { ...TAGS, fun: { category: 'genre', label: 'Fun', icon: 'fun.png' } })).toMatch(/no logo/);
  });

  test('for its lists of games', () => {
    expect(stops('order', ['snake', 'pong'], ['pong'])).toMatch(/and snake isn't/);
    expect(stops('order', ['snake', 'pong'], ['pong', 'snake', 'snake'])).toBe('snake is in it twice.');
    expect(stops('order', ['snake', 'pong'], ['pong', 'snake', 'chess'])).toMatch(/no game called chess/);
    expect(stops('header', ['snake'], ['snake', 'pong'])).toMatch(/pong has no clip made for the header/);
    expect(stops('header', ['snake'], [])).toMatch(/at least one/);
    // A list that's wrong already can still be edited.
    expect(stops('order', ['snake', 'gone'], ['gone', 'snake'])).toBe('');
  });
});

describe("a page's checks", () => {
  const now = { schema: SCHEMA, tags: TAGS as Record<string, { category?: string }>, exists: (path: string) => FILES.has(path) };
  const check = (from: string, to: string) => checkPage(SNAKE, SNAKE.replace(from, () => to), now);
  const stops = async (from: string, to: string) => (await check(from, to)).stop.join('\n');

  test('pass a good one', async () => {
    expect(await checkPage('', SNAKE, now)).toEqual({ stop: [], left: [] });
    expect(await checkPage('', SNAKE.replace('alt="A snake"', `alt='A "big" snake'`), now)).toEqual({ stop: [], left: [] });
    expect(await stops('Eat the apples.', 'Eat **the** [apples](https://example.com).<br />')).toBe('');
  });

  test('stop MDX the site cannot build, with its line', async () => {
    expect(await stops('Eat the apples.', 'Eat {the apples.')).toMatch(/isn't MDX[^]*Line 10/);
    expect(await stops('</Work>', '')).toMatch(/Work/);
  });

  test('stop code, which would run when the site is built', async () => {
    expect(await stops('Eat the apples.', 'Eat {process.env.SECRET}')).toMatch(/would run as code/);
    expect(await stops('\n<Work', '\nimport fs from "node:fs"\n\n<Work')).toMatch(/no import or export/);
    expect(await stops('Eat the apples.', '<script>alert(1)</script>')).toMatch(/not <script>/);
    expect(await stops('alt="A snake"', 'alt={evil()}')).toMatch(/text between quotes|alt/);
    expect(await stops('Eat the apples.', '[Eat](javascript:alert(1))')).toMatch(/isn't a link/);
  });

  test('stop fields, tags, sections and pictures the site has no place for', async () => {
    expect(await stops('unity,', 'unreal,')).toMatch(/no tag called "unreal"/);
    expect(await stops('sole: [programmer]', 'sole: [unity]')).toMatch(/isn't a role/);
    expect(await stops('title: Snake', 'title: Snake\nsummary: This one is far too long to fit')).toMatch(/the most is 20/);
    expect(await stops('title: Snake', 'title: Snake\nhighlight: "red"')).toMatch(/highlight/);
    expect(await stops('section="developer"', 'section="chef"')).toMatch(/no section called "chef"/);
    expect(await stops('snake/a.webp', 'snake/b.webp')).toMatch(/no file at snake\/b\.webp/);
  });

  test("say what a page still needs without stopping an edit for it", async () => {
    const without = await checkPage(SNAKE, SNAKE.replace(/<Work section="developer">\n\n|\n<\/Work>\n/g, '').replace(' alt="A snake"', ''), now);
    expect(without.stop).toEqual([]);
    expect(without.left).toEqual([expect.stringContaining('/developer/'), expect.stringContaining('needs an alt')]);
    const broken = SNAKE.replace('Eat them all.', 'Eat {them');
    expect((await checkPage(broken, broken.replace('Eat the apples.', 'Eat apples.'), now)).stop).toEqual([]);
  });

  test('come with the answer to a save, and a broken page is never saved', async () => {
    const request = await start();
    await expect(save(request, 'post', 'snake', { old_text: 'Eat the apples.', new_text: 'Eat {the apples.' })).rejects.toThrow(/Nothing was saved[^]*isn't MDX/);
    expect(await saved()).toEqual({});
    expect(await save(request, 'post', 'snake', { old_text: 'Eat the apples.', new_text: 'Eat apples.' })).toMatch(/passes the site's checks[^]*#\/games\/snake/);
    expect(await call('create_item', { request, kind: 'post', name: 'Chess', cover: 'snake.webp', content: 'Mate.' })).toContain("passes the site's checks");
    await expect(call('create_item', { request, kind: 'post', name: 'Go', cover: 'snake.webp', content: '<Board />' })).rejects.toThrow(/not <Board>/);
  });
});

describe('expected_count', () => {
  test('changes every place, in a CV and in a page', async () => {
    const request = await start();
    await save(request, 'cv', cv, { old_text: 'Unity', new_text: 'Godot', expected_count: 2 });
    expect((await db.query('select content from public.cv_documents where id = $1', [cv])).rows).toEqual([{ content: '= Work\nGodot here. Godot there.\nportfolio.example\n' }]);
    await save(request, 'post', 'snake', { old_text: 'Eat', new_text: 'Bite', expected_count: 2 });
    expect((await saved())[`${GAMES}/snake.mdx`]).toContain('Bite the apples. Bite them all.');
  });

  test('saves nothing when the count is another', async () => {
    const request = await start();
    await expect(save(request, 'cv', cv, { old_text: 'Work', new_text: 'Jobs' }, { old_text: 'Unity', new_text: 'Godot', expected_count: 3 })).rejects.toThrow(/is in the text 2 times. expected_count says 3/);
    await expect(save(request, 'cv', cv, { old_text: 'Unity', new_text: 'Godot' })).rejects.toThrow(/unless expected_count says 2/);
    expect(await did()).toEqual([]);
  });

  test("makes one change of all the places for the editor's history", () => {
    expect(changeSets('a.b.a\nc', [{ old_text: 'a', new_text: 'x\ny', expected_count: 2 }], '').updates).toEqual([[[1, 'x', 'y'], 3, [1, 'x', 'y'], 2]]);
  });
});

describe('pictures', () => {
  const PICTURE = { name: 'boss.png', type: 'image/webp', content: btoa('small'), full: btoa('full size') };

  test('are listed with the games that use them, and shown', async () => {
    expect(await call('list_items', { kind: 'media' })).toContain('snake: snake.webp, snake/a.webp');
    expect(await answerOf('read_item', { kind: 'media', id: 'snake/a.webp' })).toEqual([{ type: 'text', text: expect.stringContaining("These games use it: snake") }, { type: 'image', data: btoa('picture'), mimeType: 'image/webp' }]);
    await expect(call('read_item', { kind: 'media', id: 'src/../secret.webp' })).rejects.toThrow(/no picture or clip/);
  });

  test('come from the request at full size, and go once nothing uses them', async () => {
    const request = await attached([PICTURE]);
    expect(await answerOf('open_attachment', { request, number: 1 })).toEqual([{ type: 'image', data: PICTURE.content, mimeType: 'image/webp' }]);
    expect(await call('create_item', { request, kind: 'media', name: 'Boss Fight.png', attachment: 1, folder: 'snake' })).toContain('snake/boss-fight.webp');
    const path = `${GAMES}/snake/boss-fight.webp`;
    expect(new TextDecoder().decode(objects.get(`portfolio-media/${path}`) as Uint8Array)).toBe('full size');
    expect(await saved()).toEqual({ [path]: 'file' });
    expect(await answerOf('read_item', { kind: 'media', id: 'snake/boss-fight.webp' })).toContainEqual({ type: 'image', data: PICTURE.full, mimeType: 'image/webp' });
    await expect(call('create_item', { request, kind: 'media', name: 'boss-fight', attachment: 1, folder: 'snake' })).rejects.toThrow(/already/);

    await save(request, 'post', 'snake', { old_text: 'Eat them all.', new_text: 'Eat them all.\n\n<Media image="snake/boss-fight.webp" alt="A boss" />' });
    const [added] = await did();
    await expect(revert([added!.id])).rejects.toThrow(/is used in snake/);
    await db.exec(`update public.portfolio_changes set content = 'x' where kind = 'text'`);
    expect(await revert([added!.id])).toMatchObject({ uploads: [path] });
    expect(await saved()).not.toHaveProperty([path]);
  });

  test("need an attachment and a folder there is, and leave no upload behind when they fail", async () => {
    const request = await attached([PICTURE, { name: 'a.txt', type: 'text/plain', content: 'x' }]);
    const add = (args: object) => call('create_item', { request, kind: 'media', name: 'boss', ...args });
    await expect(add({ folder: 'snake' })).rejects.toThrow(/only sent in this chat[^]*#\/claude\//);
    await expect(add({ attachment: 1, folder: 'chess' })).rejects.toThrow(/no game with the address "chess"/);
    await expect(add({ attachment: 2, folder: 'snake' })).rejects.toThrow(/isn't a picture/);
    await expect(add({ attachment: 3, folder: 'snake' })).rejects.toThrow(/no file 3/);
    expect([objects.size, await did()]).toEqual([0, []]);
  });
});

describe('the rest of the media', () => {
  const SMALL = { name: 'boss.png', type: 'image/webp', content: btoa('small'), full: btoa('full size') };
  const MP4 = new TextEncoder().encode('\0\0\0\u0018ftypmp42 a clip');
  const CLIP = { name: 'Boss fight.mp4', type: 'video/mp4', object: '11111111-1111-4111-8111-111111111111.mp4' };
  const BANNER = 'src/assets/banner.webp';
  const BIG = 'x'.repeat(100_000);
  const more = new Map([...FILES, [BANNER, 'banner'], [`${GAMES}/shared/big.webp`, BIG], ['src/config/cvs.json', json({ general: '/Test_CV.pdf', developer: '/Test_CV_Developer.pdf' })], ['public/Test_CV.pdf', 'pdf']]);
  const site = draftOf(more, SCHEMA);
  const on = (name: string, args: object = {}, user = ADMIN) => call(name, args, user, site);
  const upload = (path: string) => objects.get(`portfolio-media/${path}`);

  test('a file no game uses is deleted as a change that can be taken back, and one in use is not', async () => {
    const request = await attached([SMALL]);
    await expect(on('delete_item', { request, kind: 'media', id: 'snake/a.webp' })).rejects.toThrow(/These games use snake\/a\.webp: snake/);
    await expect(on('delete_item', { request, kind: 'media', id: 'snake.webp' })).rejects.toThrow(/use snake\.webp: snake/);
    expect(await on('delete_item', { request, kind: 'media', id: 'shared/big.webp' })).toMatch(/Deleted[^]*Changes page/);
    const path = `${GAMES}/shared/big.webp`;
    expect(await saved()).toEqual({ [path]: 'delete' });
    await expect(on('delete_item', { request, kind: 'media', id: 'shared/big.webp' })).rejects.toThrow(/no picture or clip/);
    expect(await revert([(await did())[0]!.id])).toEqual({ conflicts: [], uploads: [] });
    expect(await saved()).toEqual({});
  });

  test("a page that names it by a saved change keeps it, and so does another game's on the draft", async () => {
    const files = new Map([...more, [`${GAMES}/pong.mdx`, '---\ntitle: Pong\ntags: []\n---\n\n<Media image="shared/big.webp" alt="Big" />\n']]);
    const request = await attached([]);
    const remove = () => call('delete_item', { request, kind: 'media', id: 'shared/big.webp' }, ADMIN, draftOf(files, SCHEMA));
    await as(ADMIN, `insert into public.portfolio_changes (path, kind, content) values ('${GAMES}/pong.mdx', 'text', 'Nothing.')`);
    await expect(remove()).rejects.toThrow(/use shared\/big\.webp: pong/);
    expect(await did()).toEqual([]);
  });

  test("the request's own picture goes away whole, and someone else's stays", async () => {
    const request = await attached([SMALL]);
    await on('create_item', { request, kind: 'media', name: 'boss', attachment: 1, folder: 'shared' });
    expect(upload(`${GAMES}/shared/boss.webp`)).toBeDefined();
    await on('delete_item', { request, kind: 'media', id: 'shared/boss.webp' });
    expect([await saved(), upload(`${GAMES}/shared/boss.webp`)]).toEqual([{}, undefined]);
    await as(OTHER, `insert into public.portfolio_changes (path, kind) values ('${GAMES}/shared/theirs.webp', 'file')`);
    await expect(on('delete_item', { request, kind: 'media', id: 'shared/theirs.webp' })).rejects.toThrow(/only a person decides/);
  });

  test("deleting waits for the person's yes in a request that a chat started", async () => {
    const request = await start();
    const remove = () => on('delete_item', { request, kind: 'media', id: 'shared/big.webp' });
    await expect(remove()).rejects.toThrow(/needs the person's OK[^]*press Allow/);
    expect(await saved()).toEqual({});
    const [hold] = await as<{ id: number; name: string }>(ADMIN, 'select id, name from public.claude_holds');
    expect(hold!.name).toBe('shared/big.webp');
    await as(ADMIN, 'select public.claude_decide($1, true)', [[hold!.id]]);
    expect(await remove()).toContain('Deleted');
  });

  test('a clip waits in its own bucket and is added like a picture', async () => {
    objects.set(`claude-files/${CLIP.object}`, MP4);
    objects.set('claude-files/22222222-1111-4111-8111-111111111111.mp4', new TextEncoder().encode('<html>not a clip'));
    const request = await attached([CLIP, { ...CLIP, object: '22222222-1111-4111-8111-111111111111.mp4' }]);
    expect(await on('open_attachment', { request, number: 1 })).toContain('is a clip');
    expect(await on('create_item', { request, kind: 'media', name: 'Boss fight', attachment: 1, folder: 'snake' })).toContain('<Media video="snake/boss-fight.mp4"');
    expect(upload(`${GAMES}/snake/boss-fight.mp4`)).toEqual(MP4);
    await expect(on('create_item', { request, kind: 'media', name: 'Other', attachment: 2, folder: 'snake' })).rejects.toThrow(/isn't really an MP4/);
    await expect(on('set_header_background', { request, attachment: 1 })).rejects.toThrow(/not a clip/);
  });

  test('the picture behind the header changes, again too, and goes back', async () => {
    const request = await attached([SMALL]);
    expect(await answerOf('read_item', { kind: 'site', id: 'background' }, ADMIN, site)).toContainEqual({ type: 'image', data: btoa('banner'), mimeType: 'image/webp' });
    expect(await on('set_header_background', { request, attachment: 1 })).toContain('#/site?banner');
    await on('set_header_background', { request, picture: 'snake/a.webp' });
    expect(new TextDecoder().decode(upload(BANNER) as Uint8Array)).toBe('picture');
    expect((await did()).map(({ kind, item, action }) => `${kind} ${item} ${action}`)).toEqual(['site background edit']);
    expect(await on('list_items', { kind: 'site' })).toMatch(/id background\), with changes waiting/);
    expect(await on('finish_request', { request, summary: 'Done', outcome: 'done' })).toContain('Header background');
    expect(await revert([(await did())[0]!.id])).toEqual({ conflicts: [], uploads: [BANNER] });
    expect(await saved()).toEqual({});
    await expect(on('set_header_background', { request })).rejects.toThrow(/Say which picture/);
  });

  test('a header picture that a person has waiting is left alone, and so is one they put over Claude\'s', async () => {
    const request = await attached([SMALL]);
    await as(OTHER, `insert into public.portfolio_changes (path, kind) values ('${BANNER}', 'file')`);
    await expect(on('set_header_background', { request, attachment: 1 })).rejects.toThrow(/waits on the Changes page already/);
    expect(upload(BANNER)).toBeUndefined();
    await db.exec('delete from public.portfolio_changes');
    await on('set_header_background', { request, attachment: 1 });
    await as(OTHER, `update public.portfolio_changes set kind = 'file'`);
    await expect(on('set_header_background', { request, attachment: 1 })).rejects.toThrow(/waits on the Changes page already/);
    const [action] = await did();
    expect(await revert([action!.id])).toMatchObject({ conflicts: [{ what: 'file' }], uploads: [] });
    expect(await saved()).toEqual({ [BANNER]: 'file' });
  });

  test('a picture too big for an answer is shown by the copy a panel made of that version', async () => {
    const read = () => answerOf('read_item', { kind: 'media', id: 'shared/big.webp' }, ADMIN, site);
    expect((await read())[0]!.text).toMatch(/hasn't made a smaller copy yet/);
    const path = `${GAMES}/shared/big.webp`;
    const keep = (sha: string | null, user = ADMIN, claude = false) => as(user, `select public.claude_keep_view($1, $2, null, 'image/webp', 'c21hbGw=')`, [path, sha], claude);
    await keep('older');
    expect((await read())[1]).toBeUndefined();
    await keep(site.sha(path));
    expect(await read()).toEqual([{ type: 'text', text: expect.stringContaining('smaller copy') }, { type: 'image', data: 'c21hbGw=', mimeType: 'image/webp' }]);
    expect((await as<{ r: object }>(ADMIN, 'select public.claude_views_made() as r'))[0]!.r).toEqual({ [path]: site.sha(path) });
    await expect(keep('x', EDITOR)).rejects.toThrow(/Only the panel/);
    await expect(keep('x', ADMIN, true)).rejects.toThrow(/Only the panel/);
  });

  describe("a CV's PDF", () => {
    const PDF = 'public/Test_CV.pdf';
    const ask = (request: string, args: object = {}) => on('put_cv_on_site', { request, cv, role: 'general', ...args });
    const take = async (user = ADMIN) => (await as<{ r: { id: string; path: string } | null }>(user, 'select public.claude_pdf_take() as r'))[0]!.r;
    const made = (id: string, problem: string | null = null, user = ADMIN) => as(user, `select public.claude_pdf_made($1, 1, null, null, 'Two pages', $2)`, [id, problem]);

    test("is asked for, and made in review by the panel of whoever asked", async () => {
      const request = await start();
      await expect(ask(request, { role: 'chef' })).rejects.toThrow(/no CV for "chef"[^]*general, developer/);
      expect(await ask(request)).toMatch(/don't have it open now/);
      expect(await saved()).toEqual({});
      expect(await take(OTHER)).toBeNull();
      const wanted = (await take())!;
      expect(wanted.path).toBe(PDF);
      expect(await take()).toBeNull();
      await expect(made(wanted.id, null, OTHER)).rejects.toThrow(/Nobody waits/);
      await made(wanted.id);
      expect(await saved()).toEqual({ [PDF]: 'file' });
      expect((await db.query<{ ready_at: Date | null; approved_at: Date | null }>('select ready_at, approved_at from public.portfolio_changes')).rows[0]).toMatchObject({ ready_at: expect.anything(), approved_at: null });
      expect(await on('open_request', { request })).toMatch(/PDFs for the site[^]*"Main" as the CV for "general": made/);
      expect(await on('finish_request', { request, summary: 'Done', outcome: 'done' })).toContain('#/site?cvs');
      expect(await revert([(await did())[0]!.id])).toEqual({ conflicts: [], uploads: [PDF] });
      expect(await saved()).toEqual({});
    });

    test('says why when the checks stop it, and puts nothing there', async () => {
      const request = await start();
      await ask(request);
      await made((await take())!.id, 'It has 2 pages.');
      expect([await saved(), await did()]).toEqual([{}, []]);
      expect(await on('open_request', { request })).toMatch(/not made, because of this:\n> It has 2 pages/);
    });

    test("leaves a PDF a person put there, and takes no letter or layout", async () => {
      const request = await start();
      await ask(request);
      const wanted = (await take())!;
      await as(OTHER, `insert into public.portfolio_changes (path, kind) values ('${PDF}', 'file')`);
      await expect(as(ADMIN, 'select public.claude_pdf_free($1)', [wanted.id])).rejects.toThrow(/waits on the Changes page already/);
      await expect(made(wanted.id)).rejects.toThrow(/waits on the Changes page already/);
      const layout = (await as<{ id: string }>(ADMIN, `insert into public.cv_documents (kind, name, content) values ('layout', 'Look', '#let cv(body) = body') returning id`))[0]!.id;
      await expect(ask(request, { cv: layout, role: 'developer' })).rejects.toThrow(/Only a CV of the library/);
    });
  });

  test('files are added to a request that a chat started, by whoever asked', async () => {
    const request = await start();
    const attach = (user = ADMIN, claude = false) => as(user, 'select public.claude_attach($1, $2)', [request, JSON.stringify(SMALL)], claude);
    await expect(attach(OTHER)).rejects.toThrow(/Only who asked/);
    await expect(attach(ADMIN, true)).rejects.toThrow(/Only a person/);
    await attach();
    expect((await as<{ r: object[] }>(ADMIN, 'select public.claude_files($1) as r', [request]))[0]!.r).toEqual([{ name: 'boss.png', type: 'image/webp' }]);
    expect(await on('open_request', { request })).toContain('1. boss.png (image/webp)');
    expect(await on('create_item', { request, kind: 'media', name: 'boss', attachment: 1, folder: 'shared' })).toContain('shared/boss.webp');
    for (let more = 0; more < 19; more++) await attach();
    await expect(attach()).rejects.toThrow(/No more files fit/);
  });

  test("clips that no request has anymore are found, and an app can't look", async () => {
    await db.exec(`alter table storage.objects add column if not exists created_at timestamptz default now()`);
    await db.query(`insert into storage.objects (bucket_id, name, created_at) values ('claude-files', $1, now() - interval '2 days'), ('claude-files', 'old.mp4', now() - interval '2 days'), ('claude-files', 'new.mp4', now())`, [CLIP.object]);
    await attached([CLIP]);
    expect((await as<{ r: string[] }>(ADMIN, 'select public.claude_old_files() as r'))[0]!.r).toEqual(['old.mp4']);
    await expect(as(ADMIN, 'select public.claude_old_files()', [], true)).rejects.toThrow(/Only the panel/);
  });
});

describe('the career context', () => {
  const propose = (request: string, user = ADMIN) => call('propose_edit', { path: 'projects/snake.md', version: 1, why: 'It changed', request, edits: [{ old_text: 'Unity', new_text: 'Godot' }] }, user);

  test('is proposed as a part of a request, and changes only once approved', async () => {
    const request = await start();
    await save(request, 'post', 'snake', { old_text: 'Eat the apples.', new_text: 'Eat apples.' });
    await propose(request);
    expect(await as(ADMIN, 'select content from public.context_files')).toEqual([{ content: 'Snake was made with Unity.' }]);
    const [open] = (await as<{ r: { id: string; done: unknown[]; proposed: object[] }[] }>(ADMIN, 'select public.claude_current() as r'))[0]!.r;
    expect(open).toMatchObject({ id: request, done: [{ item: 'snake' }], proposed: [{ path: 'projects/snake.md', status: 'pending', what: 'edit' }] });
    expect(await call('open_request', { request })).toContain('projects/snake.md, waits for Roger');
    expect(await call('finish_request', { request, summary: 'Done', outcome: 'done' })).toMatch(/projects\/snake\.md, waits for Roger/);
  });

  test("can be all of a request, which stays in its history", async () => {
    const request = await start();
    await propose(request);
    expect(await call('finish_request', { request, summary: 'Proposed it', outcome: 'done' })).toMatch(/Nothing was saved for this request besides that/);
    // A new request is when the old ones go.
    await db.exec(`update public.claude_requests set finished_at = now() - interval '90 days', asked_at = now() - interval '90 days', heard_at = now() - interval '90 days'`);
    await start(OTHER);
    expect((await db.query('select id from public.claude_requests where asked_by = $1', [ADMIN])).rows).toEqual([{ id: request }]);
  });

  test("isn't tied to someone else's request, and then nothing is proposed", async () => {
    const request = await start(OTHER);
    await expect(propose(request)).rejects.toThrow(/doesn't exist for this account/);
    expect((await db.query('select id from public.context_proposals')).rows).toEqual([]);
  });
});

describe('search', () => {
  test('finds a word in every kind, with what opens it', async () => {
    const text = await call('search', { query: 'unity' });
    expect(text).toMatch(/projects\/snake\.md:1: Snake was made with Unity\.[^]*"Main" \(id [0-9a-f-]{36}\):2: Unity here[^]*snake:4: tags[^]*info:\d+:[^]*tags:\d+:/);
    expect(text).toContain("Searched: the career context, the CVs and letters, the layouts, the games' pages, the site's own texts.");
    expect(await call('search', { query: 'portfolio.example', only: ['cv'] })).toMatch(/"Main"[^]*since you didn't ask: the career context/);
  });

  test('says a name that has the words once, and not with every line under it', async () => {
    expect(await call('search', { query: 'snake', only: ['post'] })).toMatch(/\nsnake\nsnake:2: title: Snake\nsnake:3: img[^\n]*\nsnake:12: <Media[^\n]*\n\nSearched/);
  });

  test('finds what was just saved', async () => {
    await save(await start(), 'site', 'info', { old_text: 'Games that move', new_text: 'Games that stay' });
    expect(await call('search', { query: 'that stay' })).toContain('info:3: "slogan": "Games that stay"');
  });

  test("says what it couldn't read, and still answers with the rest", async () => {
    const gone = { ...draft, files: () => Promise.reject(new Error('GitHub is down')) };
    expect(await call('search', { query: 'unity' }, ADMIN, gone)).toMatch(/projects\/snake\.md:1[^]*Couldn't read the games' pages, so it may be there too: GitHub is down/);
  });
});
