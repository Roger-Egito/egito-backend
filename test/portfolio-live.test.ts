/** Approving only what was read, and who hears about saved changes. */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, expect, test } from 'vitest';
import { freshDb, PLAYER, runAs } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const PAGE = 'src/content/games/some-game.mdx';
const COVER = 'src/content/games/some-game.webp';

let db: PGlite;
const as = <Row>(user: string | null, sql: string, params: unknown[] = []) => runAs<Row>(db, user, sql, params);
const save = (user: string, content: string) =>
  as(user, `insert into public.portfolio_changes (path, kind, content) values ($1, 'text', $2) on conflict (path) do update set content = excluded.content`, [PAGE, content]);
const versionOf = async (path = PAGE) => (await db.query<{ at: string }>('select updated_at::text as at from public.portfolio_changes where path = $1', [path])).rows[0]!.at;
const isApproved = async (path = PAGE) => (await db.query<{ ok: boolean }>('select approved_at is not null as ok from public.portfolio_changes where path = $1', [path])).rows[0]!.ok;
const approve = (paths: string[], versions: string[] | null) => as(ADMIN, 'select public.portfolio_approve($1, true, $2::timestamptz[])', [paths, versions]);
interface Said {
  path: string;
  at?: string;
  was?: string;
  edit?: { from: number; to: number; insert: string };
  row?: Record<string, unknown>;
}
/** What the channel was told since this was last asked. */
const told = async () => (await db.query<{ payload: Said }>(`delete from realtime.messages where topic = 'posts' and event = 'change' and private returning payload`)).rows.map((row) => row.payload);

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[OWNER, 'owner'], [ADMIN, 'admin'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
});
beforeEach(async () => {
  await db.query('delete from public.portfolio_changes');
  await told();
});

test('a version nobody read is not approved', async () => {
  await save(ADMIN, 'one');
  const seen = await versionOf();
  await save(EDITOR, 'two');
  await as(EDITOR, 'select public.portfolio_set_ready($1, true)', [[PAGE]]);
  await expect(approve([PAGE], [seen])).rejects.toThrow(/while you were reading it/);
  expect(await isApproved()).toBe(false);
  await approve([PAGE], [await versionOf()]);
  expect(await isApproved()).toBe(true);
});

test('one newer or missing file refuses the whole card', async () => {
  await save(ADMIN, 'one');
  await as(ADMIN, `insert into public.portfolio_changes (path, kind) values ($1, 'file')`, [COVER]);
  const seen = [await versionOf(), await versionOf(COVER)];
  // A new picture under the same name changes nothing else in its row.
  await as(EDITOR, `update public.portfolio_changes set kind = 'file' where path = $1`, [COVER]);
  await expect(approve([PAGE, COVER], seen)).rejects.toThrow(/some-game\.webp/);
  await db.query('delete from public.portfolio_changes where path = $1', [COVER]);
  await expect(approve([PAGE, COVER], seen)).rejects.toThrow(/some-game\.webp/);
  expect(await isApproved()).toBe(false);
});

test('a panel from before this has to reload, and can still take an approval back', async () => {
  await save(ADMIN, 'one');
  await expect(as(ADMIN, 'select public.portfolio_approve(paths => $1, approved => true)', [[PAGE]])).rejects.toThrow(/Reload the page/);
  await approve([PAGE], [await versionOf()]);
  await as(ADMIN, 'select public.portfolio_approve(paths => $1, approved => false)', [[PAGE]]);
  expect(await isApproved()).toBe(false);
});

test('each save is announced with its version, a review step and a commit without one, and saving the same again not at all', async () => {
  await save(EDITOR, 'one');
  const [first] = await told();
  // As the Data API gives it, which is what the panel compares it with.
  const [row] = await as<{ row: { updated_at: string } }>(EDITOR, 'select to_jsonb(c) as row from public.portfolio_changes c');
  expect(first).toEqual({ path: PAGE, at: row!.row.updated_at });
  await save(EDITOR, 'one');
  expect(await told()).toEqual([]);
  await save(ADMIN, 'two');
  expect((await told())[0]!.at).not.toBe(first!.at);
  await as(EDITOR, 'select public.portfolio_set_ready($1, true)', [[PAGE]]);
  await as(EDITOR, 'delete from public.portfolio_changes where path = $1', [PAGE]);
  expect(await told()).toEqual([{ path: PAGE }, { path: PAGE }]);
});

test('an edit comes with its announcement, so nobody has to read the post again', async () => {
  const letters = (text: string, { from, to, insert }: NonNullable<Said['edit']>) => [...[...text].slice(0, from), insert, ...[...text].slice(to)].join('');
  let text = 'The café 🎮 opens at nine.\n';
  await save(EDITOR, text);
  let { at } = (await told())[0]!;
  for (const next of ['The café 🎮🎮 opens at nine.\n', 'The café 🎮 opens at nine.\n', 'A café opens.\n', '', 'aaa', 'aaaa', 'aa', 'Something else entirely']) {
    await save(ADMIN, next);
    const [said] = await told();
    expect(said).toMatchObject({ path: PAGE, was: at });
    expect(letters(text, said!.edit!)).toBe(next);
    // The rest of the row, as reading it would give it.
    const [row] = await as<{ row: Record<string, unknown> }>(EDITOR, 'select to_jsonb(c) - $1 as row from public.portfolio_changes c', ['content']);
    expect(said!.row).toEqual(row!.row);
    [text, at] = [next, said!.at];
  }
  // Too long to keep around for days in Realtime's own table.
  await save(ADMIN, 'x'.repeat(2001));
  expect(Object.keys((await told())[0]!).sort()).toEqual(['at', 'path']);
});

test('people, words to avoid, the context and the site are announced by name alone, and being online is not', async () => {
  /** Each once: a step that touches several tables is told as many times, and the panel reads those together. */
  const heard = async (run: () => Promise<unknown>) => {
    await db.query('delete from realtime.messages');
    await run();
    return (await db.query<{ event: string; payload: unknown }>(`select distinct event, payload from realtime.messages where topic = 'posts' and private`)).rows;
  };
  const only = (event: string) => [{ event, payload: {} }];
  expect(await heard(() => as(EDITOR, 'select public.portfolio_seen()'))).toEqual([]);
  expect(await heard(() => as(ADMIN, `select public.portfolio_set_role($1, 'moderator')`, [EDITOR]))).toEqual(only('people'));
  expect(await heard(() => as(ADMIN, `select public.portfolio_set_role($1, 'editor')`, [EDITOR]))).toEqual(only('people'));
  expect(await heard(() => as(PLAYER, `insert into public.portfolio_requests (display_name) values ('Sam')`))).toEqual(only('people'));
  expect(await heard(() => as(ADMIN, `insert into public.portfolio_companies (name) values ('Star Studio')`))).toEqual(only('words'));
  expect(await heard(() => db.query(`update public.cv_rules set words = '{Moon Farm}'`))).toEqual(only('words'));
  expect(await heard(() => as(ADMIN, `select public.context_propose('notes.md', 0, 'Text', 'A note')`))).toEqual(only('context'));
  const asFunction = async () => {
    await db.exec('set role service_role');
    await db.query('select public.portfolio_announce_site()').finally(() => db.exec('reset role'));
  };
  expect(await heard(asFunction)).toEqual(only('site'));
  await expect(as(OWNER, 'select public.portfolio_announce_site()')).rejects.toThrow(/permission denied/);
});

test('everyone in the panel can show that they are online, and only that', async () => {
  const speak = (user: string, extension: string) => as(user, `insert into realtime.messages (topic, extension, event) values ('posts', $1, 'x')`, [extension]).then(() => true, () => false);
  await db.query(`select set_config('realtime.topic', 'posts', false)`);
  expect(await speak(EDITOR, 'presence')).toBe(true);
  expect(await speak(EDITOR, 'broadcast')).toBe(false);
  expect(await speak(PLAYER, 'presence')).toBe(false);
});

test('only members join the channel of a game, to listen and to speak', async () => {
  const join = async (user: string, topic: string) => {
    await db.query('delete from realtime.messages');
    await db.query(`insert into realtime.messages (topic, extension, event) values ($1, 'broadcast', 'cursor')`, [topic]);
    await db.query(`select set_config('realtime.topic', $1, false)`, [topic]);
    const hears = (await as(user, 'select 1 from realtime.messages')).length > 0;
    const speaks = await as(user, `insert into realtime.messages (topic, extension, event) values ($1, 'broadcast', 'cursor')`, [topic]).then(() => true, () => false);
    return { hears, speaks };
  };
  expect(await join(EDITOR, 'post:some-game')).toEqual({ hears: true, speaks: true });
  expect(await join(PLAYER, 'post:some-game')).toEqual({ hears: false, speaks: false });
  // Only the database speaks here.
  expect(await join(EDITOR, 'posts')).toEqual({ hears: true, speaks: false });
  expect(await join(EDITOR, 'cv:some-cv')).toEqual({ hears: false, speaks: false });
});
