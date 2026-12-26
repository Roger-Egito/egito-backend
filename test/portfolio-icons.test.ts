/** Members' icons and the list of what's stored: each changes only their own icon, and only Admins see the files. */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, expect, test } from 'vitest';
import { freshDb, PLAYER, runAs } from './db.ts';

const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const ICON = `data:image/webp;base64,${'A'.repeat(400)}==`;

let db: PGlite;
const setIcon = (user: string | null, icon: string | null) => runAs(db, user, 'select public.portfolio_set_icon($1)', [icon]);
const icons = async () => (await db.query<{ role: string; icon: string | null }>('select role, icon from public.portfolio_members order by role')).rows;

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[ADMIN, 'admin'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
});

test('a member sets and removes only their own icon', async () => {
  const heard = async () => (await db.query('select event from realtime.messages where topic = $1', ['cvs'])).rows;
  const before = (await heard()).length;
  await setIcon(EDITOR, ICON);
  expect(await icons()).toEqual([{ role: 'admin', icon: null }, { role: 'editor', icon: ICON }]);
  expect((await heard()).slice(before)).toEqual([{ event: 'changed' }]);
  await setIcon(EDITOR, null);
  expect((await icons()).every(({ icon }) => icon === null)).toBe(true);
  await expect(setIcon(PLAYER, ICON)).rejects.toThrow(/Only a member/);
  await expect(setIcon(null, ICON)).rejects.toThrow(/permission denied/);
  await expect(runAs(db, ADMIN, 'update public.portfolio_members set icon = $1', [ICON])).rejects.toThrow(/permission denied/);
});

test('an icon is a small WebP and nothing else', async () => {
  for (const wrong of ['https://example.com/me.webp', 'data:image/svg+xml;base64,AAAA', 'data:text/html;base64,AAAA', `${ICON}" onerror="x`, `data:image/webp;base64,${'A'.repeat(60000)}`])
    await expect(setIcon(EDITOR, wrong)).rejects.toThrow(/check constraint/);
});

test('only Admins see what is stored, in every bucket and in the CVs', async () => {
  await db.query(`insert into storage.objects (bucket_id, name, metadata) values ('cv-files', 'a/sent.pdf', '{"size": 1200}'), ('alpha', 'content.json', null)`);
  await db.query(`insert into public.cv_documents (kind, name, content) values ('layout', 'One page', 'text')`);
  const [row] = await runAs<{ portfolio_storage: { files: unknown[]; cvs: { name: string; size: number }[]; database: number } }>(db, ADMIN, 'select public.portfolio_storage()');
  const stored = row!.portfolio_storage;
  expect(stored.files).toHaveLength(2);
  expect(stored.files).toEqual(expect.arrayContaining([{ bucket: 'cv-files', name: 'a/sent.pdf', size: 1200 }, { bucket: 'alpha', name: 'content.json', size: 0 }]));
  expect(stored.cvs).toEqual([expect.objectContaining({ name: 'One page', size: expect.any(Number) })]);
  expect(stored.cvs[0]!.size).toBeGreaterThan(0);
  expect(stored.database).toBeGreaterThan(0);
  await expect(runAs(db, EDITOR, 'select public.portfolio_storage()')).rejects.toThrow(/Only the Owner and Admins/);
  await expect(runAs(db, PLAYER, 'select public.portfolio_storage()')).rejects.toThrow(/Only the Owner and Admins/);
});
