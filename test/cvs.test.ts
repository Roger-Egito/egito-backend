/**
 * The CV library migration: Admins can do everything the Owner can, nobody else sees any of
 * it, edits made at the same time all survive, and a CV that was sent never changes.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, afterEach, describe, expect, test } from 'vitest';
import { freshDb, PLAYER, ROGER } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const MODERATOR = '00000000-0000-0000-0000-00000000000c';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const TABLES = ['cv_folders', 'cv_categories', 'cv_documents', 'cv_versions', 'cv_notes', 'cv_rules', 'cv_files', 'portfolio_companies'];

let db: PGlite;
let layout: string;
let cv: string;

/**
 * runAs (db.ts) for a test inside a transaction: after an error Postgres takes nothing but
 * a rollback, which puts the role back too, so the role is only reset when all went well.
 */
async function as<T>(user: string | null, sql: string, params: unknown[] = []) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [user ?? '']);
  await db.exec(`set role ${user ? 'authenticated' : 'anon'}`);
  const { rows } = await db.query<T>(sql, params);
  await db.exec('reset role');
  return rows;
}
const add = async (user: string, name: string, content: string, layoutId: string | null) =>
  (await as<{ id: string }>(user, 'insert into public.cv_documents (kind, name, content, layout_id) values ($1, $2, $3, $4) returning id', [layoutId ? 'cv' : 'layout', name, content, layoutId]))[0]!.id;
interface Pushed {
  saved: boolean;
  version: number;
  updates?: { changes: unknown; client: string; author: string }[];
  content?: string;
}
const push = async (user: string, id: string, base: number, updates: unknown[], body: string, fresh = false) =>
  (await as<{ cv_push: Pushed }>(user, 'select public.cv_push($1, $2, $3, $4, $5, $6)', [id, base, JSON.stringify(updates), body, user.slice(-1), fresh]))[0]!.cv_push;
/** Saves a whole text as one edit. */
const save = async (user: string, id: string, base: number, body: string, fresh = false) => {
  const before = String((await doc(id))?.content ?? '').length;
  return push(user, id, base, [[[before, ...body.split('\n')]]], body, fresh);
};
const move = async (changes: unknown, pos: number, side: number) => (await db.query<{ at: number }>('select public.cv_move($1, $2, $3) as at', [JSON.stringify(changes), pos, side])).rows[0]!.at;
/** What was announced on a channel, without the text of edits. */
const heard = async (topic: string) => (await db.query<{ event: string; payload: Record<string, unknown> }>('select event, payload from realtime.messages where topic = $1 and private order by id', [topic])).rows;
const folder = async (name: string) => (await db.query<{ id: string }>('select id from public.cv_folders where name = $1', [name])).rows[0]!.id;
const doc = async (id: string) => (await db.query<Record<string, unknown>>('select * from public.cv_documents where id = $1', [id])).rows[0]!;
const versions = async (id: string) => (await db.query<{ number: number; content: string; authors: string[] }>('select number, content, authors from public.cv_versions where document_id = $1 order by number', [id])).rows;

// One database for the file, and each test undone after it, since building one takes a second.
beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[OWNER, 'owner'], [ADMIN, 'admin'], [MODERATOR, 'moderator'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
  layout = await add(OWNER, 'Shared layout', 'layout 1', null);
  cv = await add(OWNER, 'Designer', 'text 1', layout);
});
beforeEach(() => db.exec('begin'));
afterEach(() => db.exec('rollback'));

/** Runs something that should fail without ending the test's transaction. */
const refused = async (run: () => Promise<unknown>, message: RegExp) => {
  await db.exec('savepoint attempt');
  await expect(run()).rejects.toThrow(message);
  await db.exec('rollback to savepoint attempt');
};

describe('folders', () => {
  const make = async (name: string, inside: string | null) => (await as<{ id: string }>(ADMIN, 'insert into public.cv_folders (name, parent_id) values ($1, $2) returning id', [name, inside]))[0]!.id;
  const put = (id: string, where: string | null) => as(ADMIN, 'update public.cv_documents set folder_id = $2 where id = $1', [id, where]);

  test('deleting one moves what it had to the folder it was in', async () => {
    const jobs = await folder('Jobs');
    const acme = await make('Acme', jobs);
    const second = await make('Second round', acme);
    await put(cv, acme);
    await as(ADMIN, 'delete from public.cv_folders where id = $1', [acme]);
    expect((await doc(cv)).folder_id).toBe(jobs);
    expect((await db.query('select parent_id from public.cv_folders where id = $1', [second])).rows).toEqual([{ parent_id: jobs }]);
    await as(ADMIN, 'delete from public.cv_folders where id = $1', [jobs]);
    expect((await doc(cv)).folder_id).toBeNull();
  });

  test('a sent CV can still move', async () => {
    await as(ADMIN, 'select public.cv_freeze($1, 1, $2)', [cv, 'Acme']);
    await put(cv, await folder('Jobs'));
    expect((await doc(cv)).folder_id).toBe(await folder('Jobs'));
  });

  test('one never goes inside itself, and names repeat only in different folders', async () => {
    const [jobs, main] = [await folder('Jobs'), await folder('Main')];
    const acme = await make('Acme', jobs);
    const inner = await make('Inner', acme);
    for (const inside of [jobs, acme, inner]) await refused(() => as(ADMIN, 'update public.cv_folders set parent_id = $2 where id = $1', [jobs, inside]), /inside itself/);
    await refused(() => make(' acme', jobs), /cv_folders_name/);
    await refused(() => make('main', null), /cv_folders_name/);
    await make('Acme', main);
    await refused(() => put(layout, main), /check constraint/);
  });

  test('the open pages hear about it', async () => {
    const before = (await heard('cvs')).length;
    await make('Acme', null);
    expect((await heard('cvs')).slice(before).map((row) => row.event)).toEqual(['changed']);
  });
});

describe('categories', () => {
  const category = async (name: string) => (await db.query<{ id: string }>('select id from public.cv_categories where name = $1', [name])).rows[0]!.id;
  const put = (id: string, where: string) => as(ADMIN, 'update public.cv_documents set category_id = $2 where id = $1', [id, where]);

  test('deleting one leaves its CVs without a category, the sent ones too', async () => {
    const writer = await category('Writer');
    const sent = await add(ADMIN, 'Acme', 'x', layout);
    await as(ADMIN, 'select public.cv_freeze($1, 1, $2)', [sent, 'Acme']);
    for (const id of [cv, sent]) await put(id, writer);
    expect((await doc(sent)).category_id).toBe(writer);
    await as(ADMIN, 'delete from public.cv_categories where id = $1', [writer]);
    expect([await doc(cv), await doc(sent)].map((row) => row.category_id)).toEqual([null, null]);
  });

  test('names are each used once, icons are names, and layouts have no category', async () => {
    const make = (name: string, icon: string) => as(ADMIN, 'insert into public.cv_categories (name, icon) values ($1, $2)', [name, icon]);
    await make('Producer', 'clapperboard');
    await refused(() => make(' writer', 'pen'), /cv_categories_name/);
    await refused(() => make('Artist', '<svg>'), /check constraint/);
    await refused(async () => put(layout, await category('Writer')), /check constraint/);
  });

  test('each says which of the site\'s role pages its CVs link to', async () => {
    const roles = async () => Object.fromEntries((await db.query<{ name: string; site_role: string | null }>('select name, site_role from public.cv_categories')).rows.map((row) => [row.name, row.site_role]));
    expect(await roles()).toEqual({ General: null, Developer: 'developer', Designer: 'designer', Writer: 'writer' });
    await as(ADMIN, `update public.cv_categories set site_role = 'writer' where name = 'General'`);
    await as(ADMIN, `insert into public.cv_categories (name, icon, site_role) values ('Producer', 'pen', null)`);
    expect(await roles()).toMatchObject({ General: 'writer', Producer: null });
    // It goes into an address.
    for (const role of ['', '/writer/', 'a?b', 'Writer']) await refused(() => as(ADMIN, 'update public.cv_categories set site_role = $1', [role]), /check constraint/);
  });

  test('the open pages hear about it', async () => {
    const before = (await heard('cvs')).length;
    await as(ADMIN, `update public.cv_categories set icon = 'pen' where name = 'Writer'`);
    await put(cv, await category('Writer'));
    expect((await heard('cvs')).slice(before).map((row) => row.event)).toEqual(['changed', 'changed']);
  });
});

describe('who can use it', () => {
  test('Row Level Security is on for every table', async () => {
    const { rows } = await db.query<{ relname: string }>(`select relname from pg_class where relname like 'cv\\_%' and relkind = 'r' and not relrowsecurity`);
    expect(rows).toEqual([]);
  });

  test.each([['moderator', MODERATOR], ['editor', EDITOR], ['signed in with no role', PLAYER], ["Wander's admin", ROGER]])('%s sees and changes nothing', async (_name, user) => {
    for (const table of TABLES) expect(await as(user, `select * from public.${table}`)).toEqual([]);
    await refused(() => add(user, 'Mine', 'x', null), /row-level security/);
    await refused(() => save(user, cv, 1, 'x'), /Only an Admin/);
    await refused(() => as(user, 'select public.cv_pull($1, 0)', [cv]), /Only an Admin/);
    await refused(() => as(user, 'select public.cv_add_note($1, $2)', [cv, 'x']), /Only an Admin/);
    await refused(() => as(user, 'select public.cv_put_file($1, $2, $3, 1)', [cv, 'a.png', `${cv}/files/${cv}`]), /Only an Admin/);
    expect(await as(user, 'select public.cv_read_notes($1) as notes', [cv])).toEqual([{ notes: null }]);
    await refused(() => as(user, 'select public.cv_freeze($1, 1, $2)', [cv, 'x']), /Only an Admin/);
    await as(user, `update public.cv_documents set name = 'x'`);
    await as(user, `update public.cv_rules set words = '{x}'`);
    await refused(() => as(user, `insert into public.cv_folders (name) values ('x')`), /row-level security/);
    await refused(() => as(user, `insert into public.portfolio_companies (name) values ('x')`), /row-level security/);
    await as(user, `update public.cv_folders set name = 'x'`);
    await as(user, 'delete from public.cv_folders');
    expect((await db.query('select name from public.cv_folders order by name')).rows).toEqual([{ name: 'Jobs' }, { name: 'Main' }]);
    await refused(() => as(user, `insert into public.cv_categories (name, icon) values ('x', 'pen')`), /row-level security/);
    await as(user, `update public.cv_categories set icon = 'pen'`);
    await as(user, 'delete from public.cv_categories');
    expect((await db.query(`select name from public.cv_categories where icon <> 'pen' order by name`)).rows.map((row) => (row as { name: string }).name)).toEqual(['Designer', 'Developer', 'General', 'Writer']);
    await as(user, 'delete from public.cv_documents');
    expect((await doc(cv)).name).toBe('Designer');
    await refused(() => as(user, `insert into storage.objects (bucket_id, name) values ('cv-files', $1)`, [`${cv}/1-1.pdf`]), /row-level security/);
  });

  test('a visitor who is not signed in is refused', async () => {
    for (const table of TABLES) await refused(() => as(null, `select * from public.${table}`), /permission denied/);
    await refused(() => as(null, 'select public.cv_push($1, 1, $2, $3, $4)', [cv, '[]', 'x', 'x']), /permission denied/);
    await refused(() => as(OWNER, 'select public.cv_commit(d, $1, $2, $3, false) from public.cv_documents d', ['[]', 'x', 'x']), /permission denied/);
  });

  test.each([['owner', OWNER], ['admin', ADMIN]])('the %s can do everything', async (_name, user) => {
    const id = await add(user, 'New', 'a', layout);
    expect(await save(user, id, 1, 'b')).toEqual({ saved: true, version: 2 });
    await as(user, `update public.cv_documents set name = 'Renamed', folder_id = (select id from public.cv_folders where name = 'Jobs'), tags = '{unity}', is_template = true, status = 'archived' where id = $1`, [id]);
    expect(await doc(id)).toMatchObject({ name: 'Renamed', folder_id: await folder('Jobs'), tags: ['unity'], is_template: true, status: 'archived', updated_by: user });
    await as(user, `update public.cv_versions set label = 'Good one', approved_on = '2026-12-24' where document_id = $1`, [id]);
    await as(user, `select public.cv_add_note($1, 'Check this')`, [id]);
    await as(user, 'update public.cv_notes set done = true where document_id = $1', [id]);
    await as(user, `update public.cv_rules set words = '{secret}' where kind = 'never'`);
    expect(await as(user, `select words from public.cv_rules where kind = 'never'`)).toEqual([{ words: ['secret'] }]);
    await as(user, `insert into public.portfolio_companies (name, aliases) values ('Star Studio', '{star}')`);
    await refused(() => as(user, `insert into public.portfolio_companies (name) values ('star studio')`), /duplicate key/);
    await as(user, `update public.portfolio_companies set name = 'Star', words = '{shiny}', approves = true`);
    expect(await as(user, 'select name, aliases, words, approves from public.portfolio_companies')).toEqual([{ name: 'Star', aliases: ['star'], words: ['shiny'], approves: true }]);
    await as(user, 'delete from public.portfolio_companies');
    expect(await as(user, 'select name from public.portfolio_companies')).toEqual([]);
    await as(user, `update public.cv_documents set status = 'trashed' where id = $1`, [id]);
    await as(user, 'delete from public.cv_documents where id = $1', [id]);
    expect(await doc(id)).toBeUndefined();
  });
});

describe('channels', () => {
  const joins = async (user: string | null, topic: string) => {
    await db.query(`select set_config('realtime.topic', $1, false)`, [topic]);
    const [seen] = await as<{ count: number }>(user, `select count(*)::int from realtime.messages`);
    await db.exec('savepoint speak');
    const speaks = await as(user, `insert into realtime.messages (topic, extension) values ($1, 'broadcast')`, [topic]).then(() => true, () => false);
    await db.exec('rollback to savepoint speak');
    await db.exec('reset role');
    return { hears: seen!.count > 0, speaks };
  };

  test("only the Owner and Admins hear or speak on a CV's channel", async () => {
    await save(OWNER, cv, 1, 'text 2');
    for (const user of [OWNER, ADMIN]) expect(await joins(user, `cv:${cv}`)).toEqual({ hears: true, speaks: true });
    for (const user of [MODERATOR, EDITOR, PLAYER, null]) expect(await joins(user, `cv:${cv}`)).toEqual({ hears: false, speaks: false });
    // The library's channel is the database's alone to speak on, and no other channel opens.
    expect(await joins(ADMIN, 'cvs')).toEqual({ hears: true, speaks: false });
    expect(await joins(ADMIN, 'wander')).toEqual({ hears: false, speaks: false });
  });

  test('an edit goes to its CV, and the rest to the library', async () => {
    const before = (await heard('cvs')).length;
    await push(ADMIN, cv, 1, [[6, [0, '!']]], 'text 1!');
    expect(await heard(`cv:${cv}`)).toEqual([{ event: 'edit', payload: { base: 1, version: 2, client: ADMIN.slice(-1), author: ADMIN, updates: [[6, [0, '!']]] } }]);
    expect(await heard('cvs')).toHaveLength(before);
    await as(ADMIN, `update public.cv_documents set name = 'New name' where id = $1`, [cv]);
    expect((await heard('cvs')).slice(before)).toEqual([{ event: 'changed', payload: { id: cv } }]);
  });

  test('an edit too big for a message is only announced', async () => {
    await save(OWNER, cv, 1, 'x'.repeat(150_000));
    expect((await heard(`cv:${cv}`))[0]!.payload).not.toHaveProperty('updates');
  });
});

describe('editing', () => {
  test('one session is one version in the history, after the text it was made with', async () => {
    await save(OWNER, cv, 1, 'text 2');
    await save(OWNER, cv, 2, 'text 3');
    expect(await versions(cv)).toEqual([{ number: 1, content: 'text 1', authors: [OWNER] }, { number: 3, content: 'text 3', authors: [OWNER] }]);
    await db.query(`update public.cv_versions set started_at = now() - interval '31 minutes'`);
    await save(OWNER, cv, 3, 'text 4');
    expect((await versions(cv)).map((row) => row.content)).toEqual(['text 1', 'text 3', 'text 4']);
  });

  test('people editing together share a version, and one who comes later starts another', async () => {
    await save(ADMIN, cv, 1, 'text 2');
    await save(OWNER, cv, 2, 'text 3');
    expect((await versions(cv)).slice(1)).toEqual([{ number: 3, content: 'text 3', authors: [ADMIN, OWNER] }]);
    const other = await add(OWNER, 'Other', 'a', layout);
    await db.query(`update public.cv_versions set saved_at = now() - interval '3 minutes'`);
    await save(ADMIN, other, 1, 'b');
    expect((await versions(other)).map((row) => row.authors)).toEqual([[OWNER], [ADMIN]]);
  });

  test('a named version, a pinned one and a restore each start a new one', async () => {
    await as(ADMIN, `update public.cv_versions set label = 'Sent to review' where document_id = $1`, [cv]);
    await save(ADMIN, cv, 1, 'text 2');
    await as(ADMIN, 'update public.cv_versions set pinned = true where document_id = $1 and number = 2', [cv]);
    await save(ADMIN, cv, 2, 'text 3');
    await save(ADMIN, cv, 3, 'text 1', true);
    expect((await versions(cv)).map((row) => row.content)).toEqual(['text 1', 'text 2', 'text 3', 'text 1']);
  });

  test('a version knows the layout it was drawn with', async () => {
    await save(OWNER, layout, 1, 'layout 2');
    await save(OWNER, cv, 1, 'text 2');
    const { rows } = await db.query('select layout_id, layout_version from public.cv_versions where document_id = $1 order by number', [cv]);
    expect(rows).toEqual([{ layout_id: layout, layout_version: 1 }, { layout_id: layout, layout_version: 2 }]);
  });

  test('a late edit saves nothing and gets what it missed', async () => {
    await push(ADMIN, cv, 1, [[6, [0, '!']], [7, [0, '?']]], 'text 1!?');
    expect(await push(OWNER, cv, 1, [[[0, 'My '], 6]], 'My text 1')).toEqual({
      saved: false,
      version: 3,
      updates: [{ changes: [6, [0, '!']], client: 'b', author: ADMIN }, { changes: [7, [0, '?']], client: 'b', author: ADMIN }],
    });
    expect((await doc(cv)).content).toBe('text 1!?');
    expect((await as<{ cv_pull: Pushed }>(OWNER, 'select public.cv_pull($1, 2)', [cv]))[0]!.cv_pull).toMatchObject({ version: 3, updates: [{ changes: [7, [0, '?']] }] });
  });

  test('an editor away for more than a day gets the whole text', async () => {
    await save(ADMIN, cv, 1, 'text 2');
    await db.query(`update public.cv_changes set made_at = now() - interval '25 hours'`);
    await save(ADMIN, cv, 2, 'text 3');
    expect(await push(OWNER, cv, 1, [[[6, 'x']]], 'x')).toEqual({ saved: false, version: 3, content: 'text 3' });
  });

  test('an edit that does not fit the text is refused whole', async () => {
    await refused(() => push(OWNER, cv, 1, [[5, [0, '!']]], 'text 1!'), /doesn't fit/);
    await refused(() => push(OWNER, cv, 1, [[6, [0, '!']]], 'text 1'), /doesn't fit/);
    // Emoji count as two, like in the browser.
    expect(await push(OWNER, cv, 1, [[6, [0, '\u{1F600}']], [8, [0, '', 'b']]], 'text 1\u{1F600}\nb')).toEqual({ saved: true, version: 3 });
  });

  test("the text can't be changed around cv_push", async () => {
    await refused(() => as(OWNER, `update public.cv_documents set content = 'x' where id = $1`, [cv]), /permission denied/);
    await refused(() => as(OWNER, `insert into public.cv_versions (document_id, content) values ($1, 'x')`, [cv]), /permission denied/);
    await refused(() => as(OWNER, 'select * from public.cv_changes'), /permission denied/);
  });

  test('a copy keeps the version it started from', async () => {
    const [copy] = await as<{ id: string }>(ADMIN, `insert into public.cv_documents (kind, name, content, layout_id, copied_from, copied_version) values ('cv', 'Copy', 'text 1', $1, $2, 1) returning id`, [layout, cv]);
    await save(OWNER, cv, 1, 'text 2');
    expect((await versions(cv)).map((row) => row.content)).toEqual(['text 1', 'text 2']);
    await as(OWNER, `update public.cv_documents set status = 'trashed' where id = $1`, [cv]);
    await as(OWNER, 'delete from public.cv_documents where id = $1', [cv]);
    expect(await doc(copy!.id)).toMatchObject({ content: 'text 1', copied_from: null });
  });
});

describe('comments', () => {
  const comment = (user: string, base: number, from: number, to: number, quote: string) => as(user, 'select public.cv_add_note($1, $2, null, $3, $4, $5, $6)', [cv, 'Is this right?', base, from, to, quote]);
  const places = async () => (await db.query<{ from_pos: number; to_pos: number }>('select from_pos, to_pos from public.cv_notes where document_id = $1', [cv])).rows.map((row) => [row.from_pos, row.to_pos]);

  // Every answer here is what CodeMirror's mapPos gives.
  test.each([
    [[6], 3, 1, 3],
    [[[0, 'ab'], 6], 0, 1, 2],
    [[[0, 'ab'], 6], 0, -1, 0],
    [[2, [2], 2], 3, 1, 2],
    [[2, [2, 'xyz'], 2], 3, 1, 5],
    [[2, [2, 'xyz'], 2], 3, -1, 2],
    [[2, [2, 'xyz'], 2], 4, -1, 5],
    [[4, [0, 'a', 'b']], 4, 1, 7],
    [[4, [0, 'a', 'b']], 4, -1, 4],
  ])('%j moves %i (side %i) to %i', async (changes, pos, side, expected) => {
    expect(await move(changes, pos, side)).toBe(expected);
  });

  test('stay on their words while the text changes around them', async () => {
    await comment(ADMIN, 1, 0, 4, 'text');
    await push(OWNER, cv, 1, [[[0, 'My '], 6], [7, [0, '!'], 2]], 'My text! 1');
    expect(await places()).toEqual([[3, 7]]);
    await push(OWNER, cv, 3, [[2, [6], 2]], 'My 1');
    expect(await places()).toEqual([[2, 2]]);
  });

  test('land on the right words when someone typed meanwhile', async () => {
    await push(OWNER, cv, 1, [[[0, 'My '], 6]], 'My text 1');
    await comment(ADMIN, 1, 0, 4, 'text');
    expect(await places()).toEqual([[3, 7]]);
    await db.query('delete from public.cv_changes');
    await refused(() => comment(ADMIN, 1, 0, 4, 'text'), /Select the words again/);
    await refused(() => comment(ADMIN, 2, 0, 99, 'text'), /Select the words again/);
  });

  test('can be answered and settled by anyone, but only their author changes or deletes them', async () => {
    await as(OWNER, 'select public.cv_add_note($1, $2)', [cv, 'Mine']);
    const [note] = await as<{ id: string }>(ADMIN, 'select id from public.cv_notes');
    await as(ADMIN, 'select public.cv_add_note($1, $2, $3)', [cv, 'An answer', note!.id]);
    await as(ADMIN, 'update public.cv_notes set done = true where id = $1', [note!.id]);
    await refused(() => as(ADMIN, `update public.cv_notes set body = 'Hers' where id = $1`, [note!.id]), /Only its author/);
    await as(ADMIN, 'delete from public.cv_notes where id = $1', [note!.id]);
    await as(OWNER, `update public.cv_notes set body = 'Better' where id = $1`, [note!.id]);
    const { rows } = await db.query('select body, done, edited_at is not null as edited from public.cv_notes order by created_at, reply_to nulls first');
    expect(rows).toEqual([{ body: 'Better', done: true, edited: true }, { body: 'An answer', done: false, edited: false }]);
    expect((await heard(`cv:${cv}`)).map((message) => message.event)).toEqual(['notes', 'notes', 'notes', 'notes']);
    const [answer] = await as<{ id: string }>(ADMIN, 'select id from public.cv_notes where reply_to is not null');
    await refused(() => as(OWNER, 'select public.cv_add_note($1, $2, $3)', [cv, 'x', answer!.id]), /doesn't exist/);
  });
});

describe('files', () => {
  const object = (id: string, end: string) => `${id}/files/00000000-0000-0000-0000-0000000000${end}`;
  const put = (user: string, path: string, name: string, replaces: string | null = null) => as(user, 'select public.cv_put_file($1, $2, $3, 10, $4)', [cv, path, name, replaces]);
  const files = () => as<{ id: string; path: string; added_in: number; removed_in: number | null }>(ADMIN, 'select id, path, added_in, removed_in from public.cv_files order by added_in');

  test('come and go as edits, so every version has its own', async () => {
    await put(OWNER, 'photo.png', object(cv, '01'));
    const [first] = await files();
    expect(await push(ADMIN, cv, 1, [[6, [0, '!']]], 'text 1!')).toMatchObject({ saved: false, version: 2, updates: [{ changes: [6] }] });
    await refused(() => put(ADMIN, 'Photo.png', object(cv, '02')), /another file/);
    await put(ADMIN, 'photo.png', object(cv, '02'), first!.id);
    await as(ADMIN, 'select public.cv_remove_file(id) from public.cv_files where removed_in is null');
    expect(await files()).toMatchObject([{ path: 'photo.png', added_in: 2, removed_in: 3 }, { path: 'photo.png', added_in: 3, removed_in: 4 }]);
    expect(await doc(cv)).toMatchObject({ content: 'text 1', version: 4 });
  });

  test('an empty layout can have one too', async () => {
    const empty = await add(OWNER, 'Empty', '', null);
    await as(OWNER, 'select public.cv_put_file($1, $2, $3, 1)', [empty, 'a.ttf', object(empty, '01')]);
    expect(await push(OWNER, empty, 2, [[[0, 'a']]], 'a')).toEqual({ saved: true, version: 3 });
  });

  test.each(['../a.png', '/a.png', 'a//b.png', 'a/', '', 'a\\b', 'layout.typ', 'Main.typ', './a'])('"%s" is not a path', async (path) => {
    await refused(() => put(OWNER, path, object(cv, '01')), /check constraint/);
  });

  test("only come from their CV's own folder, and never change once it was sent", async () => {
    await refused(() => put(OWNER, 'a.png', object(layout, '01')), /own folder/);
    await put(OWNER, 'a.png', object(cv, '01'));
    await as(OWNER, 'select public.cv_freeze($1, 2, $2)', [cv, 'x']);
    await refused(() => put(OWNER, 'b.png', object(cv, '02')), /was sent/);
    await refused(() => as(OWNER, 'select public.cv_remove_file(id) from public.cv_files'), /was sent/);
  });
});

describe('sent CVs', () => {
  const freeze = (user: string, expected: number) => as(user, 'select public.cv_freeze($1, $2, $3)', [cv, expected, 'A studio, Unity Developer']);

  test('stay as they were, layout included', async () => {
    await freeze(ADMIN, 1);
    await save(OWNER, layout, 1, 'layout 2');
    expect(await doc(cv)).toMatchObject({ frozen_layout: 'layout 1', frozen_layout_version: 1, frozen_by: ADMIN, sent_to: 'A studio, Unity Developer' });
    await refused(() => save(OWNER, cv, 1, 'x'), /was sent/);
    await refused(() => freeze(OWNER, 1), /was sent/);
    const other = await add(OWNER, 'Other layout', 'x', null);
    await refused(() => as(OWNER, 'update public.cv_documents set layout_id = $2 where id = $1', [cv, other]), /was sent/);
    // Not even the database's owner can, so no later function does it by accident.
    await refused(() => db.query(`update public.cv_documents set content = 'x' where id = $1`, [cv]), /was sent/);
    await as(OWNER, `update public.cv_documents set name = 'Renamed', status = 'archived' where id = $1`, [cv]);
    expect((await doc(cv)).name).toBe('Renamed');
  });

  test('keep the role page they linked to, whatever happens to their type', async () => {
    const type = (name: string) => as(OWNER, 'update public.cv_documents set category_id = (select id from public.cv_categories where name = $2) where id = $1', [cv, name]);
    await type('Developer');
    await freeze(ADMIN, 1);
    expect((await doc(cv)).frozen_role).toBe('developer');
    await as(OWNER, `update public.cv_categories set site_role = 'designer' where name = 'Developer'`);
    await type('Writer');
    expect((await doc(cv)).frozen_role).toBe('developer');
    await refused(() => db.query(`update public.cv_documents set frozen_role = 'writer' where id = $1`, [cv]), /was sent/);
  });

  test('can be ones without a layout', async () => {
    const id = (await as<{ id: string }>(OWNER, `insert into public.cv_documents (kind, name, content) values ('cv', 'Community', 'x') returning id`))[0]!.id;
    await as(OWNER, 'select public.cv_freeze($1, 1, $2)', [id, '']);
    expect(await doc(id)).toMatchObject({ frozen_layout: '', frozen_layout_version: null, sent_to: null });
  });

  test('are the version the person was looking at', async () => {
    await save(OWNER, cv, 1, 'text 2');
    await refused(() => freeze(ADMIN, 1), /meanwhile/);
  });
});

describe('deleting', () => {
  test('goes through the trash, where nothing is edited', async () => {
    await as(OWNER, 'delete from public.cv_documents where id = $1', [cv]);
    expect(await doc(cv)).toBeDefined();
    await as(OWNER, `update public.cv_documents set status = 'trashed' where id = $1`, [cv]);
    await refused(() => save(OWNER, cv, 1, 'x'), /in the trash/);
  });

  test("a layout in use can't go, and only a layout can be one", async () => {
    await refused(() => as(OWNER, `update public.cv_documents set status = 'trashed' where id = $1`, [layout]), /is in use, so it can't be deleted[^]*Designer/);
    // A CV in the trash can come back, and then it needs its layout.
    for (const id of [cv, layout]) await as(OWNER, `update public.cv_documents set status = 'trashed' where id = $1`, [id]);
    await refused(() => as(OWNER, 'delete from public.cv_documents where id = $1', [layout]), /foreign key/);
    await refused(() => add(OWNER, 'Bad', 'x', cv), /has to be a layout/);
  });

  test('a stored PDF is never replaced, and only goes with its CV', async () => {
    await as(ADMIN, `insert into storage.objects (bucket_id, name) values ('cv-files', $1)`, [`${layout}/2-1.pdf`]);
    await db.query(`delete from storage.objects where bucket_id = 'cv-files'`);
    const files = () => as<{ name: string }>(ADMIN, `select name from storage.objects where bucket_id = 'cv-files'`);
    await as(ADMIN, `insert into storage.objects (bucket_id, name) values ('cv-files', $1)`, [`${cv}/sent.pdf`]);
    await as(ADMIN, `update storage.objects set name = $1 where bucket_id = 'cv-files'`, [`${cv}/9-1.pdf`]);
    await as(ADMIN, `delete from storage.objects where bucket_id = 'cv-files'`);
    expect(await files()).toEqual([{ name: `${cv}/sent.pdf` }]);
    await refused(() => as(ADMIN, `insert into storage.objects (bucket_id, name) values ('cv-files', '../x.pdf')`), /row-level security/);
    await as(OWNER, `update public.cv_documents set status = 'trashed' where id = $1`, [cv]);
    await as(ADMIN, `delete from storage.objects where bucket_id = 'cv-files'`);
    expect(await files()).toEqual([]);
  });
});

describe('colors', () => {
  const colorOf = async (user: string) => (await db.query<{ color: string }>('select color from public.portfolio_members where user_id = $1', [user])).rows[0]!.color;

  test('every member starts with their own, and changes it', async () => {
    const all = await Promise.all([OWNER, ADMIN, MODERATOR, EDITOR].map(colorOf));
    expect(new Set(all).size).toBe(4);
    await as(EDITOR, `select public.portfolio_set_color('#ABCDEF')`);
    expect(await colorOf(EDITOR)).toBe('#abcdef');
    expect((await heard('cvs')).at(-1)).toEqual({ event: 'changed', payload: {} });
  });

  test("someone above changes it too, and nobody above them or beside them", async () => {
    await as(ADMIN, `select public.portfolio_set_color('#111111', $1)`, [EDITOR]);
    expect(await colorOf(EDITOR)).toBe('#111111');
    await refused(() => as(ADMIN, `select public.portfolio_set_color('#111111', $1)`, [OWNER]), /below you/);
  });

  test('only a color is one, and the table is only changed through the function', async () => {
    await refused(() => as(ADMIN, `select public.portfolio_set_color('red')`), /check constraint/);
    await refused(() => as(ADMIN, `update public.portfolio_members set color = '#111111'`), /permission denied/);
    await refused(() => as(PLAYER, `select public.portfolio_set_color('#111111')`), /No member/);
  });

  test("a comment's is its author's to change, and an answer has its own", async () => {
    await as(OWNER, `select public.cv_add_note(doc => $1, body => 'Mine', color => 'green')`, [cv]);
    const [note] = await as<{ id: string }>(ADMIN, 'select id from public.cv_notes');
    await as(ADMIN, `select public.cv_add_note(doc => $1, body => 'An answer', reply_to => $2)`, [cv, note!.id]);
    await as(ADMIN, `update public.cv_notes set color = 'pink' where reply_to = $1`, [note!.id]);
    await refused(() => as(ADMIN, `update public.cv_notes set color = 'pink' where id = $1`, [note!.id]), /Only its author/);
    const { rows } = await db.query('select color, edited_at from public.cv_notes order by reply_to nulls first');
    expect(rows).toEqual([{ color: 'green', edited_at: null }, { color: 'pink', edited_at: null }]);
    expect(await heard(`cv:${cv}`)).toHaveLength(3);
    await refused(() => as(ADMIN, `select public.cv_add_note(doc => $1, body => 'x', color => 'mud')`, [cv]), /check constraint/);
  });
});
