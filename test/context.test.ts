/**
 * The career context migration: Admins read and propose, only the Owner approves and never
 * through a connected app, nobody else sees any of it, and an app connected to someone's
 * account reaches nothing else in the project.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { freshDb, PLAYER, ROGER } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const MODERATOR = '00000000-0000-0000-0000-00000000000c';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const TABLES = ['context_files', 'context_versions', 'context_proposals'];
const FILE = '_Career/profile.md';

let db: PGlite;

/** Runs SQL as someone, in the panel or through an app connected to their account. */
async function as<T>(user: string | null, sql: string, params: unknown[] = [], app = false) {
  const claims = user ? JSON.stringify({ sub: user, role: 'authenticated', ...(app ? { client_id: 'claude' } : {}) }) : '';
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)`, [user ?? '', claims]);
  await db.exec(`set role ${user ? 'authenticated' : 'anon'}`);
  const { rows } = await db.query<T>(sql, params);
  await db.exec('reset role');
  return rows;
}
const throughApp = <T>(user: string, sql: string, params: unknown[] = []) => as<T>(user, sql, params, true);

type Proposed = { id: string; revision: number };
const propose = async (user: string, path: string, base: number, body: string | null, { seen = 0, app = false, why = 'Because' } = {}) =>
  (await as<{ context_propose: Proposed }>(user, 'select public.context_propose($1, $2, $3, $4, $5)', [path, base, body, why, seen], app))[0]!.context_propose;
const approve = (user: string, { id, revision }: Proposed, app = false) => as(user, 'select public.context_approve($1, $2)', [id, revision], app);
const goLive = (user: string, { id, revision }: Proposed, app = false) => as(user, 'select public.context_go_live($1, $2)', [id, revision], app);
const publish = (user: string, { id, revision }: Proposed, app = false) => as(user, 'select public.context_publish($1, $2)', [id, revision], app);
/** Every step, one after the other. */
const release = async (change: Proposed) => {
  for (const step of [approve, goLive, publish]) await step(OWNER, change);
};
const file = async (path = FILE) => (await db.query<{ content: string; version: number; updated_by: string }>('select content, version, updated_by from public.context_files where path = $1', [path])).rows[0];
const proposal = async (id: string) => (await db.query<Record<string, unknown>>('select * from public.context_proposals where id = $1', [id])).rows[0]!;

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[OWNER, 'owner'], [ADMIN, 'admin'], [MODERATOR, 'moderator'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, `${role}@example.com`]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
  await release(await propose(OWNER, FILE, 0, 'text 1'));
});
beforeEach(() => db.exec('begin'));
afterEach(() => db.exec('rollback'));

/** Runs something that should fail without ending the test's transaction. */
const refused = async (run: () => Promise<unknown>, message: RegExp) => {
  await db.exec('savepoint attempt');
  await expect(run()).rejects.toThrow(message);
  await db.exec('rollback to savepoint attempt');
};

describe('who can see and propose', () => {
  test.each([['moderator', MODERATOR], ['editor', EDITOR], ['signed in with no role', PLAYER], ["Wander's admin", ROGER]])('%s gets nothing', async (_name, user) => {
    const waiting = await propose(ADMIN, FILE, 1, 'text 2');
    for (const app of [false, true]) {
      for (const table of TABLES) expect(await as(user, `select * from public.${table}`, [], app)).toEqual([]);
      await refused(() => propose(user, FILE, 1, 'x', { seen: 1, app }), /Only an Admin/);
      await refused(() => as(user, 'select public.context_withdraw($1)', [waiting.id], app), /no waiting proposal/);
      await refused(() => approve(user, waiting, app), /Only the Owner/);
    }
  });

  test('a visitor who is not signed in is refused', async () => {
    for (const table of TABLES) await refused(() => as(null, `select * from public.${table}`), /permission denied/);
    await refused(() => as(null, `select public.context_propose('a.md', 0, 'x', 'y')`), /permission denied/);
  });

  test.each([['owner', OWNER, false], ['admin', ADMIN, false], ["owner's Claude", OWNER, true], ["admin's Claude", ADMIN, true]])('the %s reads and proposes', async (_name, user, app) => {
    expect(await as(user, 'select path, content from public.context_files', [], app)).toEqual([{ path: FILE, content: 'text 1' }]);
    const { id } = await propose(user, FILE, 1, 'text 2', { app });
    expect(await proposal(id)).toMatchObject({ author: user, through_app: app, status: 'pending', base_version: 1 });
    expect((await file())!.content).toBe('text 1');
    await as(user, 'select public.context_withdraw($1)', [id], app);
    expect((await proposal(id)).status).toBe('withdrawn');
  });

  test('nobody writes to the tables directly', async () => {
    for (const table of TABLES) {
      await refused(() => as(OWNER, `delete from public.${table}`), /permission denied/);
      await refused(() => as(OWNER, `update public.${table} set content = 'x'`), /permission denied/);
    }
    await refused(() => as(OWNER, `insert into public.context_files (path, content, version) values ('a.md', 'x', 1)`), /permission denied/);
    await refused(() => as(OWNER, 'select public.context_deciding(gen_random_uuid(), 1)'), /permission denied/);
  });
});

describe('approving and publishing', () => {
  test('only the Owner can, and never through a connected app', async () => {
    const waiting = await propose(ADMIN, FILE, 1, 'text 2');
    await refused(() => approve(ADMIN, waiting), /Only the Owner/);
    await refused(() => approve(OWNER, waiting, true), /Only the Owner/);
    await refused(() => throughApp(OWNER, 'select public.context_decline($1, 1)', [waiting.id]), /Only the Owner/);
    await refused(() => goLive(OWNER, waiting), /isn't approved anymore/);
    await approve(OWNER, waiting);
    await refused(() => publish(OWNER, waiting), /isn't in Going live/);
    await refused(() => goLive(ADMIN, waiting), /Only the Owner/);
    await goLive(OWNER, waiting);
    await refused(() => publish(OWNER, waiting, true), /Only the Owner/);
    // The file is what it was until the last step.
    expect((await file())!.content).toBe('text 1');
    await publish(OWNER, waiting);
    expect(await file()).toEqual({ content: 'text 2', version: 2, updated_by: ADMIN });
    const { rows } = await db.query('select version, content, author, approved_by from public.context_versions where path = $1 order by version', [FILE]);
    expect(rows).toEqual([
      { version: 1, content: 'text 1', author: OWNER, approved_by: OWNER },
      { version: 2, content: 'text 2', author: ADMIN, approved_by: OWNER },
    ]);
    await refused(() => approve(OWNER, waiting), /isn't waiting/);
  });

  test('covers only the text the Owner was looking at', async () => {
    const first = await propose(ADMIN, FILE, 1, 'text 2');
    await propose(ADMIN, FILE, 1, 'text 3', { seen: 1 });
    await refused(() => approve(OWNER, first), /changed meanwhile/);
  });

  test('an edit, a send back and Unapprove take the approval off', async () => {
    let waiting = await propose(ADMIN, FILE, 1, 'text 2');
    await approve(OWNER, waiting);
    await goLive(OWNER, waiting);
    waiting = await propose(ADMIN, FILE, 1, 'text 3', { seen: 1, app: true });
    expect(await proposal(waiting.id)).toMatchObject({ approved_at: null, going_live_at: null });
    await approve(OWNER, waiting);
    await as(OWNER, 'select public.context_unapprove($1, $2)', [waiting.id, waiting.revision]);
    expect(await proposal(waiting.id)).toMatchObject({ status: 'pending', approved_at: null, returned_at: null });
    await approve(OWNER, waiting);
    await as(OWNER, `select public.context_send_back($1, $2, 'Shorter')`, [waiting.id, waiting.revision]);
    expect(await proposal(waiting.id)).toMatchObject({ approved_at: null, return_note: 'Shorter' });
  });

  test('a declined proposal keeps its reason and changes nothing', async () => {
    const { id } = await propose(ADMIN, FILE, 1, 'text 2');
    await as(OWNER, 'select public.context_decline($1, 1, $2)', [id, ' Not true ']);
    expect(await proposal(id)).toMatchObject({ status: 'declined', answer: 'Not true', decided_by: OWNER });
    expect((await file())!.content).toBe('text 1');
  });

  test('a deleted file keeps its history, and a new one there continues it', async () => {
    await release(await propose(ADMIN, FILE, 1, null));
    expect(await file()).toBeUndefined();
    await release(await propose(ADMIN, FILE, 0, 'back'));
    expect(await file()).toMatchObject({ content: 'back', version: 3 });
    const { rows } = await db.query('select content from public.context_versions where path = $1 order by version', [FILE]);
    expect(rows).toEqual([{ content: 'text 1' }, { content: null }, { content: 'back' }]);
  });
});

describe('sending back', () => {
  const sendBack = (user: string, { id, revision }: Proposed, note = 'Shorter', app = false) => as(user, 'select public.context_send_back($1, $2, $3)', [id, revision, note], app);

  test('is for the Owner in person, on the text they read, and keeps the proposal waiting', async () => {
    const waiting = await propose(ADMIN, FILE, 1, 'text 2', { app: true });
    await refused(() => sendBack(ADMIN, waiting), /./);
    await refused(() => sendBack(OWNER, waiting, 'Shorter', true), /./);
    await refused(() => sendBack(OWNER, { ...waiting, revision: 9 }), /./);
    await sendBack(OWNER, waiting);
    expect(await proposal(waiting.id)).toMatchObject({ status: 'pending', return_note: 'Shorter', returned_by: OWNER });
  });

  test('ends with an edit, or when its author or the Owner says it is ready', async () => {
    const waiting = await propose(ADMIN, FILE, 1, 'text 2');
    await sendBack(OWNER, waiting);
    const edited = await propose(ADMIN, FILE, 1, 'text 3', { seen: waiting.revision, app: true });
    expect(await proposal(waiting.id)).toMatchObject({ returned_at: null, return_note: null, content: 'text 3' });
    await sendBack(OWNER, edited);
    await refused(() => as(MODERATOR, 'select public.context_ready($1)', [waiting.id]), /./);
    await refused(() => as(ADMIN, 'select public.context_ready($1)', [waiting.id], true), /Only a person/);
    await as(ADMIN, 'select public.context_ready($1)', [waiting.id]);
    expect(await proposal(waiting.id)).toMatchObject({ returned_at: null, status: 'pending' });
    await release(edited);
    expect((await file())!.content).toBe('text 3');
  });
});

describe('proposing', () => {
  test('builds on the waiting proposal, and never over one that was not read', async () => {
    await propose(ADMIN, FILE, 1, 'hers', { why: 'New date' });
    await refused(() => propose(OWNER, FILE, 1, 'mine'), /waiting on this file changed/);
    const { id, revision } = await propose(OWNER, FILE, 1, 'both', { seen: 1, app: true, why: 'New title' });
    expect(revision).toBe(2);
    expect(await proposal(id)).toMatchObject({ content: 'both', note: 'New date\nNew title', author: OWNER, through_app: true });
  });

  test('refuses an old version, no change, and a file that is not there', async () => {
    await refused(() => propose(ADMIN, FILE, 0, 'x'), /changed since it was read/);
    await refused(() => propose(ADMIN, FILE, 1, 'text 1'), /changes nothing/);
    await refused(() => propose(ADMIN, 'new.md', 1, 'x'), /changed since it was read/);
    await propose(ADMIN, 'new.md', 0, 'x');
    await refused(() => propose(ADMIN, 'new.md', 0, null, { seen: 1 }), /withdraw/);
  });

  test.each(['../secret.md', '/etc/a.md', 'a//b.md', 'notes.txt', '.hidden.md', 'a/.git/b.md', ''])('refuses the path "%s"', async (path) => {
    await refused(() => propose(ADMIN, path, 0, 'x'), /A file is a path like/);
  });

  test('only its author or the Owner takes a proposal back', async () => {
    const { id } = await propose(OWNER, FILE, 1, 'text 2');
    await refused(() => as(ADMIN, 'select public.context_withdraw($1)', [id]), /no waiting proposal of yours/);
  });
});

describe('an app connected to the Owner', () => {
  /** What the Data API does with a request: the check first, then the request. */
  const request = async (path: string, app: boolean, user: string | null = OWNER) => {
    await db.query(`select set_config('request.path', $1, false)`, [path]);
    return as(user, 'select public.check_connected_app()', [], app);
  };

  test('reaches the career context, the edits it was asked for and nothing else in the Data API', async () => {
    const calls = ['context_propose', 'context_withdraw', 'claude_open', 'claude_file', 'claude_list', 'claude_read', 'claude_save', 'claude_answer', 'claude_change', 'claude_create', 'claude_post', 'claude_check', 'claude_finish', 'claude_begin', 'claude_ask_ok', 'claude_jobs', 'claude_start', 'claude_past_answers', 'claude_sources', 'claude_fit', 'claude_answers', 'claude_save_answers', 'claude_texts', 'claude_media', 'claude_picture', 'claude_media_delete', 'claude_background', 'claude_view', 'claude_pdf', 'claude_pdf_ask', 'claude_job_find', 'claude_job_add', 'claude_job_status', 'claude_unrated', 'claude_rate_jobs', 'claude_application', 'claude_say', 'claude_to_learn', 'claude_drafts', 'claude_learned', 'claude_lessons', 'claude_job_edit', 'claude_reasons', 'claude_reasons_learned'];
    for (const path of ['/context_files', '/context_versions', '/context_proposals', '/context_notes', ...calls.map((name) => `/rpc/${name}`)]) await request(path, true);
    const { rows } = await db.query<{ path: string }>(`
      select '/' || c.relname as path from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v') and c.relname not like 'context\\_%'
      union all select '/rpc/' || p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname <> all ($1)`, [calls]);
    expect(rows.length).toBeGreaterThan(20);
    for (const { path } of [...rows, { path: '/' }, { path: '' }, { path: '/context_files/../profiles' }, { path: '/rpc/graphql' }]) {
      await refused(() => request(path, true), /connected_app/);
    }
  });

  test('a normal sign-in and a visitor pass the check everywhere', async () => {
    for (const path of ['/profiles', '/rpc/portfolio_set_role', '/']) {
      await request(path, false);
      await request(path, false, null);
    }
    await db.exec(`select set_config('request.jwt.claims', '{"role": "service_role"}', false)`);
    await db.exec('set role service_role; select public.check_connected_app(); reset role;');
  });

  test('the Data API is set to run the check', async () => {
    const { rows } = await db.query(`select rolconfig from pg_roles where rolname = 'authenticator'`);
    expect(rows).toEqual([{ rolconfig: ['pgrst.db_pre_request=public.check_connected_app'] }]);
  });

  test('gets no files and no channels', async () => {
    await db.exec(`insert into storage.objects (bucket_id, name) values ('portfolio-media', 'src/assets/banner.webp')`);
    expect(await as(OWNER, 'select name from storage.objects')).toHaveLength(1);
    expect(await throughApp(OWNER, 'select name from storage.objects')).toEqual([]);
    await refused(() => throughApp(OWNER, `insert into storage.objects (bucket_id, name) values ('portfolio-media', 'src/config/theme.json')`), /row-level security/);

    await db.exec(`select set_config('realtime.topic', 'cvs', false); insert into realtime.messages (topic, extension) values ('cvs', 'broadcast');`);
    expect((await as(OWNER, 'select topic from realtime.messages')).length).toBeGreaterThan(0);
    expect(await throughApp(OWNER, 'select topic from realtime.messages')).toEqual([]);
  });
});
