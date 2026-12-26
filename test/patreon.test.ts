/**
 * The Patreon migration: who can read the patreon snapshot in Storage, and that nobody
 * can make themselves a patron or write the snapshot through the API.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { freshDb, PLAYER, ROGER, runAs } from './db.ts';

const PATRON = '00000000-0000-0000-0000-000000000004';
const ALPHA = '00000000-0000-0000-0000-000000000005';

let db: PGlite;
beforeEach(async () => {
  db = await freshDb();
  await db.query(`insert into auth.users (id, raw_user_meta_data) values ($1, '{"name": "Patrono"}'), ($2, '{"name": "Alfa"}')`, [PATRON, ALPHA]);
  await db.query('update public.profiles set is_patron = true where id = $1', [PATRON]);
  await db.query('update public.profiles set is_alpha = true where id = $1', [ALPHA]);
  // What the snapshot workflow uploads with the secret key (it bypasses RLS, like the
  // table owner here).
  await db.query(`insert into storage.objects (bucket_id, name) values ('patreon', 'rules-0.1.0-beta.json'), ('alpha', 'rules-0.1.0-beta.json')`);
});
afterEach(() => db.close());

const as = <T>(user: string | null, sql: string, params: unknown[] = []) => runAs<T>(db, user, sql, params);
const files = (user: string | null) => as<{ bucket_id: string }>(user, 'select bucket_id from storage.objects order by bucket_id');

describe('patreon content', () => {
  test('the patreon bucket is private and takes only JSON', async () => {
    const { rows } = await db.query('select public, allowed_mime_types from storage.buckets where id = $1', ['patreon']);
    expect(rows).toEqual([{ public: false, allowed_mime_types: ['application/json'] }]);
  });

  test('nobody is a patron until Roger marks them', async () => {
    const { rows } = await db.query<{ id: string }>('select id from public.profiles where is_patron');
    expect(rows).toEqual([{ id: PATRON }]);
  });

  test('a patron reads the patreon snapshot and not the alpha one', async () => {
    expect(await files(PATRON)).toEqual([{ bucket_id: 'patreon' }]);
  });

  test('an Alpha member reads the alpha snapshot, which already has the patreon rows', async () => {
    expect(await files(ALPHA)).toEqual([{ bucket_id: 'alpha' }]);
  });

  test('an admin reads both', async () => {
    expect(await files(ROGER)).toEqual([{ bucket_id: 'alpha' }, { bucket_id: 'patreon' }]);
  });

  test("a player who isn't a patron, or someone not signed in, sees neither", async () => {
    expect(await files(PLAYER)).toEqual([]);
    expect(await files(null)).toEqual([]);
  });

  test('a patron can see their own flag, which the app needs to know what to load', async () => {
    expect(await as(PATRON, 'select is_patron from public.profiles')).toEqual([{ is_patron: true }]);
  });

  test('nobody can make themselves a patron', async () => {
    await expect(as(PLAYER, 'update public.profiles set is_patron = true where id = $1', [PLAYER])).rejects.toThrow(/permission denied/);
  });

  test('not even a patron or an admin can write the snapshot through the API', async () => {
    for (const user of [PATRON, ROGER]) {
      await expect(as(user, `insert into storage.objects (bucket_id, name) values ('patreon', 'fake.json')`)).rejects.toThrow(/row-level security/);
      await as(user, `delete from storage.objects where bucket_id = 'patreon'`);
    }
    const { rows } = await db.query('select name from storage.objects where bucket_id = $1', ['patreon']);
    expect(rows).toEqual([{ name: 'rules-0.1.0-beta.json' }]);
  });
});
