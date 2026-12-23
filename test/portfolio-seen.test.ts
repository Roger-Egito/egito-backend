/** Who's online: each member reports only themselves, and only members can ask. */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, expect, test } from 'vitest';
import { freshDb, PLAYER, runAs } from './db.ts';

const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';

let db: PGlite;
const seen = (user: string | null) => runAs(db, user, 'select public.portfolio_seen()');
const presence = async (user: string | null, target: string) =>
  (await runAs<{ found: { online: boolean; seen_at: string | null } | null }>(db, user, 'select public.portfolio_presence($1) as found', [target]))[0]!.found;

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[ADMIN, 'admin'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
});

test('a member is online while their panel reports, and offline two minutes later', async () => {
  expect(await presence(EDITOR, ADMIN)).toEqual({ online: false, seen_at: null });
  await seen(ADMIN);
  expect(await presence(EDITOR, ADMIN)).toEqual({ online: true, seen_at: expect.any(String) });
  expect(await presence(ADMIN, EDITOR)).toEqual({ online: false, seen_at: null });
  await db.query(`update public.portfolio_members set seen_at = now() - interval '3 minutes' where user_id = $1`, [ADMIN]);
  expect(await presence(EDITOR, ADMIN)).toEqual({ online: false, seen_at: expect.any(String) });
});

test('nobody else learns who is online, or changes it', async () => {
  await seen(PLAYER);
  expect(await presence(PLAYER, ADMIN)).toBeNull();
  await expect(presence(null, ADMIN)).rejects.toThrow(/permission denied/);
  await expect(seen(null)).rejects.toThrow(/permission denied/);
  await expect(runAs(db, EDITOR, 'update public.portfolio_members set seen_at = now()')).rejects.toThrow(/permission denied/);
});
