/** Comments on the games' write-ups: who can do what, and who hears about it. */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, expect, test } from 'vitest';
import { freshDb, PLAYER, runAs } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const EDITOR = '00000000-0000-0000-0000-00000000000d';

let db: PGlite;
const as = <Row>(user: string | null, sql: string, params: unknown[] = []) => runAs<Row>(db, user, sql, params);
const add = (user: string | null, body: string, more: Record<string, unknown> = {}) => {
  const row = { game: 'some-game', body, ...more };
  const keys = Object.keys(row);
  return as(user, `insert into public.portfolio_notes (${keys}) values (${keys.map((_, index) => `$${index + 1}`)})`, Object.values(row));
};
const idOf = async (body: string) => (await db.query<{ id: string }>('select id from public.portfolio_notes where body = $1', [body])).rows[0]!.id;
const all = async () => (await db.query('select body, author, done, color, edited_at is not null as edited from public.portfolio_notes order by body')).rows;
const counts = async (user: string | null) => (await as<{ found: Record<string, number> }>(user, 'select public.portfolio_note_counts() as found'))[0]!.found;
/** The games the channel was told about since this was last asked. */
const told = async () => (await db.query<{ payload: { game: string } }>(`delete from realtime.messages where topic = 'posts' and event = 'notes' and private returning payload`)).rows.map((row) => row.payload.game);

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[OWNER, 'owner'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
});
beforeEach(async () => {
  await db.query('delete from public.portfolio_notes');
  await told();
});

test('every member can comment, answer and settle, and only the author can change or delete one', async () => {
  await add(EDITOR, 'Reword this', { quote: 'Some words', words: 'somewords', words_before: 'the', words_after: '', place: 3, color: 'green' });
  await add(OWNER, 'Why?', { reply_to: await idOf('Reword this') });
  await as(OWNER, `update public.portfolio_notes set done = true where body = 'Reword this'`);
  await expect(as(OWNER, `update public.portfolio_notes set body = 'Mine now' where body = 'Reword this'`)).rejects.toThrow(/Only its author/);
  await expect(as(OWNER, `update public.portfolio_notes set color = 'pink' where body = 'Reword this'`)).rejects.toThrow(/Only its author/);
  await as(OWNER, `delete from public.portfolio_notes where body = 'Reword this'`);
  await as(OWNER, `update public.portfolio_notes set body = 'Why this?' where body = 'Why?'`);
  expect(await all()).toEqual([
    { body: 'Reword this', author: EDITOR, done: true, color: 'green', edited: false },
    { body: 'Why this?', author: OWNER, done: false, color: null, edited: true },
  ]);
  // Its answers go with it.
  await as(EDITOR, `delete from public.portfolio_notes where body = 'Reword this'`);
  expect(await all()).toEqual([]);
});

test('nobody else reads, adds or hears about them', async () => {
  await add(OWNER, 'One');
  const hears = async (user: string) => {
    await db.query(`select set_config('realtime.topic', 'posts', false)`);
    return (await as(user, `select 1 from realtime.messages where event = 'notes'`)).length;
  };
  expect(await hears(EDITOR)).toBe(1);
  expect(await hears(PLAYER)).toBe(0);
  expect(await as(PLAYER, 'select * from public.portfolio_notes')).toEqual([]);
  expect(await counts(PLAYER)).toEqual({});
  await expect(add(PLAYER, 'Two')).rejects.toThrow(/row-level security/);
  await expect(add(null, 'Two')).rejects.toThrow(/permission denied/);
  await expect(counts(null)).rejects.toThrow(/permission denied/);
  await expect(as(EDITOR, `insert into public.portfolio_notes (game, body, author) values ('some-game', 'x', $1)`, [OWNER])).rejects.toThrow(/permission denied/);
});

test('an answer needs a comment of the same game, and words need everything that finds them', async () => {
  await add(OWNER, 'One');
  await add(OWNER, 'An answer', { reply_to: await idOf('One') });
  await expect(add(OWNER, 'x', { reply_to: await idOf('An answer') })).rejects.toThrow(/row-level security/);
  await expect(add(OWNER, 'x', { reply_to: await idOf('One'), game: 'other-game' })).rejects.toThrow(/row-level security/);
  await expect(add(OWNER, 'x', { quote: 'Some words' })).rejects.toThrow(/check constraint/);
  await expect(add(OWNER, 'x', { game: '../secrets' })).rejects.toThrow(/check constraint/);
  await expect(add(OWNER, ' ')).rejects.toThrow(/check constraint/);
});

test('counts the open ones of each game without their answers, and says which game changed', async () => {
  await add(OWNER, 'One');
  await add(EDITOR, 'Two');
  await add(EDITOR, 'An answer', { reply_to: await idOf('One') });
  await add(EDITOR, 'Three', { game: 'other-game' });
  expect(await counts(EDITOR)).toEqual({ 'some-game': 2, 'other-game': 1 });
  await as(OWNER, `update public.portfolio_notes set done = true where body = 'Three'`);
  expect(await counts(OWNER)).toEqual({ 'some-game': 2 });
  expect(await told()).toEqual(['some-game', 'some-game', 'some-game', 'other-game', 'other-game']);
});
