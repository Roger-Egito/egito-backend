/** Edits to a CV's code on the review board: their cards come and go by themselves, and approving is the last step. */
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { freshDb } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';

let db: PGlite;
let layout: string;
let cv: string;

async function as<T>(user: string, sql: string, params: unknown[] = []) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [user]);
  await db.exec('set role authenticated');
  const { rows } = await db.query<T>(sql, params);
  await db.exec('reset role');
  return rows;
}
const refused = async (run: () => Promise<unknown>, message: RegExp) => {
  await db.exec('savepoint attempt');
  await expect(run()).rejects.toThrow(message);
  await db.exec('rollback to savepoint attempt');
};
const doc = async (id: string) => (await db.query<{ version: number; content: string; approved_version: number }>('select * from public.cv_documents where id = $1', [id])).rows[0]!;
const add = async (name: string, content: string, layoutId: string | null) =>
  (await as<{ id: string }>(OWNER, 'insert into public.cv_documents (kind, name, content, layout_id) values ($1, $2, $3, $4) returning id', [layoutId ? 'cv' : 'layout', name, content, layoutId]))[0]!.id;
const edit = async (user: string, id: string, body: string) => {
  const { version, content } = await doc(id);
  await as(user, 'select public.cv_push($1, $2, $3, $4, $5)', [id, version, JSON.stringify([[[content.length, body]]]), body, 'x']);
};
interface Card {
  document_id: string;
  name: string;
  kind: string;
  version: number;
  updated_by: string;
  ready_at: string | null;
  review_note: string | null;
  noted_by: string | null;
}
const cards = async (user = ADMIN) => (await as<{ cards: Card[] }>(user, 'select public.cv_waiting() as cards'))[0]!.cards;
const names = async () => (await cards()).map((card) => card.name);
const ready = (id: string, is = true, user = ADMIN) => as(user, 'select public.cv_set_ready($1, $2)', [id, is]);
const approve = (id: string, seen: number, user = ADMIN) => as(user, 'select public.cv_approve($1, $2)', [id, seen]);
const versions = async (id: string) => (await db.query<{ content: string }>('select content from public.cv_versions where document_id = $1 order by number', [id])).rows.map((row) => row.content);

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[OWNER, 'owner'], [ADMIN, 'admin'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
  layout = await add('Shared layout', 'layout 1', null);
  cv = await add('Designer', 'text 1', layout);
});
beforeEach(() => db.exec('begin'));
afterEach(() => db.exec('rollback'));

describe('an edit', () => {
  test('puts a card on the board for that CV or layout alone, and never among the changes that get committed', async () => {
    expect(await cards()).toEqual([]);
    await edit(OWNER, cv, 'text 2');
    expect(await cards()).toMatchObject([{ document_id: cv, name: 'Designer', kind: 'cv', version: 2, updated_by: OWNER, ready_at: null }]);
    await edit(ADMIN, layout, 'layout 2');
    expect(await names()).toEqual(['Designer', 'Shared layout']);
    expect((await db.query('select 1 from public.portfolio_changes')).rows).toEqual([]);
  });

  test('takes the card off once the code is what was approved', async () => {
    await edit(ADMIN, cv, 'text 2');
    await edit(ADMIN, cv, 'text 1');
    expect(await cards()).toEqual([]);
    expect((await doc(cv)).version).toBe(3);
  });

  test("to a job's CV is left out, since a job is reviewed as a whole", async () => {
    await edit(ADMIN, cv, 'text 2');
    await db.query('update public.cv_documents set for_job = true where id = $1', [cv]);
    expect(await cards()).toEqual([]);
    await edit(ADMIN, cv, 'text 3');
    expect(await cards()).toEqual([]);
    // Copied to be used elsewhere, it's a CV like any other.
    const copy = await add('Copy', 'text 3', layout);
    await edit(ADMIN, copy, 'text 4');
    expect(await names()).toEqual(['Copy']);
  });

  test('of its files counts too', async () => {
    await as(ADMIN, 'select public.cv_put_file($1, $2, $3, 10)', [cv, 'photo.png', `${cv}/files/11111111-1111-1111-1111-111111111111`]);
    expect(await names()).toEqual(['Designer']);
    await as(ADMIN, 'select public.cv_remove_file(id) from public.cv_files');
    expect(await cards()).toEqual([]);
  });

  test("isn't its name, folder or tags, and a new CV starts from the text it was made with", async () => {
    await as(ADMIN, `update public.cv_documents set name = 'Level designer', tags = '{unity}' where id = $1`, [cv]);
    const copy = await add('Copy', 'text 1', layout);
    expect(await cards()).toEqual([]);
    await edit(ADMIN, copy, 'text for Moon Farm');
    expect(await names()).toEqual(['Copy']);
    expect(await versions(copy)).toEqual(['text 1', 'text for Moon Farm']);
  });

  test('is announced to the open boards without saying whose, and not again with every letter', async () => {
    await db.exec('delete from realtime.messages');
    const told = async () => (await db.query<{ payload: unknown }>(`select payload from realtime.messages where topic = 'posts'`)).rows.map((row) => row.payload);
    await edit(ADMIN, cv, 'text 2');
    await edit(ADMIN, cv, 'text 23');
    await edit(OWNER, cv, 'text 234');
    expect(await told()).toEqual([{}]);
    // A minute later the card says who edits it now.
    await db.exec(`alter table public.cv_edits disable trigger user; update public.cv_edits set updated_at = updated_at - interval '2 minutes'; alter table public.cv_edits enable trigger user`);
    await edit(OWNER, cv, 'text 2345');
    expect(await told()).toEqual([{}, {}]);
    expect(await cards()).toMatchObject([{ updated_by: OWNER, version: 5 }]);
  });
});

describe('the review', () => {
  test('approves the version that was read, which is the last step', async () => {
    await edit(OWNER, cv, 'text 2');
    await ready(cv);
    expect(await cards()).toMatchObject([{ version: 2, updated_by: OWNER, ready_at: expect.any(String) }]);
    await refused(() => approve(cv, 1), /Someone changed Designer while you were reading it/);
    await approve(cv, 2);
    expect(await cards()).toEqual([]);
    expect((await doc(cv)).approved_version).toBe(2);
    await refused(() => approve(cv, 2), /no edits waiting/);

    // The next edit is compared with it, and it stays in the history.
    await edit(ADMIN, cv, 'text 3');
    expect(await names()).toEqual(['Designer']);
    await edit(ADMIN, cv, 'text 2');
    expect(await cards()).toEqual([]);
    expect(await versions(cv)).toContain('text 2');
  });

  test('starts over when someone edits it after it was marked ready', async () => {
    await edit(OWNER, cv, 'text 2');
    await ready(cv);
    await edit(ADMIN, cv, 'text 3');
    expect(await cards()).toMatchObject([{ version: 3, updated_by: ADMIN, ready_at: null }]);
    await ready(cv);
    await ready(cv, false);
    expect(await cards()).toMatchObject([{ ready_at: null }]);
  });

  test('sends it back with a note that stays until it is ready again', async () => {
    await edit(OWNER, cv, 'text 2');
    await ready(cv);
    await as(ADMIN, 'select public.cv_send_back($1, $2)', [cv, ' Shorter, please ']);
    await edit(OWNER, cv, 'text');
    expect(await cards()).toMatchObject([{ ready_at: null, review_note: 'Shorter, please', noted_by: ADMIN }]);
    await ready(cv, true, OWNER);
    expect(await cards()).toMatchObject([{ review_note: null, noted_by: null }]);
  });

  test("is over for a CV that was sent, and waits for one that's in the trash", async () => {
    await edit(ADMIN, cv, 'text 2');
    const status = (to: string) => as(ADMIN, 'update public.cv_documents set status = $2 where id = $1', [cv, to]);
    await status('trashed');
    expect(await cards()).toEqual([]);
    await status('active');
    expect(await cards()).toMatchObject([{ name: 'Designer', version: 2 }]);
    await as(ADMIN, `select public.cv_freeze($1, 2, 'Star Studio')`, [cv]);
    expect(await cards()).toEqual([]);
  });

  test('is for Admins and the Owner', async () => {
    await edit(ADMIN, cv, 'text 2');
    expect(await cards(EDITOR)).toEqual([]);
    for (const step of [() => ready(cv, true, EDITOR), () => approve(cv, 2, EDITOR), () => as(EDITOR, `select public.cv_send_back($1, '')`, [cv])]) await refused(step, /Only an Admin/);
    await refused(() => as(ADMIN, 'delete from public.cv_edits'), /permission denied/);
    await refused(() => as(ADMIN, 'update public.cv_documents set approved_version = 9'), /permission denied/);
  });
});
