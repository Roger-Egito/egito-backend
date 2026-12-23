/** The number of comments beside each CV in the lists. */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, expect, test } from 'vitest';
import { freshDb, PLAYER, runAs } from './db.ts';

const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';

let db: PGlite;
let cv: string;
const counts = async (user: string | null) => (await runAs<{ found: Record<string, number> }>(db, user, 'select public.cv_note_counts() as found'))[0]!.found;
const add = (body: string, replyTo: string | null = null) => runAs(db, ADMIN, 'select public.cv_add_note($1, $2, $3)', [cv, body, replyTo]);
const idOf = async (body: string) => (await db.query<{ id: string }>('select id from public.cv_notes where body = $1', [body])).rows[0]!.id;
/** How many times the library was told since the last time this was asked. */
const told = async () => (await db.query(`delete from realtime.messages where topic = 'cvs' and event = 'changed' returning id`)).rows.length;

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[ADMIN, 'admin'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
  cv = (await runAs<{ id: string }>(db, ADMIN, `insert into public.cv_documents (kind, name, content) values ('cv', 'Test', 'Some text') returning id`))[0]!.id;
  await told();
});

test('counts open comments without their answers, and tells the library when that changes', async () => {
  expect(await counts(ADMIN)).toEqual({});
  await add('One');
  await add('Two');
  await add('An answer', await idOf('One'));
  expect(await counts(ADMIN)).toEqual({ [cv]: 2 });
  expect(await told()).toBe(3);

  await runAs(db, ADMIN, 'update public.cv_notes set body = $1 where body = $2', ['Two, edited', 'Two']);
  expect(await told()).toBe(0);
  await runAs(db, ADMIN, `update public.cv_notes set done = true where body = 'One'`);
  expect(await counts(ADMIN)).toEqual({ [cv]: 1 });
  expect(await told()).toBe(1);
  await runAs(db, ADMIN, `delete from public.cv_notes where body = 'Two, edited'`);
  expect(await counts(ADMIN)).toEqual({});
  expect(await told()).toBe(1);
});

test('only the Owner and Admins learn how many there are', async () => {
  await add('Three');
  expect(await counts(EDITOR)).toEqual({});
  expect(await counts(PLAYER)).toEqual({});
  await expect(counts(null)).rejects.toThrow(/permission denied/);
});
