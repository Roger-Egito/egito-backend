/**
 * What Claude does to whole items for a request, CVs, layouts and games alike, spoken to the way
 * Claude does it, and what people do about it afterward: keeping it, reverting it, and what's in
 * the way when they changed something since.
 */
import type { PGlite } from '@electric-sql/pglite';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { withField, wrongFields } from '../supabase/functions/career/games.ts';
import { careerServer } from '../supabase/functions/career/server.ts';
import { databaseStore } from '../supabase/functions/career/store.ts';
import { freshDb } from './db.ts';
import { adminClient, draftOf, userClient } from './supabase.ts';

const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const LISTS = { never: ['Moon Farm'], companies: [{ name: 'Star Studio', aliases: [], words: ['clone'] }] };
const GAMES = 'src/content/games';
const [ORDER, HERO] = [`${GAMES}/order.json`, `${GAMES}/hero.json`];
const list = (...slugs: string[]) => `${JSON.stringify(slugs, null, 2)}\n`;
const SNAKE = '---\ntitle: Snake\nimg: ./snake.webp\ntags: [unity,\n  solo]\nstartDate: 2020\n---\n\nEat the apples.\n\n<Media image="snake/a.webp" alt="A snake" />\n\n<Media image="shared/b.webp" alt="Both" />\n';
const FILES: [string, string][] = [
  [`${GAMES}/snake.mdx`, SNAKE],
  [`${GAMES}/snake.webp`, 'snake cover'],
  [`${GAMES}/snake.mp4`, 'snake clip'],
  [`${GAMES}/snake/a.webp`, 'snake picture'],
  [`${GAMES}/shared/b.webp`, 'shared picture'],
  [`${GAMES}/pong.mdx`, '---\ntitle: "Pong: Again"\nimg: ./pong.webp\ntags: []\n---\n\nHit the ball.\n'],
  [`${GAMES}/pong.webp`, 'pong cover'],
  [ORDER, list('pong', 'snake', 'chess')],
  [HERO, list('snake')],
  [`${GAMES}/chess.mdx`, '---\ntitle: Chess\n---\n\nMate.\n'],
  ['src/config/tags.json', '{ "unity": {}, "solo": {}, "2d": {} }'],
];
const draft = draftOf(new Map(FILES));
const objects = new Map<string, unknown>();

let db: PGlite;
let ids: { plain: string; spare: string; designer: string; writer: string; sent: string; type: string; folder: string };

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

let meanwhile: (() => Promise<unknown>) | null = null;
async function call(name: string, args: object): Promise<string> {
  const user = userClient((sql, params) => as(ADMIN, sql, params, true), async (name) => {
    const run = name === 'claude_post' ? meanwhile : null;
    if (run) meanwhile = null;
    await run?.();
  });
  const response = await createMcpHandler(() => careerServer(databaseStore(user, adminClient(LISTS, objects), draft))).fetch(
    new Request('https://project.supabase.co/functions/v1/career', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const text = await response.text();
  const { result, error } = JSON.parse(/^data: (.+)$/m.exec(text)?.[1] ?? text);
  if (error || result.isError) throw new Error(error?.message ?? result.content[0].text);
  return result.content[0].text;
}

let request: string;
const cv = async (id: string) => (await db.query<{ name: string; content: string; status: string; layout_id: string; category_id: string | null; folder_id: string | null; tags: string[]; for_job: boolean; copied_from: string | null }>('select * from public.cv_documents where id = $1', [id])).rows[0]!;
const rows = async () => Object.fromEntries((await db.query<{ path: string; kind: string; content: string | null }>('select path, kind, content from public.portfolio_changes order by path')).rows.map(({ path, kind, content }) => [path.replace(`${GAMES}/`, ''), content ?? kind]));
interface Action {
  id: number;
  action: string;
  kind: string;
  item: string;
  name: string;
  affects: string[];
  settled_at: Date | null;
  reverted_at: Date | null;
}
const did = async () => (await db.query<Action>('select * from public.claude_actions order by id')).rows;
const last = async () => (await did()).at(-1)!;
const madeId = (answer: string) => /with the id ([0-9a-f-]{36})/.exec(answer)![1]!;
const revert = async (actions: number[], force = false, user = ADMIN) => (await as<{ r: { conflicts: { what: string; name: string; now?: Record<string, unknown> }[]; uploads: string[] } }>(user, 'select public.claude_revert($1, $2) as r', [actions, force]))[0]!.r;
interface Card {
  name: string;
  ready_at: string | null;
  approved_at: string | null;
  through_claude: boolean;
  is_code_changed: boolean;
}
const refused = async (run: () => Promise<unknown>, message: RegExp) => {
  await db.exec('savepoint attempt');
  await expect(run()).rejects.toThrow(message);
  await db.exec('rollback to savepoint attempt');
  await db.exec('reset role');
};
const board = async () => (await as<{ r: Card[] }>(ADMIN, 'select public.cv_waiting() as r'))[0]!.r;
const approve = (id: string, seen: number, claude: number[] | null = null) => as(ADMIN, 'select public.cv_approve($1, $2, $3)', [id, seen, claude]);
/** Every step of a card, one after the other. */
const publish = async (id: string, seen: number) => {
  await approve(id, seen);
  for (const step of ['go_live', 'publish']) await as(ADMIN, `select public.cv_${step}($1)`, [id]);
};
const settled = async () => (await db.query<{ settled_at: Date | null }>('select settled_at from public.claude_requests where id = $1', [request])).rows[0]!.settled_at;

beforeAll(async () => {
  db = await freshDb();
  await db.query(`insert into auth.users (id, email) values ($1, 'a@x.com'), ($2, 'e@x.com')`, [ADMIN, EDITOR]);
  await db.query(`insert into public.portfolio_members (user_id, role, email, display_name) values ($1, 'admin', 'a@x.com', 'Ada'), ($2, 'editor', 'e@x.com', 'Edu')`, [ADMIN, EDITOR]);
  await db.exec('begin');
  const add = async (kind: string, name: string, content: string, layout: string | null = null) => (await as<{ id: string }>(ADMIN, 'insert into public.cv_documents (kind, name, content, layout_id) values ($1, $2, $3, $4) returning id', [kind, name, content, layout]))[0]!.id;
  const [plain, spare] = [await add('layout', 'Plain', '#let project(it) = it\n'), await add('layout', 'Spare', '#let project(it) = it\n')];
  const text = '#import "layout.typ": *\n= Work\n#project([One])\n';
  ids = {
    plain, spare,
    designer: await add('cv', 'Designer', text, plain),
    writer: await add('cv', 'Writer', text, plain),
    sent: await add('cv', 'Sent one', text, plain),
    type: (await db.query<{ id: string }>(`select id from public.cv_categories where name = 'Designer'`)).rows[0]!.id,
    folder: (await db.query<{ id: string }>(`select id from public.cv_folders where name = 'Main'`)).rows[0]!.id,
  };
  await as(ADMIN, `select public.cv_freeze($1, 1, 'Someone')`, [ids.sent]);
  await as(ADMIN, `insert into public.cv_files (document_id, path, object, size, added_in) select $1, 'photo.png', $2, 3, 1`, [ids.designer, `${ids.designer}/files/${ADMIN}`]).catch(async () => {
    await db.query(`insert into public.cv_files (document_id, path, object, size, added_in) values ($1, 'photo.png', $2, 3, 1)`, [ids.designer, `${ids.designer}/files/${ADMIN}`]);
  });
  await db.exec('commit');
}, 60_000);
beforeEach(async () => {
  objects.clear();
  objects.set(`cv-files/${ids.designer}/files/${ADMIN}`, 'png');
  await db.exec('begin');
  request = (await as<{ id: string }>(ADMIN, `insert into public.claude_requests (document_id, instructions) values ($1, 'Do all of it') returning id`, [ids.designer]))[0]!.id;
});
afterEach(() => db.exec('rollback'));

describe('CVs', () => {
  test('are listed and read, the sent ones too', async () => {
    const all = await call('list_items', { request, kind: 'cv' });
    expect(all).toContain(`- Designer (id ${ids.designer}), type none, folder none, layout Plain`);
    expect(all).toMatch(/Sent one[^\n]*sent, so locked/);
    expect(all).toMatch(/Types: Designer, Developer, General, Writer\. Folders: Jobs, Main\./);
    expect(await call('read_item', { request, kind: 'cv', id: ids.sent })).toMatch(/it's locked and never changes[^]*#project\(\[One\]\)/);
  });

  test('can be cover letters, with a page or as only text', async () => {
    const look = madeId(await call('create_item', { request, kind: 'layout', name: 'For letters', content: '#let letter(body) = body\n' }));
    const answer = await call('create_item', { request, kind: 'cv', name: 'Letter', content: 'Hi *team*\n', details: { layout: look } });
    expect(answer).toContain('Made the cover letter "Letter"');
    // A bracket that never closes breaks Typst code, and is only a sad face in a text.
    const text = await call('create_item', { request, kind: 'cv', name: 'Letter for the form', content: 'Hi team :(\n', details: { text_only: true } });
    expect(await cv(madeId(text))).toMatchObject({ purpose: 'letter', is_text: true, layout_id: null });
    const all = await call('list_items', { request, kind: 'cv' });
    expect(all).toMatch(/- Letter \(id [^)]*\), a cover letter,/);
    expect(all).toMatch(/- Letter for the form \(id [^)]*\), a cover letter as only text,/);
    expect(await call('read_item', { request, kind: 'cv', id: madeId(text) })).toMatch(/This is the cover letter[^]*goes out exactly as it's written/);
    await expect(call('create_item', { request, kind: 'cv', name: 'Wrong', content: 'x', details: { text_only: 'yes' } })).rejects.toThrow(/text_only is true or false/);
    await expect(call('edit_details', { request, kind: 'cv', id: madeId(answer), details: { text_only: true } })).rejects.toThrow(/being made/);
    await expect(call('edit_details', { request, kind: 'cv', id: madeId(answer), details: { layout: ids.plain } })).rejects.toThrow(/for CVs, and this is a cover letter/);
  });

  test('are made, copied with their files, and changed by id, in one request', async () => {
    const made = madeId(await call('create_item', { request, kind: 'cv', name: 'New', content: '= Hi\n', details: { type: 'designer', folder: 'Main', tags: ['a', 'b'], layout: ids.plain } }));
    expect(await cv(made)).toMatchObject({ name: 'New', content: '= Hi\n', category_id: ids.type, folder_id: ids.folder, tags: ['a', 'b'], layout_id: ids.plain });

    const copy = madeId(await call('duplicate_item', { request, kind: 'cv', id: ids.designer, name: 'Designer PT', left_to_do: 'Translate all of it' }));
    expect(await cv(copy)).toMatchObject({ name: 'Designer PT', layout_id: ids.plain, copied_from: ids.designer });
    const [file] = (await db.query<{ path: string; object: string }>('select path, object from public.cv_files where document_id = $1', [copy])).rows;
    expect(file!.path).toBe('photo.png');
    expect(objects.get(`cv-files/${file!.object}`)).toBe('png');

    await call('save_edit', { request, kind: 'cv', id: copy, edits: [{ old_text: '= Work', new_text: '= Trabalho' }] });
    expect((await cv(copy)).content).toContain('= Trabalho');
    expect((await cv(ids.designer)).content).toContain('= Work');
    expect((await did()).map(({ action, name }) => [action, name])).toEqual([['create', 'New'], ['create', 'Designer PT'], ['edit', 'Designer PT']]);
    expect(await call('open_request', { request })).toMatch(/- made the CV "New"[^]*- edited the CV "Designer PT"[^]*What was left to do then:\n> Translate all of it/);
  });

  test('that were sent are copied and nothing else', async () => {
    for (const [name, args] of [['rename_item', { name: 'X' }], ['edit_details', { details: { tags: ['x'] } }], ['delete_item', {}], ['save_edit', { edits: [{ old_text: 'Work', new_text: 'x' }] }]] as const)
      await expect(call(name, { request, kind: 'cv', id: ids.sent, ...args })).rejects.toThrow(/was sent/);
    const copy = madeId(await call('duplicate_item', { request, kind: 'cv', id: ids.sent, name: 'Again' }));
    expect((await cv(copy)).content).toContain('#project');
    expect(await did()).toHaveLength(1);
  });

  test('have only the details a CV has, by names that exist', async () => {
    const details = (details: object) => call('edit_details', { request, kind: 'cv', id: ids.designer, details });
    await expect(details({ title: 'X' })).rejects.toThrow(/"title" isn't a detail of a CV/);
    await expect(details({ type: 'Chef' })).rejects.toThrow(/no CV type called "Chef"\. There are: Designer/);
    await expect(details({ tags: 'one' })).rejects.toThrow(/tags is a list/);
    await expect(details({ layout: ids.writer })).rejects.toThrow(/no layout with the id/);
    expect(await did()).toEqual([]);
    await details({ type: 'Designer', tags: ['x'], layout: ids.spare });
    expect(await cv(ids.designer)).toMatchObject({ category_id: ids.type, tags: ['x'], layout_id: ids.spare });
    expect((await did()).map(({ action }) => action)).toEqual(['details', 'layout']);
    await expect(details({ type: 'Designer' })).rejects.toThrow(/like that already/);
    // What was like that already isn't a change.
    await details({ type: 'Designer', tags: ['y'] });
    expect((await db.query<{ after: object }>('select after from public.claude_actions order by id desc limit 1')).rows[0]!.after).toEqual({ tags: ['y'] });
    await details({ type: null });
    expect((await cv(ids.designer)).category_id).toBeNull();
  });

  test('keep private names out of their names and texts', async () => {
    await expect(call('rename_item', { request, kind: 'cv', id: ids.designer, name: 'For Moon Farm' })).rejects.toThrow(/stay private/);
    await expect(call('create_item', { request, kind: 'cv', name: 'New', content: 'At Moon Farm.' })).rejects.toThrow(/stay private/);
    expect(await did()).toEqual([]);
  });

  test('go to the trash, and come back with everything', async () => {
    await call('delete_item', { request, kind: 'cv', id: ids.writer });
    expect((await cv(ids.writer)).status).toBe('trashed');
    await expect(call('save_edit', { request, kind: 'cv', id: ids.writer, edits: [{ old_text: 'Work', new_text: 'x' }] })).rejects.toThrow(/is deleted, and only a person/);
    expect(await revert([(await last()).id])).toEqual({ conflicts: [], uploads: [] });
    expect((await cv(ids.writer)).status).toBe('active');
    expect(await settled()).not.toBeNull();
  });
});

describe('layouts', () => {
  test('say who uses them before they change, and only change for whoever knows', async () => {
    expect(await call('read_item', { request, kind: 'layout', id: ids.plain })).toMatch(/2 CVs use it, and a change to it changes all of them: Designer, Writer/);
    const edit = { request, kind: 'layout', id: ids.plain, edits: [{ old_text: '= it', new_text: '= [#it]' }] };
    await expect(call('save_edit', edit)).rejects.toThrow(/2 CVs use the layout "Plain"[^]*Designer, Writer[^]*cvs_affected: 2/);
    await expect(call('save_edit', { ...edit, cvs_affected: 3 })).rejects.toThrow(/cvs_affected: 2/);
    await expect(call('rename_item', { request, kind: 'layout', id: ids.plain, name: 'Simple' })).rejects.toThrow(/cvs_affected: 2/);
    expect(await did()).toEqual([]);
    await call('save_edit', { ...edit, cvs_affected: 2 });
    expect(await last()).toMatchObject({ action: 'edit', kind: 'layout', affects: ['Designer', 'Writer'] });
  });

  test('keep their CVs working when renamed, with no import to change', async () => {
    const before = (await cv(ids.designer)).content;
    await call('rename_item', { request, kind: 'layout', id: ids.plain, name: 'Simple', cvs_affected: 2 });
    expect(await cv(ids.designer)).toMatchObject({ content: before, layout_id: ids.plain });
    expect(before).toContain('#import "layout.typ"');
    expect(await call('read_item', { request, kind: 'cv', id: ids.designer })).toMatch(/Layout: Simple[^]*Its layout, only to read =====\n#let project/);
  });

  test('in use are not deleted, by Claude or by a person', async () => {
    await expect(call('delete_item', { request, kind: 'layout', id: ids.plain })).rejects.toThrow(/Nothing was deleted[^]*in use by: Designer, Writer/);
    await expect(as(ADMIN, `update public.cv_documents set status = 'trashed' where id = $1`, [ids.plain])).rejects.toThrow(/is in use[^]*Designer, Writer/);
    await call('delete_item', { request, kind: 'layout', id: ids.spare });
    expect((await cv(ids.spare)).status).toBe('trashed');
    for (const id of [ids.designer, ids.writer]) await as(ADMIN, `update public.cv_documents set status = 'trashed' where id = $1`, [id]);
    await as(ADMIN, `update public.cv_documents set status = 'trashed' where id = $1`, [ids.plain]);
  });
});

describe('games', () => {
  test('are listed in their order and read from the draft', async () => {
    const all = await call('list_items', { request, kind: 'post' });
    expect(all).toMatch(/- Pong: Again \(id pong\)\n- Snake \(id snake\)\n- Chess \(id chess\)/);
    expect(all).toContain('unity, solo, 2d');
    expect(await call('read_item', { request, kind: 'post', id: 'pong' })).toMatch(/"Pong: Again"[^]*Hit the ball\./);
  });

  test('are made with a cover from the media, first in the order', async () => {
    const game = { request, kind: 'post', name: 'Déjà Vu 2', content: 'Again.', details: { tags: ['2d'], startDate: 2026 } };
    await expect(call('create_item', game)).rejects.toThrow(/needs a cover/);
    await expect(call('create_item', { ...game, cover: 'snake/none.webp' })).rejects.toThrow(/needs a cover/);
    await expect(call('create_item', { ...game, cover: 'snake/a.webp', details: { tags: ['3d'] } })).rejects.toThrow(/no tag called "3d"/);
    await expect(call('create_item', { ...game, cover: 'snake/a.webp', address: 'snake' })).rejects.toThrow(/taken already/);
    expect(objects.size).toBe(1);
    await call('create_item', { ...game, cover: 'snake/a.webp' });
    expect(await rows()).toEqual({
      'deja-vu-2.mdx': '---\ntitle: "Déjà Vu 2"\nimg: ./deja-vu-2.webp\ntags: ["2d"]\nstartDate: 2026\n---\n\nAgain.\n',
      'deja-vu-2.webp': 'file',
      'order.json': list('deja-vu-2', 'pong', 'snake', 'chess'),
    });
    expect(new TextDecoder().decode(objects.get(`portfolio-media/${GAMES}/deja-vu-2.webp`) as Uint8Array)).toBe('snake picture');
  });

  test('are copied with their own pictures, and the copy is what changes', async () => {
    await call('duplicate_item', { request, kind: 'post', id: 'snake', name: 'Cobra' });
    const now = await rows();
    expect(Object.keys(now)).toEqual(['cobra.mdx', 'cobra.mp4', 'cobra.webp', 'cobra/a.webp', 'order.json']);
    expect(now['cobra.mdx']).toBe(SNAKE.replace('title: Snake', 'title: "Cobra"').replace('./snake.webp', './cobra.webp').replace('"snake/a.webp"', '"cobra/a.webp"').replace('img: ./cobra', 'img: "./cobra').replace('cobra.webp\n', 'cobra.webp"\n'));
    await call('save_edit', { request, kind: 'post', id: 'cobra', edits: [{ old_text: 'Eat the apples.', new_text: 'Coma as maçãs.' }] });
    expect((await rows())['cobra.mdx']).toContain('Coma as maçãs.');
    expect((await rows())['snake.mdx']).toBeUndefined();

    // Taking the new game back takes along what Claude wrote in it after, and says which uploads to remove.
    const { conflicts, uploads } = await revert([(await did())[0]!.id]);
    expect([conflicts, uploads.length]).toEqual([[], 3]);
    expect(await rows()).toEqual({});
    expect((await did()).every((action) => action.reverted_at)).toBe(true);
  });

  test('get another cover by its path, in the details or the text, and only one that is there', async () => {
    const img = async () => /^img: (.*)$/m.exec((await rows())['cobra.mdx']!)![1];
    const cobra = { request, kind: 'post', id: 'cobra' };
    await call('duplicate_item', { ...cobra, id: 'snake', name: 'Cobra' });
    await call('edit_details', { ...cobra, details: { img: 'snake/a.webp' } });
    expect(await img()).toBe('"./snake/a.webp"');
    // However the path is written, and one that was only uploaded counts too.
    for (const path of ['./cobra/a.webp', 'src/content/games/cobra/a.webp']) {
      await call('edit_details', { ...cobra, details: { img: path } });
      expect(await img()).toBe('"./cobra/a.webp"');
    }
    await call('save_edit', { ...cobra, edits: [{ old_text: 'img: "./cobra/a.webp"', new_text: 'img: ./shared/b.webp' }] });
    expect(await img()).toBe('./shared/b.webp');

    const before = await did();
    for (const path of ['snake/none.webp', 'snake.mp4', '../../assets/banner.webp', 'https://x.com/a.webp']) await expect(call('edit_details', { ...cobra, details: { img: path } })).rejects.toThrow(/has to be a \.webp picture/);
    await expect(call('edit_details', { ...cobra, details: { img: null } })).rejects.toThrow(/always has a cover/);
    for (const new_text of ['img: ./nope.webp', 'alt: "x"']) await expect(call('save_edit', { ...cobra, edits: [{ old_text: 'img: ./shared/b.webp', new_text }] })).rejects.toThrow(/has to be a \.webp picture/);
    await expect(call('create_item', { request, kind: 'post', name: 'New', content: 'x', cover: 'snake/a.webp', details: { img: 'snake/a.webp' } })).rejects.toThrow(/goes in cover/);
    expect(await did()).toEqual(before);

    // A copy takes the cover the page says, not the picture with the game's name.
    await call('edit_details', { ...cobra, details: { img: 'snake/a.webp' } });
    await call('duplicate_item', { ...cobra, name: 'Viper' });
    expect(new TextDecoder().decode(objects.get(`portfolio-media/${GAMES}/viper.webp`) as Uint8Array)).toBe('snake picture');
    await expect(call('duplicate_item', { ...cobra, id: 'chess', name: 'Checkers' })).rejects.toThrow(/cover of "chess" isn't a picture/);
  });

  test('stay while another game uses their pictures', async () => {
    await call('edit_details', { request, kind: 'post', id: 'pong', details: { img: 'snake/a.webp' } });
    await expect(call('delete_item', { request, kind: 'post', id: 'snake' })).rejects.toThrow(/Other games use its pictures or clips: pong/);
    expect(Object.keys(await rows())).toEqual(['pong.mdx']);
    await call('edit_details', { request, kind: 'post', id: 'pong', details: { img: 'pong.webp' } });
    await call('delete_item', { request, kind: 'post', id: 'snake' });
  });

  test('are renamed by their title and detailed by their fields, and nothing else on the page moves', async () => {
    await call('rename_item', { request, kind: 'post', id: 'snake', name: 'Snake: 2' });
    await call('edit_details', { request, kind: 'post', id: 'snake', details: { tags: ['solo'], startDate: null, urlSteam: 'https://x.com' } });
    expect((await rows())['snake.mdx']).toBe(SNAKE.replace('title: Snake', 'title: "Snake: 2"').replace('[unity,\n  solo]\nstartDate: 2020\n', '[solo]\nurlSteam: "https://x.com"\n'));
    await expect(call('edit_details', { request, kind: 'post', id: 'snake', details: { type: 'x' } })).rejects.toThrow(/"type" isn't a detail of a game/);
    expect((await did()).map(({ action, name }) => [action, name])).toEqual([['rename', 'Snake'], ['details', 'Snake: 2']]);
  });

  test('are marked as deleted, and come back in their place whatever happened to the order since', async () => {
    await call('delete_item', { request, kind: 'post', id: 'snake' });
    expect(await rows()).toEqual({ 'snake.mdx': 'delete', 'snake.webp': 'delete', 'snake.mp4': 'delete', 'snake/a.webp': 'delete', 'order.json': list('pong', 'chess'), 'hero.json': list() });
    await expect(call('read_item', { request, kind: 'post', id: 'snake' })).resolves.toMatch(/It's deleted/);
    await as(ADMIN, `update public.portfolio_changes set content = $1 where path = $2`, [list('chess', 'pong'), ORDER]);
    expect((await revert([(await last()).id])).conflicts).toEqual([]);
    // Behind pong, where it was. The hero's list is as committed again, so it has no change left.
    expect(await rows()).toEqual({ 'order.json': list('chess', 'pong', 'snake') });
  });

  test('that were never committed come back from the history alone', async () => {
    await call('duplicate_item', { request, kind: 'post', id: 'pong', name: 'Tennis' });
    const before = await rows();
    await call('delete_item', { request, kind: 'post', id: 'tennis' });
    // The order's list isn't the draft's word for word, but says the same.
    expect(Object.keys(await rows())).toEqual(['order.json']);
    expect(objects.has(`portfolio-media/${GAMES}/tennis.webp`)).toBe(true);
    const { id } = await last();
    await revert([id]);
    expect(await rows()).toEqual(before);

    // Kept instead, its uploads have nothing that uses them.
    await call('delete_item', { request, kind: 'post', id: 'tennis' });
    expect(await as(ADMIN, 'select public.claude_close($1) as gone', [[(await last()).id]])).toEqual([{ gone: [`${GAMES}/tennis.webp`] }]);
  });

  test('go through whole when someone saves in between', async () => {
    meanwhile = () => as(EDITOR, `insert into public.portfolio_changes (path, kind, content, base_sha) values ($1, 'text', $2, $3)`, [ORDER, list('chess', 'snake', 'pong'), draft.sha(ORDER)]);
    await call('delete_item', { request, kind: 'post', id: 'snake' });
    expect((await rows())['order.json']).toBe(list('chess', 'pong'));
    expect(await did()).toHaveLength(1);
  });
});

describe('the history', () => {
  test('is a condition: what cannot be written down does not happen', async () => {
    await db.exec(`create function pg_temp.refuse() returns trigger language plpgsql as $$ begin raise exception 'no room'; end $$; create trigger refuse before insert on public.claude_actions for each row execute function pg_temp.refuse()`);
    const before = [await cv(ids.designer), (await db.query('select id from public.cv_documents')).rows.length, await rows()];
    for (const [name, args] of [
      ['save_edit', { edits: [{ old_text: 'Work', new_text: 'Jobs' }] }],
      ['rename_item', { kind: 'cv', id: ids.designer, name: 'X' }],
      ['edit_details', { kind: 'cv', id: ids.designer, details: { tags: ['x'] } }],
      ['delete_item', { kind: 'cv', id: ids.designer }],
      ['create_item', { kind: 'cv', name: 'New', content: 'x' }],
      ['duplicate_item', { kind: 'post', id: 'snake', name: 'Cobra' }],
      ['delete_item', { kind: 'post', id: 'snake' }],
    ] as const) await expect(call(name, { request, ...args })).rejects.toThrow(/no room/);
    expect([await cv(ids.designer), (await db.query('select id from public.cv_documents')).rows.length, await rows()]).toEqual(before);
    // The copies made for them are gone too.
    expect(objects.size).toBe(1);
  });

  test('is only read by people and never written by anyone, Claude least of all', async () => {
    await call('rename_item', { request, kind: 'cv', id: ids.designer, name: 'X' });
    const { id } = await last();
    for (const claude of [false, true]) {
      await expect(as(ADMIN, 'delete from public.claude_actions', [], claude)).rejects.toThrow(/permission denied/);
      await expect(as(ADMIN, `update public.claude_actions set name = 'x'`, [], claude)).rejects.toThrow(/permission denied/);
      await expect(as(ADMIN, 'delete from public.claude_requests', [], claude)).rejects.toThrow(/permission denied/);
    }
    await expect(as(ADMIN, 'select public.claude_revert($1)', [[id]], true)).rejects.toThrow(/Only people can decide/);
    await expect(as(ADMIN, 'select public.claude_close($1)', [[id]], true)).rejects.toThrow(/Only people can decide/);
    await expect(as(EDITOR, 'select public.claude_revert($1)', [[id]])).rejects.toThrow(/only Admins about CVs/);
    expect(await as(EDITOR, 'select id from public.claude_actions')).toEqual([]);
    const gate = async (path: string) => {
      await db.query(`select set_config('request.path', $1, false)`, [path]);
      return as(ADMIN, 'select public.check_connected_app()', [], true);
    };
    for (const name of ['revert', 'close', 'current', 'history', 'checked', 'to_check', 'dismiss', 'reply']) await expect(gate(`/rpc/claude_${name}`)).rejects.toThrow(/Connected apps/);
    for (const name of ['claude_actions', 'cv_documents', 'portfolio_changes']) await expect(gate(`/${name}`)).rejects.toThrow(/Connected apps/);
    await gate('/rpc/claude_change');
  });

  test('takes back one action or all of them, the newest first', async () => {
    await call('rename_item', { request, kind: 'cv', id: ids.designer, name: 'Second' });
    await call('rename_item', { request, kind: 'cv', id: ids.designer, name: 'Third' });
    await call('edit_details', { request, kind: 'cv', id: ids.designer, details: { type: 'Designer', folder: 'Main', tags: ['x'], template: true, layout: ids.spare } });
    const all = (await did()).map(({ id }) => id);
    // The first alone is in the way of the second.
    expect((await revert([all[0]!])).conflicts).toEqual([{ action: all[0], name: 'Third', what: 'rename', now: { name: 'Third' } }]);
    expect(await revert(all)).toEqual({ conflicts: [], uploads: [] });
    expect(await cv(ids.designer)).toMatchObject({ name: 'Designer', category_id: null, folder_id: null, tags: [], is_template: false, layout_id: ids.plain });
    expect((await did()).every(({ reverted_at, settled_at }) => reverted_at && settled_at)).toBe(true);
    // Again changes nothing.
    await as(ADMIN, `update public.cv_documents set name = 'Mine' where id = $1`, [ids.designer]);
    await revert(all);
    expect((await cv(ids.designer)).name).toBe('Mine');
  });

  test('shows what is in the way instead of going over it, and all or nothing', async () => {
    await call('edit_details', { request, kind: 'cv', id: ids.designer, details: { type: 'Designer' } });
    await call('rename_item', { request, kind: 'cv', id: ids.designer, name: 'By Claude' });
    const all = (await did()).map(({ id }) => id);
    await as(ADMIN, `update public.cv_documents set name = 'Mine' where id = $1`, [ids.designer]);
    expect((await revert(all)).conflicts).toMatchObject([{ what: 'rename', now: { name: 'Mine' } }]);
    expect(await cv(ids.designer)).toMatchObject({ name: 'Mine', category_id: ids.type });
    await revert(all, true);
    expect(await cv(ids.designer)).toMatchObject({ name: 'Designer', category_id: null });
  });

  test('knows a new item someone wrote in from one only Claude did', async () => {
    const made = madeId(await call('create_item', { request, kind: 'cv', name: 'New', content: 'One.' }));
    await call('save_edit', { request, kind: 'cv', id: made, edits: [{ old_text: 'One.', new_text: 'Two.' }] });
    const [create] = await did();
    const { version } = (await db.query<{ version: number }>('select version from public.cv_documents where id = $1', [made])).rows[0]!;
    await as(ADMIN, 'select public.cv_push($1, $2, $3, $4, $5)', [made, version, '[[4,[0," Mine."]]]', 'Two. Mine.', 'x']);
    expect((await revert([create!.id])).conflicts).toMatchObject([{ what: 'content', name: 'New' }]);
    await revert([create!.id], true);
    expect((await cv(made)).status).toBe('trashed');
  });

  test('puts what it did besides texts on the board, in review, through the same steps', async () => {
    await call('rename_item', { request, kind: 'cv', id: ids.writer, name: 'Author' });
    const [rename] = await did();
    expect(await board()).toMatchObject([{ name: 'Author', ready_at: expect.any(String), approved_at: null, through_claude: true, is_code_changed: false }]);
    await refused(() => approve(ids.writer, 1, []), /Someone changed Author while you were reading it/);
    await approve(ids.writer, 1, [rename!.id]);
    // One more thing nobody saw takes the approval off.
    await call('edit_details', { request, kind: 'cv', id: ids.writer, details: { tags: ['x'] } });
    expect(await board()).toMatchObject([{ ready_at: expect.any(String), approved_at: null }]);
    await publish(ids.writer, 1);
    expect(await board()).toEqual([]);
    expect(await settled()).not.toBeNull();
  });

  test('takes the card off once all of it is reverted, but not while a text waits too', async () => {
    await call('rename_item', { request, kind: 'cv', id: ids.writer, name: 'Author' });
    await revert([(await last()).id]);
    expect(await board()).toEqual([]);
    await call('rename_item', { request, kind: 'cv', id: ids.designer, name: 'Artist' });
    const rename = (await last()).id;
    await call('save_edit', { request, kind: 'cv', id: ids.designer, edits: [{ old_text: 'Work', new_text: 'Jobs' }] });
    await revert([rename]);
    expect(await board()).toMatchObject([{ name: 'Designer', is_code_changed: true, ready_at: null }]);
  });

  test('keeps something new and something deleted on the board until it is published', async () => {
    const made = madeId(await call('create_item', { request, kind: 'cv', name: 'New', content: 'One.' }));
    await call('delete_item', { request, kind: 'cv', id: ids.writer });
    expect((await board()).map(({ name }) => name)).toEqual(['New', 'Writer']);
    await publish(made, 1);
    await publish(ids.writer, 1);
    expect(await board()).toEqual([]);
    expect([(await cv(made)).status, (await cv(ids.writer)).status]).toEqual(['active', 'trashed']);
  });

  test('settles as each thing is decided, and the request with the last one', async () => {
    await call('save_edit', { request, edits: [{ old_text: 'Work', new_text: 'Jobs' }] });
    await call('rename_item', { request, kind: 'cv', id: ids.writer, name: 'Author' });
    await publish(ids.designer, 2);
    expect((await did()).map(({ settled_at }) => settled_at !== null)).toEqual([true, false]);
    expect(await settled()).toBeNull();
    await publish(ids.writer, 1);
    expect(await settled()).not.toBeNull();
    // It stays in the history, and can still be reverted.
    const [{ h }] = (await as<{ h: { done: { action: string }[] }[] }>(ADMIN, 'select public.claude_history() as h')) as [{ h: { done: { action: string }[] }[] }];
    expect(h[0]!.done.map(({ action }) => action)).toEqual(['edit', 'rename']);
    await revert([(await last()).id]);
    expect((await cv(ids.writer)).name).toBe('Writer');
  });

  test('loses the words of a CV that a person deletes for good, and nothing else', async () => {
    await call('save_edit', { request, edits: [{ old_text: 'Work', new_text: 'Jobs' }] });
    await as(ADMIN, `update public.cv_documents set status = 'trashed' where id = $1`, [ids.designer]);
    await as(ADMIN, 'delete from public.cv_documents where id = $1', [ids.designer]);
    expect(await last()).toMatchObject({ action: 'edit', name: 'Designer', before: null, after: null });
    await expect(revert([(await last()).id])).rejects.toThrow(/deleted for good/);
    expect(await call('finish_request', { request, outcome: 'done', summary: 'Done.' })).toContain('- edited the CV "Designer"');
  });
});

describe('the checks after a save', () => {
  const edit = (new_text: string) => call('save_edit', { request, edits: [{ old_text: 'One', new_text }] });
  const draw = (id: string, pages: number | null, problems: string[] = []) =>
    as(ADMIN, `select public.claude_checked($1, d.version, l.version, $2, $3) from public.cv_documents d left join public.cv_documents l on l.id = d.layout_id where d.id = $1`, [id, pages, JSON.stringify(problems)]);

  test('say that nothing was drawn when no panel is open, and the words of the whole text', async () => {
    const answer = await edit('One at Star Studio, a clone');
    expect(answer).toMatch(/Words to avoid that are in the whole text: "clone"/);
    expect(answer).toMatch(/Not checked: the page count[^]*nobody has it open[^]*Don't say it fits/);
  });

  test('wait for an open panel, which draws every CV a layout reaches', async () => {
    await as(ADMIN, 'select public.portfolio_seen()');
    const toDraw = async () => (await as<{ r: string[] }>(ADMIN, 'select public.claude_to_check() as r'))[0]!.r.sort();
    expect(await toDraw()).toEqual([]);
    const saving = edit('One and more');
    await new Promise((done) => setTimeout(done, 300));
    expect(await toDraw()).toEqual([ids.designer]);
    await draw(ids.designer, 2);
    expect(await saving).toMatch(/"Designer" compiles and has 2 pages/);
    expect(await toDraw()).toEqual([]);

    const layout = call('save_edit', { request, kind: 'layout', id: ids.plain, edits: [{ old_text: '= it', new_text: '= nope' }], cvs_affected: 2 });
    await new Promise((done) => setTimeout(done, 300));
    expect(await toDraw()).toEqual([ids.designer, ids.writer].sort());
    await draw(ids.designer, null, ['layout.typ, line 1: unknown variable: nope']);
    await draw(ids.writer, 1);
    expect(await layout).toMatch(/"Designer" doesn't compile now[^]*unknown variable: nope[^]*"Writer" compiles and has 1 page\./);
  });

  test('come from people only', async () => {
    await expect(as(ADMIN, `select public.claude_checked($1, 1, 1, 1, '[]')`, [ids.designer], true)).rejects.toThrow(/Only the panel/);
    await expect(as(EDITOR, `select public.claude_checked($1, 1, 1, 1, '[]')`, [ids.designer])).rejects.toThrow(/Only the panel/);
  });
});

test("a page's fields change one at a time, with the rest as it was", () => {
  const page = '---\ntitle: A\n# a note\nlong: "one\n  two"\ntags: [a,\n  b\n]\nend: x\n---\nlong: body\n';
  expect(withField(page, 'long', 'y')).toBe(page.replace('"one\n  two"', '"y"'));
  expect(withField(page, 'tags', ['a', 'yes', 'x: y'])).toBe(page.replace('[a,\n  b\n]', '[a, "yes", "x: y"]'));
  expect(withField(page, 'end', null)).toBe(page.replace('end: x\n', ''));
  expect(withField(page, 'more', 3)).toBe(page.replace('end: x\n', 'end: x\nmore: 3\n'));
  expect(wrongFields({ title: 'x', highlight: 'red', teamFromCredits: 'x', roles: 3 }, [])).toHaveLength(4);
});

test('what Claude did before there was a history is in it, and can be reverted or told as over', async () => {
  const old = await freshDb({
    of: '20261226100000_claude_answers.sql',
    run: async (then) => {
      await then.query(`insert into auth.users (id, email) values ($1, 'a@x.com')`, [ADMIN]);
      await then.query(`insert into public.portfolio_members (user_id, role, email, display_name) values ($1, 'admin', 'a@x.com', 'Ada')`, [ADMIN]);
      const { rows } = await then.query<{ id: string }>(`insert into public.cv_documents (kind, name, content, created_by) values ('cv', 'Designer', 'Two', $1) returning id`, [ADMIN]);
      const add = async (columns: string, values: string, params: unknown[]) => (await then.query<{ id: string }>(`insert into public.claude_requests (${columns}, asked_by, instructions, started_at, heard_at) values (${values}, '${ADMIN}', 'x', now(), now()) returning id`, params)).rows[0]!.id;
      const done = await add('document_id, saves, finished_at, summary, settled_at', '$1, 2, now(), $2, now()', [rows[0]!.id, 'Done.']);
      const open = await add('game, saves, original, original_sha', "'snake', 1, 'Eat', $1", ['a'.repeat(40)]);
      await add('game, saves', "'pong', 0", []);
      for (const [id, before, after] of [[done, 'Zero', 'One'], [done, 'One', 'Two'], [open, 'Eat', 'Chew']]) await then.query('insert into public.claude_edits (request_id, before, after) values ($1, $2, $3)', [id, before, after]);
    },
  });
  const { rows } = await old.query(`select a.action, a.kind, a.name, a.before ->> 'content' as before, a.after ->> 'content' as after, a.settled_at is not null as over from public.claude_actions a order by a.id`);
  expect(rows).toEqual([
    { action: 'edit', kind: 'cv', name: 'Designer', before: 'Zero', after: 'One', over: true },
    { action: 'edit', kind: 'cv', name: 'Designer', before: 'One', after: 'Two', over: true },
    { action: 'edit', kind: 'post', name: 'snake', before: 'Eat', after: 'Chew', over: false },
  ]);
  await old.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)`, [ADMIN, JSON.stringify({ sub: ADMIN })]);
  await old.exec('set role authenticated');
  const [{ now }] = (await old.query<{ now: { game: string | null; done: unknown[] }[] }>('select public.claude_current() as now')).rows as [{ now: { game: string | null; done: unknown[] }[] }];
  // The one that was settled already doesn't come back as an answer nobody read.
  expect(now.map(({ game, done }) => [game, done.length]).sort()).toEqual([['pong', 0], ['snake', 1]]);
}, 60_000);
