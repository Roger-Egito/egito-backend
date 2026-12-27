/** A PDF made in the CV editor that replaces one on the site: a change like any other, which knows the CV it was made from. */
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { freshDb } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const GENERAL = 'public/Roger_Egito_CV.pdf';
const DESIGNER = 'public/Roger_Egito_CV_Designer.pdf';
const SHA = 'a'.repeat(40);

let db: PGlite;
let layout: string;
let cv: string;
let other: string;

async function as<T>(user: string | null, sql: string, params: unknown[] = [], role = user ? 'authenticated' : 'service_role') {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [user ?? '']);
  await db.exec(`set role ${role}`);
  const { rows } = await db.query<T>(sql, params);
  await db.exec('reset role');
  return rows;
}
const refused = async (run: () => Promise<unknown>, message: RegExp) => {
  await db.exec('savepoint attempt');
  await expect(run()).rejects.toThrow(message);
  await db.exec('rollback to savepoint attempt');
};
const doc = async (id: string) => (await db.query<{ version: number; content: string; site_path: string | null; site_version: number | null }>('select * from public.cv_documents where id = $1', [id])).rows[0]!;
const add = async (name: string, content: string, layoutId: string | null) =>
  (await as<{ id: string }>(OWNER, 'insert into public.cv_documents (kind, name, content, layout_id) values ($1, $2, $3, $4) returning id', [layoutId ? 'cv' : 'layout', name, content, layoutId]))[0]!.id;
const edit = async (user: string, id: string, body: string) => {
  const { version, content } = await doc(id);
  await as(user, 'select public.cv_push($1, $2, $3, $4, $5)', [id, version, JSON.stringify([[[content.length, body]]]), body, 'x']);
};
/** Asks for the PDF of a CV as it is now to replace the one at `path`. */
const put = async (id: string, path: string, user = ADMIN, version?: number) =>
  as(user, 'select public.cv_put_on_site($1, $2, $3, $4, $5)', [id, path, version ?? (await doc(id)).version, (await doc(layout)).version, SHA]);
interface Row {
  path: string;
  cv_id: string | null;
  cv_version: number | null;
  cv_layout_id: string | null;
  cv_layout_version: number | null;
  updated_by: string;
  updated_at: string;
  is_ready: boolean;
  is_approved: boolean;
}
const board = async () =>
  (await db.query<Row>('select path, base_sha, cv_id, cv_version, cv_layout_id, cv_layout_version, updated_by, updated_at::text, ready_at is not null as is_ready, approved_at is not null as is_approved from public.portfolio_changes order by path')).rows;
const approve = async (path: string) => as(ADMIN, 'select public.portfolio_approve(array[$1], true, array[$2]::timestamptz[])', [path, (await board()).find((row) => row.path === path)!.updated_at]);
/** What the portfolio function does with the changes it read before it committed them. */
const commit = async (rows: Row[]) => {
  for (const row of rows) {
    await as(null, 'select public.cv_published($1, $2, $3, $4, $5)', [row.path, row.cv_id, row.cv_version, row.cv_layout_id, row.cv_layout_version]);
    await as(null, 'delete from public.portfolio_changes where path = $1 and updated_at = $2', [row.path, row.updated_at]);
  }
};

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[OWNER, 'owner'], [ADMIN, 'admin'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
  layout = await add('Shared layout', 'layout 1', null);
  cv = await add('Designer', 'text 1', layout);
  other = await add('General', 'text 1', layout);
});
beforeEach(() => db.exec('begin'));
afterEach(() => db.exec('rollback'));

describe('asking for a PDF to replace one on the site', () => {
  test('puts it in review, with what it was made from', async () => {
    await edit(OWNER, cv, 'text 2');
    await put(cv, DESIGNER);
    expect(await board()).toMatchObject([{ path: DESIGNER, base_sha: SHA, cv_id: cv, cv_version: 2, cv_layout_id: layout, cv_layout_version: 1, updated_by: ADMIN, is_ready: true, is_approved: false }]);
  });

  test("only that asks for it: editing a CV of the site doesn't, and leaves a PDF that's waiting as it is", async () => {
    await put(cv, DESIGNER);
    await approve(DESIGNER);
    const before = await board();
    await edit(ADMIN, cv, 'text 2');
    await edit(ADMIN, layout, 'layout 2');
    expect(await board()).toEqual(before);
    await commit(before);
    await edit(ADMIN, cv, 'text 3');
    expect(await board()).toEqual([]);
  });

  test('again, or with another CV, takes the place of the one waiting and needs a new approval', async () => {
    await put(cv, DESIGNER);
    await approve(DESIGNER);
    expect((await board())[0]!.is_approved).toBe(true);
    await put(other, DESIGNER, OWNER);
    expect(await board()).toMatchObject([{ cv_id: other, updated_by: OWNER, is_ready: true, is_approved: false }]);
  });

  test("a file put straight in the bucket over it isn't that CV's PDF, and needs a new approval", async () => {
    const upload = (sql: string) => as(ADMIN, sql, [DESIGNER]);
    await upload(`insert into storage.objects (bucket_id, name) values ('portfolio-media', $1)`);
    await put(cv, DESIGNER);
    await approve(DESIGNER);
    await upload(`update storage.objects set metadata = '{"eTag": "new"}' where name = $1`);
    expect(await board()).toMatchObject([{ cv_id: null, cv_version: null, cv_layout_id: null, cv_layout_version: null, is_ready: false, is_approved: false }]);
  });

  test('needs versions that are still in the history, and keeps them there', async () => {
    await refused(() => put(cv, DESIGNER, ADMIN, 9), /Someone changed this CV/);
    await refused(() => as(ADMIN, 'select public.cv_put_on_site($1, $2, 1, 9, null)', [cv, DESIGNER]), /Someone changed the layout/);
    await edit(ADMIN, cv, 'text 2');
    await put(cv, DESIGNER);
    await edit(ADMIN, cv, 'text 3');
    const { rows } = await db.query<{ content: string }>('select content from public.cv_versions where document_id = $1 order by number', [cv]);
    expect(rows.map((row) => row.content)).toEqual(['text 1', 'text 2', 'text 3']);
  });

  test('is for Admins and the Owner, with a CV and a PDF of the site', async () => {
    await refused(() => put(cv, GENERAL, EDITOR), /Only an Admin/);
    await refused(() => put(layout, GENERAL), /Only a CV/);
    await refused(() => put(cv, 'src/config/cvs.json'), /violates check constraint/);
    await refused(() => as(ADMIN, 'select public.cv_published($1, $2, 1, null, null)', [GENERAL, cv]), /permission denied/);
    await refused(() => as(ADMIN, 'update public.cv_documents set site_version = 9'), /permission denied/);
    await put(cv, DESIGNER);
    await refused(() => as(ADMIN, 'update public.portfolio_changes set cv_version = 9'), /permission denied/);
  });
});

describe('which CV the site has', () => {
  test('changes when the PDF is published, not when it is asked for or thrown away', async () => {
    await put(cv, DESIGNER);
    expect((await doc(cv)).site_path).toBeNull();
    await commit(await board());
    expect(await doc(cv)).toMatchObject({ site_path: DESIGNER, site_version: 1 });

    await put(other, DESIGNER);
    await as(ADMIN, 'delete from public.portfolio_changes');
    expect((await doc(cv)).site_path).toBe(DESIGNER);

    await put(other, DESIGNER);
    await commit(await board());
    expect([(await doc(cv)).site_path, (await doc(other)).site_path]).toEqual([null, DESIGNER]);
  });

  test('is none for a PDF uploaded by hand, even over one that was waiting', async () => {
    await put(cv, DESIGNER);
    await commit(await board());
    await put(cv, DESIGNER);
    await as(ADMIN, `insert into public.portfolio_changes (path, kind) values ($1, 'file') on conflict (path) do update set kind = excluded.kind`, [DESIGNER]);
    expect(await board()).toMatchObject([{ cv_id: null, cv_version: null, is_ready: false }]);
    await commit(await board());
    expect((await doc(cv)).site_path).toBeNull();
  });

  test('a PDF goes out as it was asked for, even when its CV and layout are gone by then', async () => {
    await put(cv, DESIGNER);
    for (const id of [cv, other, layout]) await as(ADMIN, `update public.cv_documents set status = 'trashed' where id = $1`, [id]);
    for (const id of [cv, other, layout]) await as(ADMIN, 'delete from public.cv_documents where id = $1', [id]);
    expect(await board()).toMatchObject([{ path: DESIGNER, is_ready: true }]);
    await commit(await board());
    expect(await board()).toEqual([]);
  });
});
