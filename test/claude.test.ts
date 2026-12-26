/**
 * Edits asked for with "Edit with Claude", from the request in the panel to what's saved, spoken
 * to the way Claude does (MCP over HTTP) with the database's own rules behind it.
 */
import type { PGlite } from '@electric-sql/pglite';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { changeSets, checkEdit, fieldProblems, openBrackets, tagProblems } from '../supabase/functions/career/edits.ts';
import { careerServer } from '../supabase/functions/career/server.ts';
import { databaseStore } from '../supabase/functions/career/store.ts';
import { authorsOf, commitMessage, type Change } from '../supabase/functions/portfolio/logic.ts';
import { freshDb } from './db.ts';
import { adminClient, draftOf, userClient } from './supabase.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const LISTS = { never: ['Moon Farm'], companies: [{ name: 'Star Studio', aliases: ['star'], words: ['clone'] }] };
const ID = '83bb5852-384d-4c64-92cf-696283d83998';
const PAGE = '---\ntitle: Snake\n---\n\nEat the apples.\n\n<Media image="snake/a.webp" alt="A snake" />\n\nGrow long.\n';
const GAMES = 'src/content/games';
const PATH = `${GAMES}/snake.mdx`;
/** The draft branch: two games, and what every site has. */
const FILES: [string, string][] = [
  [PATH, PAGE],
  [`${GAMES}/snake.webp`, 'cover'],
  [`${GAMES}/snake/a.webp`, 'picture'],
  [`${GAMES}/pong.mdx`, '---\ntitle: "Pong: Again"\nimg: ./pong.webp\ntags: [unity,\n  solo]\nstartDate: 2020\n---\n\nHit the ball.\n'],
  [`${GAMES}/pong.webp`, 'cover'],
  [`${GAMES}/order.json`, '[\n  "pong",\n  "snake"\n]\n'],
  [`${GAMES}/hero.json`, '[\n  "snake"\n]\n'],
  ['src/config/tags.json', '{ "unity": {}, "solo": {}, "2d": {} }'],
];
const branch = new Map(FILES);
const draft = draftOf(branch);
/** What's in the buckets. */
const objects = new Map<string, unknown>();

let db: PGlite;
let cv: string;

/** Runs SQL as someone, in the panel or through Claude connected to their account. */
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
const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;

/** What store.ts asks the Data API for, as SQL. `meanwhile` runs once, between Claude reading the text and saving it. */
let meanwhile: (() => Promise<unknown>) | null = null;
const store = (user: string) =>
  databaseStore(
    userClient((sql, params) => as(user, sql, params, true), async (name) => {
      const run = /save|post/.test(name) ? meanwhile : null;
      if (run) meanwhile = null;
      await run?.();
    }),
    adminClient(LISTS, objects),
    draft,
  );

interface Content {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}
/** One tool call. Gives back what's in its answer, or throws the reason it was refused for. */
async function answerOf(name: string, args: object, user = ADMIN): Promise<Content> {
  const response = await createMcpHandler(() => careerServer(store(user))).fetch(
    new Request('https://project.supabase.co/functions/v1/career', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const text = await response.text();
  const { result, error } = JSON.parse(/^data: (.+)$/m.exec(text)?.[1] ?? text);
  if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
  return result.content[0];
}
const call = async (name: string, args: object, user = ADMIN) => (await answerOf(name, args, user)).text!;
const save = (request: string, old_text: string, new_text: string, user = ADMIN) => call('save_edit', { request, edits: [{ old_text, new_text }] }, user);

const askCv = async (user = ADMIN, id = cv) => (await as<{ id: string }>(user, `insert into public.claude_requests (document_id, instructions) values ($1, 'Make it shorter') returning id`, [id]))[0]!.id;
const askPost = async () => (await as<{ id: string }>(ADMIN, `insert into public.claude_requests (game, instructions) values ('snake', 'Say more about the apples') returning id`))[0]!.id;
const doc = () => one<{ version: number; content: string }>('select * from public.cv_documents where id = $1', [cv]);
const change = () => one<{ content: string; base_sha: string; through_claude: boolean; updated_by: string; ready_at: string | null; updated_at: string }>('select * from public.portfolio_changes where path = $1', [PATH]);
const asked = (id: string) => one<{ saves: number; started_at: unknown; finished_at: unknown; settled_at: unknown; summary: string | null }>('select * from public.claude_requests where id = $1', [id]);
interface Action {
  id: number;
  action: string;
  kind: string;
  item: string;
  name: string;
  before: { content: string };
  after: { content: string };
  affects: string[];
  settled_at: string | null;
  reverted_at: string | null;
}
/** What the history has for a request. */
const did = async (id: string) => (await db.query<Action>('select * from public.claude_actions where request_id = $1 order by id', [id])).rows;
const typeCv = async (user: string, body: string) => {
  const { version, content } = await doc();
  await as(user, 'select public.cv_push($1, $2, $3, $4, $5)', [cv, version, JSON.stringify([[[content.length, ...body.split('\n')]]]), body, 'x']);
};
const typePost = (user: string, body: string) => as(user, `insert into public.portfolio_changes (path, kind, content, base_sha) values ($1, 'text', $2, $3) on conflict (path) do update set content = excluded.content`, [PATH, body, draft.sha(PATH)]);

beforeAll(async () => {
  db = await freshDb();
  await db.query(`insert into auth.users (id, email) values ($1, 'o@x.com'), ($2, 'a@x.com'), ($3, 'e@x.com')`, [OWNER, ADMIN, EDITOR]);
  await db.query(`insert into public.portfolio_members (user_id, role, email, display_name) values ($1, 'owner', 'o@x.com', 'Olive'), ($2, 'admin', 'a@x.com', 'Ada'), ($3, 'editor', 'e@x.com', 'Edu')`, [OWNER, ADMIN, EDITOR]);
  await db.exec('begin');
  const layout = (await as<{ id: string }>(OWNER, `insert into public.cv_documents (kind, name, content) values ('layout', 'Plain', '#let project(it) = it') returning id`))[0]!.id;
  cv = (await as<{ id: string }>(OWNER, `insert into public.cv_documents (kind, name, content, layout_id) values ('cv', 'Designer', E'= Work\\n#project([One])\\nMade a 🎮 game.\\n', $1) returning id`, [layout]))[0]!.id;
  await db.exec('commit');
}, 60_000);
beforeEach(async () => {
  branch.clear();
  for (const [path, text] of FILES) branch.set(path, text);
  objects.clear();
  await db.exec('begin');
});
afterEach(() => db.exec('rollback'));

test('where someone works with Claude is their own choice, and starts as the app', async () => {
  const apps = async () => (await db.query<{ claude_app: string }>('select claude_app from public.portfolio_members order by email')).rows.map((row) => row.claude_app);
  expect(await apps()).toEqual(['desktop', 'desktop', 'desktop']);
  await as(ADMIN, `select public.portfolio_set_claude_app('web')`);
  expect(await apps()).toEqual(['web', 'desktop', 'desktop']);
  await expect(as(ADMIN, `select public.portfolio_set_claude_app('phone')`)).rejects.toThrow(/claude_app/);
  await expect(as(ADMIN, `update public.portfolio_members set claude_app = 'web'`)).rejects.toThrow(/permission denied/);
  await expect(as('00000000-0000-0000-0000-0000000000ff', `select public.portfolio_set_claude_app('web')`)).rejects.toThrow(/Only a member/);
});

describe('a CV', () => {
  test('goes from the request to a card under Editing, marked as Claude for that person', async () => {
    const id = await askCv();
    const shown = await call('open_request', { request: id });
    for (const part of ['Make it shorter', 'Made a 🎮 game.', '#let project(it) = it', 'no open comments', '"Designer"']) expect(shown).toContain(part);
    expect((await asked(id)).started_at).not.toBeNull();

    const answer = await save(id, 'Made a 🎮 game.', 'Made a small 🎮 game.\nAnd shipped it.');
    expect(answer).toMatch(/on the Changes page/);
    expect(answer).toMatch(/isn't on the site/);
    expect((await doc()).content).toBe('= Work\n#project([One])\nMade a small 🎮 game.\nAnd shipped it.\n');
    expect(await one('select updated_by, through_claude, ready_at from public.cv_edits where document_id = $1', [cv])).toEqual({ updated_by: ADMIN, through_claude: true, ready_at: null });
    expect((await db.query('select through_claude, authors from public.cv_versions where document_id = $1 order by number', [cv])).rows).toEqual([
      { through_claude: false, authors: [OWNER] },
      { through_claude: true, authors: [ADMIN] },
    ]);

    expect(await call('finish_request', { request: id, outcome: 'done', summary: 'Said more.' })).toContain(`#/claude/${id}`);
    expect(await asked(id)).toMatchObject({ saves: 1, summary: 'Said more.' });
    expect((await asked(id)).finished_at).not.toBeNull();
  });

  test('gets each save to the open editors as a change that fits their text', async () => {
    const id = await askCv();
    await call('save_edit', { request: id, edits: [{ old_text: 'Made', new_text: 'Built' }, { old_text: ' game.\n', new_text: '' }] });
    const { payload } = await one<{ payload: { base: number; client: string; updates: unknown[] } }>(`select payload from realtime.messages where topic = $1 and event = 'edit' order by id desc limit 1`, [`cv:${cv}`]);
    expect(payload).toMatchObject({ base: 1, client: 'claude', updates: [[23, [4, 'Built'], 12], [33, [7]]] });
    expect((await doc()).content).toBe('= Work\n#project([One])\nBuilt a 🎮');
  });

  test("keeps what someone types elsewhere, and doesn't share its history with them", async () => {
    const id = await askCv();
    meanwhile = async () => typeCv(OWNER, (await doc()).content.replace('One', 'Two'));
    await save(id, 'Made a', 'Made my');
    expect((await doc()).content).toBe('= Work\n#project([Two])\nMade my 🎮 game.\n');
    await typeCv(ADMIN, (await doc()).content.replace('game', 'toy'));
    await save(id, 'my', 'our');
    expect((await db.query<{ through_claude: boolean }>('select through_claude from public.cv_versions where document_id = $1 order by number', [cv])).rows.map((row) => row.through_claude)).toEqual([false, false, true, false, true]);
    // Two stretches, each only with what Claude did.
    const [first, second] = await did(id);
    expect([first!.before.content.includes('Two'), first!.after.content.includes('Made my')]).toEqual([true, true]);
    expect([second!.before.content.includes('Made my 🎮 toy'), second!.after.content.includes('Made our 🎮 toy')]).toEqual([true, true]);
  });

  test('is not saved over a piece someone changed meanwhile', async () => {
    const id = await askCv();
    meanwhile = async () => typeCv(OWNER, (await doc()).content.replace('Made', 'Drew'));
    await expect(save(id, 'Made a', 'Made my')).rejects.toThrow(/isn't in the text.*Nothing was saved/s);
    expect((await doc()).content).toContain('Drew a');
  });

  test("takes back a ready mark, like anyone's edit", async () => {
    await typeCv(ADMIN, 'x');
    await as(ADMIN, 'select public.cv_set_ready($1, true)', [cv]);
    await save(await askCv(), 'x', 'y');
    expect(await one('select ready_at from public.cv_edits where document_id = $1', [cv])).toEqual({ ready_at: null });
  });

  test('that was sent stays as it is', async () => {
    const id = await askCv();
    await as(ADMIN, `select public.cv_freeze($1, 1, 'Someone')`, [cv]);
    await expect(save(id, 'Made', 'Built')).rejects.toThrow(/was sent/);
  });
});

describe("a game's page", () => {
  test('without a saved change starts one from the draft', async () => {
    const id = await askPost();
    expect(await call('open_request', { request: id })).toContain('Eat the apples.');
    await save(id, 'Eat the apples.', 'Eat the red apples.');
    expect(await change()).toMatchObject({ content: PAGE.replace('the apples', 'the red apples'), base_sha: draft.sha(PATH), through_claude: true, updated_by: ADMIN });
    // The next person to type is the one it's from.
    await typePost(EDITOR, PAGE);
    expect(await change()).toMatchObject({ through_claude: false, updated_by: EDITOR });
  });

  test('keeps what others save in between', async () => {
    const id = await askPost();
    meanwhile = () => typePost(EDITOR, PAGE.replace('Grow long', 'Grow longer'));
    await save(id, 'Eat the apples.', 'Eat the red apples.');
    expect((await change()).content).toBe(PAGE.replace('the apples', 'the red apples').replace('Grow long', 'Grow longer'));
    expect(await did(id)).toHaveLength(1);
  });

  test('that was committed since goes on from the new page', async () => {
    const id = await askPost();
    await save(id, 'Eat', 'Chew');
    branch.set(PATH, PAGE.replace('Eat', 'Chew'));
    await as(ADMIN, 'delete from public.portfolio_changes where path = $1', [PATH]);
    expect(await asked(id)).toMatchObject({ settled_at: expect.any(Date) });
    await save(id, 'Chew the apples', 'Chew all apples');
    expect(await change()).toMatchObject({ content: PAGE.replace('Eat the', 'Chew all'), base_sha: draft.sha(PATH) });
    expect(await did(id)).toHaveLength(2);
    expect((await asked(id)).settled_at).toBeNull();
  });

  test('that is not anywhere says so', async () => {
    branch.delete(PATH);
    await expect(call('open_request', { request: await askPost() })).rejects.toThrow(/no game with the address "snake"/);
  });

  test('has its comments answered in the name of Claude for that person', async () => {
    const [{ id: note }] = (await as<{ id: string }>(EDITOR, `insert into public.portfolio_notes (game, body) values ('snake', 'Which apples?') returning id`)) as [{ id: string }];
    const id = await askPost();
    expect(await call('open_request', { request: id })).toMatch(/by Edu, about the whole text:\n> Which apples\?/);
    await call('answer_comment', { request: id, comment: note, text: 'The red ones now.' });
    expect(await one('select body, author, through_claude from public.portfolio_notes where reply_to = $1', [note])).toEqual({ body: 'The red ones now.', author: ADMIN, through_claude: true });
    await expect(call('answer_comment', { request: id, comment: ID, text: 'Hi' })).rejects.toThrow(/doesn't exist anymore/);
  });
});

describe('what it can reach', () => {
  test('is only what its own person asked for', async () => {
    const id = await askCv();
    await expect(call('open_request', { request: id }, OWNER)).rejects.toThrow(/doesn't exist for this account/);
    await expect(call('open_request', { request: id }, EDITOR)).rejects.toThrow(/Only the Owner and Admins/);
    await expect(askCv(EDITOR)).rejects.toThrow(/row-level security/);
    await expect(as(ADMIN, `insert into public.claude_requests (document_id, instructions, asked_by) values ($1, 'x', $2)`, [cv, OWNER])).rejects.toThrow(/permission denied/);
  });

  test("names the portfolio's own files by the path a page uses, and shows the pictures", async () => {
    const files = [{ name: 'snake/b.webp', type: 'portfolio/picture', content: 'data:image/webp;base64,AAAA' }, { name: 'shared/win.mp4', type: 'portfolio/clip', content: '' }];
    const id = (await as<{ id: string }>(ADMIN, `insert into public.claude_requests (game, instructions, files) values ('snake', 'Add these', $1) returning id`, [JSON.stringify(files)]))[0]!.id;
    const shown = await call('open_request', { request: id });
    for (const part of ["1. snake/b.webp (a picture in the portfolio's media)", '2. shared/win.mp4 (a clip', 'image="" for a picture', 'nothing has to be uploaded']) expect(shown).toContain(part);
    expect(await answerOf('open_attachment', { request: id, number: 1 })).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/webp' });
    expect(await call('open_attachment', { request: id, number: 2 })).toMatch(/shared\/win\.mp4 is a clip/);

    // It's known to exist, unlike a path Claude came up with.
    expect(await save(id, 'Grow long.', 'Grow long.\n\n<Media image="snake/b.webp" alt="A long snake" />')).not.toMatch(/exists/);
    expect(await save(id, 'Eat the apples.', 'Eat the apples.\n\n<Media image="snake/c.webp" alt="An apple" />')).toMatch(/whether snake\/c\.webp exists/);
  });

  test('includes the files sent along, one at a time, and nobody else reads them', async () => {
    const files = [{ name: 'job.txt', type: 'text/plain', content: 'We make farm games.' }, { name: 'Pasted image', type: 'image/webp', content: 'AAAA' }];
    const send = (what: unknown) => as<{ id: string }>(ADMIN, `insert into public.claude_requests (document_id, instructions, files) values ($1, 'x', $2) returning id`, [cv, JSON.stringify(what)]);
    const id = (await send(files))[0]!.id;
    const shown = await call('open_request', { request: id });
    expect(shown).toContain('1. job.txt (text/plain)\n2. Pasted image (image/webp)');
    expect(shown).not.toContain('We make farm games.');
    expect(await call('open_attachment', { request: id, number: 1 })).toContain('We make farm games.');
    expect(await answerOf('open_attachment', { request: id, number: 2 })).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/webp' });
    await expect(call('open_attachment', { request: id, number: 3 })).rejects.toThrow(/no file 3/);
    await expect(call('open_attachment', { request: id, number: 1 }, OWNER)).rejects.toThrow(/doesn't exist for this account/);
    await expect(as(OWNER, 'select files from public.claude_requests')).rejects.toThrow(/permission denied/);
    await expect(send(Array(6).fill(files[0]))).rejects.toThrow(/check constraint/);
    expect(await call('open_request', { request: await askCv() })).not.toContain('open_attachment');
  });

  test("never puts Claude's name on a commit", async () => {
    await save(await askPost(), 'Eat the apples.', 'Eat every apple.');
    const saved = await change();
    expect(saved).toMatchObject({ updated_by: ADMIN, through_claude: true });
    const changes: Change[] = [{ path: PATH, kind: 'text', content: saved.content, baseSha: draft.sha(PATH), updatedBy: saved.updated_by, updatedAt: saved.updated_at, approvedAt: null, cv: null }];
    const names = new Map([[ADMIN, 'Ada']]);
    expect(authorsOf(changes, names)).toEqual(['Ada']);
    expect(commitMessage(changes, new Map(), new Map([['snake', 'Snake']]), names)).toBe('Add Snake page (Ada)');
  });

  test('can go on in another chat after one that ended early, which sees what was done', async () => {
    const request = await askPost();
    expect(await call('open_request', { request })).not.toContain('started before');
    await save(request, 'Eat the apples.', 'Eat the red apples.');
    await typePost(EDITOR, (await change()).content.replace('Grow long.', 'Grow very long.'));

    const again = await call('open_request', { request });
    expect(again).toMatch(/started before[^]*- edited the page of the game "Snake"/);
    const [, before, now] = /from before those edits, only to compare =====\n([^]+)\n\n===== The text as it is now =====\n([^]+)$/.exec(again)!;
    expect(before).toBe(PAGE);
    expect(now).toBe((await change()).content);

    // Stopped in the panel and let go on again.
    await as(ADMIN, 'update public.claude_requests set stopped_at = now() where id = $1', [request]);
    await expect(call('open_request', { request })).rejects.toThrow(/stopped/);
    await as(ADMIN, 'update public.claude_requests set stopped_at = null where id = $1', [request]);
    await save(request, 'red apples', 'ripe red apples');
    await call('finish_request', { request, outcome: 'done', summary: 'Said more about the apples.' });
    expect(await asked(request)).toMatchObject({ saves: 2, summary: 'Said more about the apples.' });
    // More asked in a finished chat isn't a leftover.
    expect(await call('open_request', { request })).not.toContain('started before');
  });

  test('ends when someone presses Stop', async () => {
    const id = await askCv();
    await save(id, 'Made', 'Built');
    await as(OWNER, 'update public.claude_requests set stopped_at = now() where id = $1', [id]);
    await expect(save(id, 'Built', 'Drew')).rejects.toThrow(/stopped in the panel/);
  });

  test('is seen by everyone who can see the text', async () => {
    const [ofCv, ofPost] = [await askCv(), await askPost()];
    await save(ofCv, 'Made', 'Built');
    await save(ofPost, 'Eat', 'Chew');
    const ids = async (user: string) => (await as<{ request_id: string }>(user, 'select request_id from public.claude_actions')).map((row) => row.request_id).sort();
    expect(await ids(OWNER)).toEqual([ofCv, ofPost].sort());
    expect(await ids(EDITOR)).toEqual([ofPost]);
  });

  test("isn't on the list anymore once it's published, and old requests go away", async () => {
    const id = await askCv();
    await save(id, 'Made', 'Built');
    await as(ADMIN, 'select public.cv_set_ready($1, true)', [cv]);
    await as(OWNER, 'select public.cv_approve($1, $2)', [cv, (await doc()).version]);
    expect((await asked(id)).settled_at).toBeNull();
    await as(OWNER, 'select public.cv_go_live($1)', [cv]);
    await as(OWNER, 'select public.cv_publish($1)', [cv]);
    expect((await asked(id)).settled_at).not.toBeNull();
    // What it did is history. One that did nothing isn't.
    const idle = await askCv();
    await db.query(`update public.claude_requests set heard_at = now() - interval '31 days', files = '[{"name": "a", "type": "text/plain", "content": "x"}]'`);
    await askPost();
    const kept = (await db.query<{ id: string; files: unknown[] }>('select id, files from public.claude_requests where id = any ($1)', [[id, idle]])).rows;
    expect(kept).toEqual([{ id, files: [] }]);
  });
});

describe('its answer', () => {
  const current = async (user: string) => (await as<{ r: { id: string; outcome: string; summary: string; reply: string | null; settled_at: string | null }[] }>(user, 'select public.claude_current() as r'))[0]!.r;
  const finish = (request: string, outcome: string, summary = 'What I say.') => call('finish_request', { request, outcome, summary });

  test('says what was really saved, whatever Claude claims', async () => {
    const id = await askCv();
    const nothing = await finish(id, 'done', 'I rewrote the summary.');
    expect(nothing).toMatch(/Nothing was saved for this request, so nothing changed/);
    expect(nothing).not.toMatch(/review it|#\/claude\//);
    expect(nothing).toContain('#/changes');

    await save(id, 'Made', 'Built');
    const one = await finish(id, 'partly');
    expect(one).toMatch(/- edited the CV "Designer"[^]*waits there for them to review it/);
    expect(one).toContain(`#/claude/${id}`);
  });

  test('is kept whole with how it went, and only one of the four', async () => {
    const id = await askCv();
    const long = 'Word '.repeat(400).trim();
    await finish(id, 'question', long);
    expect(await current(ADMIN)).toMatchObject([{ id, outcome: 'question', summary: long, reply: null }]);
    await expect(finish(id, 'maybe')).rejects.toThrow(/outcome/);
    // The connector from before this one doesn't say how it went.
    await as(ADMIN, 'select public.claude_finish($1, $2)', [id, 'Done it.'], true);
    expect(await current(ADMIN)).toMatchObject([{ outcome: 'done', summary: 'Done it.' }]);
  });

  test('stays after the edits are published, until the person closes it', async () => {
    const id = await askCv();
    await save(id, 'Made', 'Built');
    await finish(id, 'done');
    await as(OWNER, 'select public.cv_approve($1, $2)', [cv, (await doc()).version]);
    expect((await asked(id)).settled_at).toBeNull();
    await as(OWNER, 'select public.cv_go_live($1)', [cv]);
    await as(OWNER, 'select public.cv_publish($1)', [cv]);
    expect(await current(ADMIN)).toMatchObject([{ id, settled_at: expect.any(String) }]);
    // It was for someone else, and nothing of it waits anymore.
    expect(await current(OWNER)).toEqual([]);
    await as(ADMIN, 'select public.claude_dismiss($1)', [id]);
    expect(await current(ADMIN)).toEqual([]);
  });

  test('can be answered by whoever asked, which Claude reads when it opens the request again', async () => {
    const id = await askCv();
    await expect(as(ADMIN, 'select public.claude_reply($1, $2)', [id, 'Hi'])).rejects.toThrow(/Only whoever asked/);
    await finish(id, 'question', 'Which game should go first?');
    await expect(as(OWNER, 'select public.claude_reply($1, $2)', [id, 'Snake'])).rejects.toThrow(/Only whoever asked/);
    await expect(as(ADMIN, 'select public.claude_reply($1, $2)', [id, 'Snake'], true)).rejects.toThrow(/can answer Claude/);
    await expect(as(ADMIN, 'select public.claude_reply($1, $2)', [id, ' '])).rejects.toThrow(/check constraint/);
    await as(ADMIN, 'select public.claude_reply($1, $2)', [id, 'Snake goes first.']);
    expect(await current(ADMIN)).toMatchObject([{ reply: 'Snake goes first.' }]);

    const shown = await call('open_request', { request: id });
    expect(shown).toMatch(/You \(question\):\n> Which game should go first\?\nThe person:\n> Snake goes first\./);
    await finish(id, 'done');
    expect((await current(ADMIN))[0]).toMatchObject({ outcome: 'done', reply: null });
    expect(await call('open_request', { request: id })).not.toContain('The person:');
  });

  test("is only written by Claude's functions and closed for oneself", async () => {
    const id = await askCv();
    await finish(id, 'blocked');
    await expect(as(ADMIN, `insert into public.claude_messages (request_id, body) values ($1, 'x')`, [id])).rejects.toThrow(/permission denied/);
    await expect(as(ADMIN, 'delete from public.claude_messages')).rejects.toThrow(/permission denied/);
    await as(OWNER, 'select public.claude_dismiss($1)', [id]);
    expect(await current(ADMIN)).toHaveLength(1);
    expect(await as(EDITOR, 'select body from public.claude_messages')).toEqual([]);
  });
});

describe('the checks', () => {
  test('stop a private name, a long dash and a broken page, and say why', async () => {
    const [ofCv, ofPost] = [await askCv(), await askPost()];
    await expect(save(ofCv, 'Made a', 'Like moon-farm, made a')).rejects.toThrow(/Nothing was saved:\n- "moon-farm" has to stay private/);
    await expect(save(ofCv, 'Made a', 'Made \u2014 a')).rejects.toThrow(/long dash/);
    await expect(save(ofCv, '[One])', '[One]')).rejects.toThrow(/pair up/);
    await expect(save(ofPost, 'Grow long.', '<Work section="designer">\nGrow long.')).rejects.toThrow(/empty line after[\s\S]*never closes/);
    await expect(save(ofPost, 'title: Snake', 'title: Snake: the game')).rejects.toThrow(/between double quotes/);
    expect([(await doc()).version, await change()]).toEqual([1, undefined]);
    expect((await asked(ofCv)).saves).toBe(0);
  });

  test("don't blame an edit for what was there, and only ask for a look at a company's words", () => {
    const old = 'Moon Farm \u2014 (open';
    expect(checkEdit('cv', old, `${old} now`, LISTS)).toEqual({ stop: [], look: [] });
    const [before, after] = ['#project([Star Studio])\nA game.\n#project([Other])\nA clone.', '#project([Star Studio])\nA clone.\n#project([Other])\nA clone.'];
    expect(checkEdit('cv', before, after, LISTS)).toEqual({ stop: [], look: [expect.stringContaining('The rules for Star Studio leave "clone" out')] });
    expect(checkEdit('cv', before, before.replace('A clone', 'My clone'), LISTS).look).toEqual([]);
    expect(checkEdit('post', PAGE, PAGE.replace('a.webp', 'b.webp'), LISTS)).toEqual({ stop: [], look: [expect.stringContaining('snake/b.webp')] });
  });

  test('know a page and a CV that are fine', () => {
    expect(tagProblems('<Work section="a">\n\n<Media image="x" side="left">\n\nHi\n\n</Media>\n\n</Work>')).toEqual([]);
    expect(fieldProblems('---\ntitle: Snake\ntags: [a, b,\n  c]\nurl: https://x.com/?a=b#c\nsummary: "Say \\"hi\\": now"\n---\n')).toEqual([]);
    expect(openBrackets('#link("https://x.com/(a")[x] // (\n\\[ [ok]')).toBe('');
  });

  test('count letters the way the editors do', () => {
    expect(changeSets('a🎮b', [{ old_text: 'b', new_text: 'c\r\nd' }], '')).toEqual({ body: 'a🎮c\nd', updates: [[3, [1, 'c', 'd']]] });
  });
});
