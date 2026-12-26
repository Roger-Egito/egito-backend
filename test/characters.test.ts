/**
 * Wander's characters: each person reaches only their own rows and images, a save only goes
 * over the version it started from, and nobody outside the Alpha group has any.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { freshDb, PLAYER, ROGER, runAs } from './db.ts';

const ALPHA = '00000000-0000-0000-0000-000000000003';
const IMAGE = '00000000-0000-0000-0000-0000000000aa';

let db: PGlite;
let mine: string;
const as = <T>(user: string | null, sql: string, params: unknown[] = []) => runAs<T>(db, user, sql, params);
const create = async (user: string, sheet: object = { about: { name: 'Ana' } }) =>
  (await as<{ id: string }>(user, 'insert into public.characters (sheet) values ($1) returning id', [JSON.stringify(sheet)]))[0].id;
const upload = (user: string, name: string) => as(user, `insert into storage.objects (bucket_id, name) values ('characters', $1)`, [name]);

beforeEach(async () => {
  db = await freshDb();
  await db.query('insert into auth.users (id) values ($1)', [ALPHA]);
  await db.query('update public.profiles set is_alpha = true where id = $1', [ALPHA]);
  mine = await create(ALPHA);
});
afterEach(() => db.close());

describe('a character', () => {
  test('is seen, saved and deleted only by its owner, not even by an admin', async () => {
    expect(await as(ALPHA, 'select id, version from public.characters')).toEqual([{ id: mine, version: 1 }]);
    for (const user of [ROGER, PLAYER]) {
      expect(await as(user, 'select id from public.characters')).toEqual([]);
      expect(await as(user, `update public.characters set sheet = '{}' returning id`)).toEqual([]);
      expect(await as(user, 'delete from public.characters returning id')).toEqual([]);
    }
    await expect(as(null, 'select id from public.characters')).rejects.toThrow(/permission denied/);
    expect(await as(ALPHA, 'delete from public.characters returning id')).toEqual([{ id: mine }]);
  });

  test('comes back exactly as it was saved, with its keys in the same order', async () => {
    const sheet = { zebra: 1, a: { longer: 2, b: 3 } };
    await as(ALPHA, 'update public.characters set sheet = $1', [JSON.stringify(sheet)]);
    const [row] = await as<{ sheet: object }>(ALPHA, 'select sheet from public.characters');
    expect(JSON.stringify(row.sheet)).toBe(JSON.stringify(sheet));
  });

  test('is only saved over the version it was opened with', async () => {
    const save = () => as(ALPHA, `update public.characters set sheet = '{"xp": 60}' where id = $1 and version = 1 returning version`, [mine]);
    expect(await save()).toEqual([{ version: 2 }]);
    expect(await save()).toEqual([]);
  });

  test('is a sheet of a normal size, and its other columns are not for the site to change', async () => {
    await expect(create(ALPHA, { misc: 'a'.repeat(100001) })).rejects.toThrow(/check constraint/);
    await expect(as(ALPHA, `insert into public.characters (sheet) values ('[]')`)).rejects.toThrow(/check constraint/);
    await expect(as(ALPHA, 'update public.characters set version = 9')).rejects.toThrow(/permission denied/);
    await expect(as(ALPHA, 'update public.characters set owner = $1', [PLAYER])).rejects.toThrow(/permission denied/);
    await expect(as(ALPHA, `insert into public.characters (owner, sheet) values ($1, '{}')`, [PLAYER])).rejects.toThrow(/permission denied/);
  });

  test('is only for admins and the Alpha group for now', async () => {
    await create(ROGER);
    await expect(create(PLAYER)).rejects.toThrow(/row-level security/);
    await db.query('update public.profiles set is_alpha = false where id = $1', [ALPHA]);
    expect(await as(ALPHA, 'select id from public.characters')).toEqual([]);
  });

  test('goes away with its account', async () => {
    await db.query('delete from auth.users where id = $1', [ALPHA]);
    expect((await db.query('select id from public.characters')).rows).toEqual([]);
  });
});

describe('an image', () => {
  test('is added to an own character, and seen and removed only by its owner', async () => {
    const name = `${ALPHA}/${mine}/${IMAGE}`;
    await upload(ALPHA, name);
    expect(await as(ALPHA, 'select name from storage.objects')).toEqual([{ name }]);
    for (const user of [ROGER, PLAYER, null]) {
      expect(await as(user, 'select name from storage.objects')).toEqual([]);
      expect(await as(user, 'delete from storage.objects returning name')).toEqual([]);
    }
    expect(await as(ALPHA, 'delete from storage.objects returning name')).toEqual([{ name }]);
  });

  test("can't go in someone else's folder, in someone else's character, or under any other name", async () => {
    const theirs = await create(ROGER);
    for (const name of [`${ROGER}/${theirs}/${IMAGE}`, `${ALPHA}/${theirs}/${IMAGE}`, `${ALPHA}/${IMAGE}/${IMAGE}`, `${ALPHA}/${mine}/a.webp`, `${ALPHA}/${mine}`]) {
      await expect(upload(ALPHA, name), name).rejects.toThrow(/row-level security/);
    }
  });

  test('is never replaced, and the bucket is private and takes only small images', async () => {
    await upload(ALPHA, `${ALPHA}/${mine}/${IMAGE}`);
    expect(await as(ALPHA, `update storage.objects set name = 'x' returning name`)).toEqual([]);
    const { rows } = await db.query('select public, file_size_limit::int as size, allowed_mime_types from storage.buckets where id = $1', ['characters']);
    expect(rows).toEqual([{ public: false, size: 2097152, allowed_mime_types: ['image/webp', 'image/png'] }]);
  });
});
