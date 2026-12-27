/**
 * The portfolio migration: roles and who manages whom, access requests, which role may
 * save which file, the media bucket, and that Wander's admin flag grants nothing here.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { freshDb, PLAYER, ROGER, runAs, runAsService } from './db.ts';

// ROGER from db.ts is Wander's admin (profiles.is_admin) and has no portfolio role here.
const WANDER_ADMIN = ROGER;
const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const MODERATOR = '00000000-0000-0000-0000-00000000000c';
const EDITOR = '00000000-0000-0000-0000-00000000000d';
const ADMIN_2 = '00000000-0000-0000-0000-00000000000e';
// Signed in, no role. PLAYER from db.ts is another one.
const VISITOR = '00000000-0000-0000-0000-00000000000f';

const MEMBERS = { [OWNER]: 'owner', [ADMIN]: 'admin', [MODERATOR]: 'moderator', [EDITOR]: 'editor', [ADMIN_2]: 'admin' };

let db: PGlite;
beforeEach(async () => {
  db = await freshDb();
  for (const [id, name] of [[OWNER, 'Owner'], [ADMIN, 'Ana'], [MODERATOR, 'Mo'], [EDITOR, 'Ed'], [ADMIN_2, 'Bia'], [VISITOR, 'Vi']]) {
    await db.query(`insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, jsonb_build_object('name', $3::text))`, [id, `${name.toLowerCase()}@example.com`, name]);
  }
  // What the owner row by hand in the SQL editor does, here for every role.
  for (const [id, role] of Object.entries(MEMBERS)) {
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
});
afterEach(() => db.close());

const as = <T>(user: string | null, sql: string, params: unknown[] = []) => runAs<T>(db, user, sql, params);
const roleOf = async (user: string) =>
  (await db.query<{ role: string }>('select role from public.portfolio_members where user_id = $1', [user])).rows[0]?.role ?? null;
const setRole = (caller: string | null, target: string, role: string | null) => as(caller, 'select public.portfolio_set_role($1, $2)', [target, role]);
const save = (user: string, path: string, kind = 'text', content: string | null = '{}') =>
  as(user, 'insert into public.portfolio_changes (path, kind, content) values ($1, $2, $3)', [path, kind, content]);
const upload = (user: string, name: string) => as(user, `insert into storage.objects (bucket_id, name) values ('portfolio-media', $1)`, [name]);

const GAME_PATHS: [string, string][] = [
  ['src/content/games/order.json', 'text'],
  ['src/content/games/cursed-blight.mdx', 'text'],
  ['src/content/games/cursed-blight.webp', 'file'],
  ['src/content/games/cursed-blight.mp4', 'file'],
  ['src/content/games/cursed-blight/chest.webp', 'file'],
  ['src/content/games/survival-sandbox/gameplay.mp4', 'file'],
];
const SETTINGS_PATHS: [string, string][] = [
  ['src/config/theme.json', 'text'],
  ['src/config/site.json', 'text'],
  ['src/config/tags.json', 'text'],
  ['src/config/cvs.json', 'text'],
  ['src/assets/tags/new-client.webp', 'file'],
  ['src/assets/banner.webp', 'file'],
  ['public/Roger_Egito_CV.pdf', 'file'],
];
const OUTSIDE_PATHS: [string, string][] = [
  ['.github/workflows/deploy.yml', 'text'],
  ['package.json', 'text'],
  ['src/config/theme.ts', 'text'],
  ['src/config/private.ts', 'text'],
  ['src/content/games/../../../.github/workflows/deploy.yml', 'text'],
  ['src/content/games/cursed-blight/../../../package.json', 'text'],
  ['src/content/games/cursed-blight/deep/chest.webp', 'file'],
  ['src/content/games/Cursed-Blight.mdx', 'text'],
  ['src/content/games/cursed-blight.js', 'text'],
  ['public/../src/config/theme.json', 'text'],
  ['public/CNAME', 'text'],
  ['/src/content/games/order.json', 'text'],
];

describe('roles', () => {
  test('Row Level Security is on for every portfolio table', async () => {
    const { rows } = await db.query<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class where relname like 'portfolio\\_%' and relkind = 'r' order by relname`,
    );
    expect(rows).toEqual([
      { relname: 'portfolio_changes', relrowsecurity: true },
      { relname: 'portfolio_companies', relrowsecurity: true },
      { relname: 'portfolio_deletions', relrowsecurity: true },
      { relname: 'portfolio_members', relrowsecurity: true },
      { relname: 'portfolio_notes', relrowsecurity: true },
      { relname: 'portfolio_requests', relrowsecurity: true },
    ]);
  });

  test('members see every member, people without a role see none', async () => {
    for (const member of Object.keys(MEMBERS)) {
      expect(await as(member, 'select user_id from public.portfolio_members')).toHaveLength(5);
    }
    expect(await as(VISITOR, 'select user_id from public.portfolio_members')).toEqual([]);
    await expect(as(null, 'select user_id from public.portfolio_members')).rejects.toThrow(/permission denied/);
  });

  // [caller, role given to someone with no role, allowed]
  const giving: [string, string, string, boolean][] = [
    ['owner', OWNER, 'admin', true],
    ['owner', OWNER, 'moderator', true],
    ['owner', OWNER, 'editor', true],
    ['admin', ADMIN, 'admin', false],
    ['admin', ADMIN, 'moderator', true],
    ['admin', ADMIN, 'editor', true],
    ['moderator', MODERATOR, 'admin', false],
    ['moderator', MODERATOR, 'moderator', false],
    ['moderator', MODERATOR, 'editor', true],
    ['editor', EDITOR, 'editor', false],
  ];
  test.each(giving)('%s gives %s', async (_name, caller, role, allowed) => {
    if (allowed) {
      await setRole(caller, VISITOR, role);
      expect(await roleOf(VISITOR)).toBe(role);
    } else {
      await expect(setRole(caller, VISITOR, role)).rejects.toThrow(/below your own/);
      expect(await roleOf(VISITOR)).toBe(null);
    }
  });

  // [caller, target, new role (null removes), allowed]
  const changing: [string, string, string, string | null, boolean][] = [
    ['owner demotes an admin', OWNER, ADMIN, 'editor', true],
    ['owner removes an admin', OWNER, ADMIN, null, true],
    ['admin demotes a moderator', ADMIN, MODERATOR, 'editor', true],
    ['admin removes an editor', ADMIN, EDITOR, null, true],
    ['admin changes another admin', ADMIN, ADMIN_2, 'moderator', false],
    ['admin removes another admin', ADMIN, ADMIN_2, null, false],
    ['admin removes the owner', ADMIN, OWNER, null, false],
    ['moderator removes an editor', MODERATOR, EDITOR, null, true],
    ['moderator promotes an editor to moderator', MODERATOR, EDITOR, 'moderator', false],
    ['moderator demotes an admin', MODERATOR, ADMIN, 'editor', false],
    ['editor removes a moderator', EDITOR, MODERATOR, null, false],
  ];
  test.each(changing)('%s', async (_name, caller, target, role, allowed) => {
    const before = await roleOf(target);
    if (allowed) {
      await setRole(caller, target, role);
      expect(await roleOf(target)).toBe(role);
    } else {
      await expect(setRole(caller, target, role)).rejects.toThrow(/below your own/);
      expect(await roleOf(target)).toBe(before);
    }
  });

  test('nobody can raise or change their own role', async () => {
    await expect(setRole(EDITOR, EDITOR, 'moderator')).rejects.toThrow(/below your own/);
    await expect(setRole(MODERATOR, MODERATOR, 'admin')).rejects.toThrow(/below your own/);
    await expect(setRole(ADMIN, ADMIN, 'editor')).rejects.toThrow(/below your own/);
    await expect(setRole(OWNER, OWNER, null)).rejects.toThrow(/below your own/);
    expect(await roleOf(EDITOR)).toBe('editor');
    expect(await roleOf(OWNER)).toBe('owner');
  });

  test('nobody can create an owner', async () => {
    await expect(setRole(OWNER, VISITOR, 'owner')).rejects.toThrow(/can't be given/);
    await expect(setRole(OWNER, ADMIN, 'owner')).rejects.toThrow(/can't be given/);
    await expect(as(ADMIN, `update public.portfolio_members set role = 'owner' where user_id = $1`, [ADMIN])).rejects.toThrow(/permission denied/);
    await expect(as(VISITOR, `insert into public.portfolio_members (user_id, role) values ($1, 'owner')`, [VISITOR])).rejects.toThrow(/permission denied/);
    // Not even by hand: only one owner.
    await expect(db.query(`update public.portfolio_members set role = 'owner' where user_id = $1`, [ADMIN])).rejects.toThrow(/portfolio_members_one_owner/);
  });

  test('roles are never written directly, only through portfolio_set_role', async () => {
    await expect(as(OWNER, `update public.portfolio_members set role = 'editor' where user_id = $1`, [ADMIN])).rejects.toThrow(/permission denied/);
    await expect(as(OWNER, 'delete from public.portfolio_members where user_id = $1', [EDITOR])).rejects.toThrow(/permission denied/);
  });

  test('unknown roles are refused', async () => {
    await expect(setRole(OWNER, VISITOR, 'superuser')).rejects.toThrow(/can't be given/);
  });

  test('without signing in, roles are out of reach', async () => {
    await expect(setRole(null, VISITOR, 'editor')).rejects.toThrow(/permission denied/);
  });

  test('a new member records who added them', async () => {
    await setRole(MODERATOR, VISITOR, 'editor');
    const { rows } = await db.query('select added_by, email, display_name from public.portfolio_members where user_id = $1', [VISITOR]);
    expect(rows).toEqual([{ added_by: MODERATOR, email: 'vi@example.com', display_name: 'Vi' }]);
  });
});

describe('access requests', () => {
  const request = (user: string, name = 'Visitor') => as(user, 'insert into public.portfolio_requests (display_name) values ($1)', [name]);

  test('someone without a role asks for access, with the email from their session', async () => {
    await request(VISITOR);
    const { rows } = await db.query('select user_id, email, display_name from public.portfolio_requests');
    expect(rows).toEqual([{ user_id: VISITOR, email: 'vi@example.com', display_name: 'Visitor' }]);
  });

  test('only the Owner sees email addresses', async () => {
    await request(VISITOR);
    await db.query('update public.portfolio_members m set email = u.email from auth.users u where u.id = m.user_id');
    const emails = await as<{ user_id: string; email: string }>(OWNER, 'select user_id, email from public.portfolio_emails()');
    expect(emails).toContainEqual({ user_id: VISITOR, email: 'vi@example.com' });
    expect(emails.map(({ user_id }) => user_id)).toEqual(expect.arrayContaining([OWNER, ADMIN, MODERATOR, EDITOR]));
    for (const user of [ADMIN, MODERATOR, EDITOR, VISITOR]) await expect(as(user, 'select public.portfolio_emails()')).rejects.toThrow('Only the Owner');
    await expect(as(null, 'select public.portfolio_emails()')).rejects.toThrow('permission denied');
    for (const table of ['portfolio_members', 'portfolio_requests']) {
      for (const user of [OWNER, ADMIN, MODERATOR, EDITOR, VISITOR]) {
        for (const wanted of ['email', '*']) await expect(as(user, `select ${wanted} from public.${table}`)).rejects.toThrow('permission denied');
        // Nor by guessing it.
        await expect(as(user, `select user_id from public.${table} where email like 'v%'`)).rejects.toThrow('permission denied');
      }
    }
  });

  test("the email and account can't be typed in", async () => {
    await expect(as(VISITOR, `insert into public.portfolio_requests (display_name, email) values ('x', 'roger@example.com')`)).rejects.toThrow(/permission denied/);
    await expect(as(VISITOR, `insert into public.portfolio_requests (user_id) values ($1)`, [PLAYER])).rejects.toThrow(/permission denied/);
  });

  test('members have nothing to request', async () => {
    await expect(request(EDITOR)).rejects.toThrow(/row-level security/);
  });

  test('moderators and up see every request, editors and other visitors only their own', async () => {
    await request(VISITOR);
    await request(PLAYER, 'Kallista');
    for (const user of [OWNER, ADMIN, MODERATOR]) {
      expect(await as(user, 'select user_id from public.portfolio_requests')).toHaveLength(2);
    }
    expect(await as(EDITOR, 'select user_id from public.portfolio_requests')).toEqual([]);
    expect(await as(PLAYER, 'select user_id from public.portfolio_requests')).toEqual([{ user_id: PLAYER }]);
    await expect(as(null, 'select user_id from public.portfolio_requests')).rejects.toThrow(/permission denied/);
  });

  test('approving a request uses its name and clears it', async () => {
    await request(VISITOR, 'Vi Requests');
    await setRole(MODERATOR, VISITOR, 'editor');
    expect(await roleOf(VISITOR)).toBe('editor');
    const { rows } = await db.query('select display_name from public.portfolio_members where user_id = $1', [VISITOR]);
    expect(rows).toEqual([{ display_name: 'Vi Requests' }]);
    expect((await db.query('select * from public.portfolio_requests')).rows).toEqual([]);
  });

  test('declining a request clears it without giving a role', async () => {
    await request(VISITOR);
    await setRole(MODERATOR, VISITOR, null);
    expect(await roleOf(VISITOR)).toBe(null);
    expect((await db.query('select * from public.portfolio_requests')).rows).toEqual([]);
  });

  test('editors can neither approve nor decline', async () => {
    await request(VISITOR);
    await expect(setRole(EDITOR, VISITOR, null)).rejects.toThrow(/below your own/);
    expect((await db.query('select user_id from public.portfolio_requests')).rows).toHaveLength(1);
  });
});

describe('saved changes', () => {
  const members = [['owner', OWNER], ['admin', ADMIN], ['moderator', MODERATOR], ['editor', EDITOR]] as const;
  const contentFor = (kind: string) => (kind === 'text' ? '{}' : null);

  test.each(members)('%s saves every game path', async (_name, user) => {
    for (const [path, kind] of GAME_PATHS) await save(user, path, kind, contentFor(kind));
    expect(await as(user, 'select path from public.portfolio_changes')).toHaveLength(GAME_PATHS.length);
  });

  test.each([['owner', OWNER], ['admin', ADMIN]])('%s saves theme, site, tags, CV and banner paths', async (_name, user) => {
    for (const [path, kind] of SETTINGS_PATHS) await save(user, path, kind, contentFor(kind));
    expect(await as(user, 'select path from public.portfolio_changes')).toHaveLength(SETTINGS_PATHS.length);
  });

  test.each([['moderator', MODERATOR], ['editor', EDITOR]])('%s is refused theme, site, tags, CV and banner paths', async (_name, user) => {
    for (const [path, kind] of SETTINGS_PATHS) {
      await expect(save(user, path, kind, contentFor(kind))).rejects.toThrow(/row-level security/);
    }
  });

  test.each(members)('paths outside the allowlist are refused for the %s', async (_name, user) => {
    for (const [path, kind] of OUTSIDE_PATHS) {
      await expect(save(user, path, kind, contentFor(kind)), path).rejects.toThrow(/row-level security|check constraint/);
    }
    expect((await db.query('select * from public.portfolio_changes')).rows).toEqual([]);
  });

  test("an editor can't overwrite or discard an admin's theme change", async () => {
    await save(ADMIN, 'src/config/theme.json', 'text', '{"bg": 1}');
    await as(EDITOR, `update public.portfolio_changes set content = 'x' where path = 'src/config/theme.json'`);
    await as(EDITOR, `delete from public.portfolio_changes where path = 'src/config/theme.json'`);
    const { rows } = await db.query<{ content: string }>('select content from public.portfolio_changes');
    expect(rows).toEqual([{ content: '{"bg": 1}' }]);
  });

  test("members overwrite and discard each other's game changes", async () => {
    await save(ADMIN, 'src/content/games/order.json', 'text', '["a"]');
    await as(EDITOR, `update public.portfolio_changes set content = '["b"]' where path = 'src/content/games/order.json'`);
    const { rows } = await db.query('select content, updated_by from public.portfolio_changes');
    expect(rows).toEqual([{ content: '["b"]', updated_by: EDITOR }]);
    await as(EDITOR, `delete from public.portfolio_changes where path = 'src/content/games/order.json'`);
    expect((await db.query('select * from public.portfolio_changes')).rows).toEqual([]);
  });

  test('saving again upserts, the way the Data API sends it', async () => {
    const upsert = (user: string, content: string) =>
      as(user, `insert into public.portfolio_changes (path, kind, content, base_sha) values ('src/content/games/destrua.mdx', 'text', $1, null)
        on conflict (path) do update set path = excluded.path, kind = excluded.kind, content = excluded.content, base_sha = excluded.base_sha`, [content]);
    await upsert(EDITOR, 'one');
    await upsert(MODERATOR, 'two');
    const { rows } = await db.query('select content, updated_by from public.portfolio_changes');
    expect(rows).toEqual([{ content: 'two', updated_by: MODERATOR }]);
  });

  test("a saved change can't be moved to a path the saver may not write", async () => {
    await save(EDITOR, 'src/content/games/destrua.mdx');
    await expect(as(EDITOR, `update public.portfolio_changes set path = 'src/config/site.json'`)).rejects.toThrow(/row-level security/);
  });

  test('who saved comes from the session', async () => {
    await expect(as(EDITOR, `insert into public.portfolio_changes (path, kind, content, updated_by) values ('src/content/games/order.json', 'text', '[]', $1)`, [OWNER])).rejects.toThrow(/permission denied/);
    await save(EDITOR, 'src/content/games/order.json', 'text', '[]');
    await expect(as(EDITOR, `update public.portfolio_changes set updated_by = $1`, [OWNER])).rejects.toThrow(/permission denied/);
    const { rows } = await db.query('select updated_by from public.portfolio_changes');
    expect(rows).toEqual([{ updated_by: EDITOR }]);
  });

  test('pages and JSON are text, media are uploads, and config files are never deleted', async () => {
    await expect(save(OWNER, 'src/content/games/cursed-blight.mdx', 'file', null)).rejects.toThrow(/check constraint/);
    await expect(save(OWNER, 'src/content/games/cursed-blight.webp', 'text', 'x')).rejects.toThrow(/check constraint/);
    await expect(save(OWNER, 'src/content/games/cursed-blight.mdx', 'text', null)).rejects.toThrow(/check constraint/);
    await expect(save(OWNER, 'src/config/theme.json', 'delete', null)).rejects.toThrow(/check constraint/);
    await expect(save(OWNER, 'src/content/games/order.json', 'delete', null)).rejects.toThrow(/check constraint/);
    await expect(save(OWNER, 'src/assets/banner.webp', 'delete', null)).rejects.toThrow(/check constraint/);
    await save(EDITOR, 'src/content/games/cursed-blight.mdx', 'delete', null);
    await save(EDITOR, 'src/content/games/cursed-blight/chest.webp', 'delete', null);
  });

  test('base_sha is a git SHA', async () => {
    await expect(as(EDITOR, `insert into public.portfolio_changes (path, kind, content, base_sha) values ('src/content/games/order.json', 'text', '[]', 'main')`)).rejects.toThrow(/check constraint/);
    await as(EDITOR, `insert into public.portfolio_changes (path, kind, content, base_sha) values ('src/content/games/order.json', 'text', '[]', $1)`, ['a'.repeat(40)]);
  });

  test('someone with no role sees no changes and can save none', async () => {
    await save(EDITOR, 'src/content/games/order.json');
    expect(await as(VISITOR, 'select * from public.portfolio_changes')).toEqual([]);
    await expect(save(VISITOR, 'src/content/games/cursed-blight.mdx')).rejects.toThrow(/row-level security/);
    await expect(as(null, 'select * from public.portfolio_changes')).rejects.toThrow(/permission denied/);
  });
});

describe('media', () => {
  beforeEach(async () => {
    await db.query(`insert into storage.objects (bucket_id, name) values ('portfolio-media', 'src/content/games/cursed-blight/chest.webp')`);
  });
  const mediaFiles = (user: string | null) => as<{ name: string }>(user, `select name from storage.objects where bucket_id = 'portfolio-media'`);

  test('the bucket is private, capped and takes only WebP, MP4 and PDF', async () => {
    const { rows } = await db.query('select public, file_size_limit, allowed_mime_types from storage.buckets where id = $1', ['portfolio-media']);
    expect(rows).toEqual([{ public: false, file_size_limit: 26214400, allowed_mime_types: ['image/webp', 'video/mp4', 'application/pdf'] }]);
  });

  test('every member reads the uploads', async () => {
    for (const member of Object.keys(MEMBERS)) expect(await mediaFiles(member)).toHaveLength(1);
  });

  test('someone with no role sees no media', async () => {
    expect(await mediaFiles(VISITOR)).toEqual([]);
    expect(await mediaFiles(null)).toEqual([]);
  });

  test('editors upload game media but not the header background or CVs', async () => {
    await upload(EDITOR, 'src/content/games/cursed-blight.webp');
    await expect(upload(EDITOR, 'src/assets/banner.webp')).rejects.toThrow(/row-level security/);
    await expect(upload(EDITOR, 'public/Roger_Egito_CV.pdf')).rejects.toThrow(/row-level security/);
  });

  test('admins upload the header background and CVs', async () => {
    await upload(ADMIN, 'src/assets/banner.webp');
    await upload(ADMIN, 'public/Roger_Egito_CV.pdf');
  });

  test('nothing outside the allowlist can be uploaded, not even by the owner', async () => {
    for (const [path] of OUTSIDE_PATHS) await expect(upload(OWNER, path), path).rejects.toThrow(/row-level security/);
  });

  test("an upload can't be moved to a path the uploader may not write", async () => {
    await as(EDITOR, `update storage.objects set name = 'src/content/games/destrua.webp' where name = 'src/content/games/cursed-blight/chest.webp'`);
    await expect(as(EDITOR, `update storage.objects set name = 'src/assets/banner.webp' where name = 'src/content/games/destrua.webp'`)).rejects.toThrow(/row-level security/);
    expect((await mediaFiles(OWNER)).map((f) => f.name)).toEqual(['src/content/games/destrua.webp']);
  });

  test('someone with no role uploads nothing and removes nothing', async () => {
    await expect(upload(VISITOR, 'src/content/games/cursed-blight.webp')).rejects.toThrow(/row-level security/);
    await as(VISITOR, `delete from storage.objects where bucket_id = 'portfolio-media'`);
    expect(await mediaFiles(OWNER)).toHaveLength(1);
  });
});

describe('deleted games', () => {
  beforeEach(async () => {
    await db.query(`insert into public.portfolio_deletions (slug, commit_sha, position, deleted_by) values ('destrua', $1, 3, $2)`, ['b'.repeat(40), EDITOR]);
  });

  test('members see deleted games, nobody else does', async () => {
    for (const member of Object.keys(MEMBERS)) expect(await as(member, 'select slug from public.portfolio_deletions')).toEqual([{ slug: 'destrua' }]);
    expect(await as(VISITOR, 'select slug from public.portfolio_deletions')).toEqual([]);
  });

  test('only the Edge Function writes them', async () => {
    await expect(as(OWNER, `insert into public.portfolio_deletions (slug, commit_sha, position) values ('x', $1, 0)`, ['c'.repeat(40)])).rejects.toThrow(/permission denied/);
    await expect(as(OWNER, 'delete from public.portfolio_deletions')).rejects.toThrow(/permission denied/);
  });
});

describe('ready for review', () => {
  const PAGE = 'src/content/games/destrua.mdx';
  const setReady = (user: string, paths: string[], ready: boolean) => as(user, 'select public.portfolio_set_ready($1, $2)', [paths, ready]);
  const row = async () =>
    (await db.query<{ ready_by: string | null; ready: boolean; updated_by: string; updated_at: string }>(
      'select ready_by, ready_at is not null as ready, updated_by, updated_at::text from public.portfolio_changes where path = $1', [PAGE])).rows[0];

  test('an editor marks a change ready, and the session says who and when', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    const before = await row();
    await setReady(EDITOR, [PAGE], true);
    expect(await row()).toEqual({ ready_by: EDITOR, ready: true, updated_by: EDITOR, updated_at: before.updated_at });
    await setReady(EDITOR, [PAGE], false);
    expect(await row()).toMatchObject({ ready_by: null, ready: false, updated_by: EDITOR, updated_at: before.updated_at });
    // Taking off a mark that isn't there changes nothing, including who saved last.
    await setReady(MODERATOR, [PAGE], false);
    expect(await row()).toMatchObject({ ready: false, updated_by: EDITOR, updated_at: before.updated_at });
  });

  test('marking ready leaves who saved last alone', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await setReady(MODERATOR, [PAGE], true);
    expect(await row()).toMatchObject({ ready_by: MODERATOR, updated_by: EDITOR });
  });

  test('saving the change again takes the mark off', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await setReady(EDITOR, [PAGE], true);
    await as(EDITOR, `update public.portfolio_changes set content = 'y' where path = $1`, [PAGE]);
    expect(await row()).toMatchObject({ ready_by: null, ready: false });
  });

  test('saving the same text again keeps the mark and who saved it', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await setReady(EDITOR, [PAGE], true);
    await as(MODERATOR, `insert into public.portfolio_changes (path, kind, content, base_sha) values ($1, 'text', 'x', null)
      on conflict (path) do update set path = excluded.path, kind = excluded.kind, content = excluded.content, base_sha = excluded.base_sha`, [PAGE]);
    expect(await row()).toMatchObject({ ready_by: EDITOR, ready: true, updated_by: EDITOR });
  });

  test('an upload is marked like text, and uploading it again takes the mark off, though its row is the same', async () => {
    const COVER = 'src/content/games/destrua.webp';
    const upsertFile = () =>
      as(EDITOR, `insert into public.portfolio_changes (path, kind, content, base_sha) values ($1, 'file', null, null)
        on conflict (path) do update set path = excluded.path, kind = excluded.kind, content = excluded.content, base_sha = excluded.base_sha`, [COVER]);
    await upsertFile();
    await setReady(MODERATOR, [COVER], true);
    const marked = await db.query('select ready_by, updated_by from public.portfolio_changes where path = $1', [COVER]);
    expect(marked.rows).toEqual([{ ready_by: MODERATOR, updated_by: EDITOR }]);
    await upsertFile();
    const { rows } = await db.query('select ready_at from public.portfolio_changes where path = $1', [COVER]);
    expect(rows).toEqual([{ ready_at: null }]);
  });

  test("nobody marks what they can't save, and nothing is marked when one path is refused", async () => {
    await save(ADMIN, 'src/config/theme.json', 'text', '{}');
    await save(EDITOR, PAGE, 'text', 'x');
    await expect(setReady(EDITOR, [PAGE, 'src/config/theme.json'], true)).rejects.toThrow(/can't mark/);
    expect(await row()).toMatchObject({ ready: false });
    await expect(setReady(VISITOR, [PAGE], true)).rejects.toThrow(/can't mark/);
    await expect(as(null, 'select public.portfolio_set_ready($1, true)', [[PAGE]])).rejects.toThrow(/permission denied/);
  });

  test('the mark is set only through portfolio_set_ready', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await expect(as(EDITOR, 'update public.portfolio_changes set ready_at = now(), ready_by = $1', [EDITOR])).rejects.toThrow(/permission denied/);
    await expect(as(EDITOR, `insert into public.portfolio_changes (path, kind, content, ready_at, ready_by) values ('src/content/games/order.json', 'text', '[]', now(), $1)`, [OWNER])).rejects.toThrow(/permission denied/);
  });
});

describe('approving and sending back', () => {
  const PAGE = 'src/content/games/destrua.mdx';
  const THEME = 'src/config/theme.json';
  const setReady = (user: string, paths: string[], ready: boolean) => as(user, 'select public.portfolio_set_ready($1, $2)', [paths, ready]);
  /** As someone who has just read them all. */
  const approve = async (user: string, paths: string[], approved: boolean) => {
    const { rows } = await db.query<{ path: string; at: string }>('select path, updated_at::text as at from public.portfolio_changes');
    return as(user, 'select public.portfolio_approve($1, $2, $3::timestamptz[])', [paths, approved, paths.map((path) => rows.find((row) => row.path === path)?.at ?? null)]);
  };
  const sendBack = (user: string, paths: string[], note: string | null) => as(user, 'select public.portfolio_send_back($1, $2)', [paths, note]);
  const row = async (path = PAGE) =>
    (await db.query<Record<string, unknown>>(
      `select ready_at is not null as ready, approved_by, approved_at is not null as approved, review_note, noted_by, updated_by, updated_at::text
        from public.portfolio_changes where path = $1`, [path])).rows[0];
  const edit = (user: string, content: string) => as(user, 'update public.portfolio_changes set content = $1 where path = $2', [content, PAGE]);

  test('an Admin approves a change marked ready, and an edit takes it back to the start', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await setReady(EDITOR, [PAGE], true);
    const before = await row();
    await approve(ADMIN, [PAGE], true);
    expect(await row()).toMatchObject({ ready: true, approved: true, approved_by: ADMIN, updated_by: EDITOR, updated_at: before.updated_at });
    await edit(MODERATOR, 'y');
    expect(await row()).toMatchObject({ ready: false, approved: false, approved_by: null, updated_by: MODERATOR });
  });

  describe('a file put straight in the bucket', () => {
    const COVER = 'src/content/games/cursed-blight.webp';
    const replace = (user: string, name: string) => as(user, `update storage.objects set metadata = '{"eTag": "new"}', owner_id = $2 where name = $1`, [name, user]);

    test('takes the approval off the change it belongs to, and says who put it there', async () => {
      await upload(EDITOR, COVER);
      await save(EDITOR, COVER, 'file', null);
      await setReady(EDITOR, [COVER], true);
      await approve(ADMIN, [COVER], true);
      const before = await row(COVER);
      expect(before).toMatchObject({ approved: true });
      await replace(MODERATOR, COVER);
      expect(await row(COVER)).toMatchObject({ ready: false, approved: false, approved_by: null, updated_by: MODERATOR });
      expect((await row(COVER)).updated_at).not.toBe(before.updated_at);
    });

    test("can't be approved by someone who was looking at the one before", async () => {
      await upload(ADMIN, COVER);
      await save(ADMIN, COVER, 'file', null);
      const seen = (await row(COVER)).updated_at;
      await replace(EDITOR, COVER);
      await expect(as(OWNER, 'select public.portfolio_approve($1, true, $2::timestamptz[])', [[COVER], [seen]])).rejects.toThrow(/while you were reading it/);
    });

    test('names its uploader when Storage finishes the upload as itself, and keeps the last person when nobody uploaded it', async () => {
      await upload(EDITOR, COVER);
      await save(EDITOR, COVER, 'file', null);
      await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
      await db.query(`update storage.objects set owner_id = $1 where name = $2`, [MODERATOR, COVER]);
      expect(await row(COVER)).toMatchObject({ updated_by: MODERATOR });
      await db.query(`update storage.objects set owner_id = null where name = $1`, [COVER]);
      expect(await row(COVER)).toMatchObject({ updated_by: MODERATOR });
    });

    test('leaves the other changes and the other buckets alone', async () => {
      await save(ADMIN, PAGE, 'text', 'x');
      await approve(ADMIN, [PAGE], true);
      await upload(EDITOR, COVER);
      await db.query(`insert into storage.objects (bucket_id, name) values ('claude-files', $1)`, [PAGE]);
      expect(await row()).toMatchObject({ approved: true });
    });
  });

  test("a change nobody marked ready can't be approved, unless an Admin or the Owner saved it", async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await expect(approve(ADMIN, [PAGE], true)).rejects.toThrow(/marked ready/);
    await save(ADMIN, THEME, 'text', '{}');
    await approve(OWNER, [THEME], true);
    expect(await row(THEME)).toMatchObject({ approved: true, approved_by: OWNER });
  });

  test('Editors and Moderators neither approve nor send back', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await setReady(EDITOR, [PAGE], true);
    for (const user of [EDITOR, MODERATOR]) {
      await expect(approve(user, [PAGE], true)).rejects.toThrow(/Admin or the Owner/);
      await expect(sendBack(user, [PAGE], 'no')).rejects.toThrow(/Admin or the Owner/);
    }
    await expect(as(VISITOR, 'select public.portfolio_approve($1, true)', [[PAGE]])).rejects.toThrow(/Admin or the Owner/);
    await expect(as(null, 'select public.portfolio_approve($1, true)', [[PAGE]])).rejects.toThrow(/permission denied/);
    expect(await row()).toMatchObject({ approved: false, review_note: null });
  });

  test('taking an approval back, or the ready mark, leaves the change in the works', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await setReady(EDITOR, [PAGE], true);
    await approve(ADMIN, [PAGE], true);
    await approve(ADMIN, [PAGE], false);
    expect(await row()).toMatchObject({ ready: true, approved: false });
    await approve(ADMIN, [PAGE], true);
    await setReady(EDITOR, [PAGE], false);
    expect(await row()).toMatchObject({ ready: false, approved: false, updated_by: EDITOR });
  });

  test('a send-back clears ready and approval, and its note stays through edits until the author marks it ready', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await setReady(EDITOR, [PAGE], true);
    await approve(ADMIN, [PAGE], true);
    await sendBack(ADMIN, [PAGE], '  The intro is too long.  ');
    expect(await row()).toMatchObject({ ready: false, approved: false, review_note: 'The intro is too long.', noted_by: ADMIN, updated_by: EDITOR });
    await edit(EDITOR, 'shorter');
    expect(await row()).toMatchObject({ review_note: 'The intro is too long.', noted_by: ADMIN });
    await setReady(EDITOR, [PAGE], true);
    expect(await row()).toMatchObject({ ready: true, review_note: null, noted_by: null });
  });

  test('a send-back without a note still says who sent it back', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await sendBack(OWNER, [PAGE], '   ');
    expect(await row()).toMatchObject({ review_note: null, noted_by: OWNER });
  });

  test("an Admin can't review what they may not save, and nothing changes when one path is refused", async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    await setReady(EDITOR, [PAGE], true);
    await expect(approve(ADMIN, [PAGE, '.github/workflows/deploy.yml'], true)).rejects.toThrow(/can't approve/);
    expect(await row()).toMatchObject({ approved: false });
  });

  test('the review columns are set only through these functions', async () => {
    await save(EDITOR, PAGE, 'text', 'x');
    for (const column of ['approved_at = now()', 'approved_by = $1', 'review_note = $1::text', 'noted_by = $1', 'noted_at = now()']) {
      const params = column.includes('$1') ? [column.includes('note =') ? 'hi' : ADMIN] : [];
      await expect(as(ADMIN, `update public.portfolio_changes set ${column}`, params), column).rejects.toThrow(/permission denied/);
    }
  });
});

// What the Edge Function does with the secret key (supabase/functions/portfolio/store.ts),
// as the statements the Data API runs for it. This project grants no table to anyone by
// default, service_role included, so each of these needs its grant.
describe("the Edge Function's secret key", () => {
  const service = <T>(sql: string, params: unknown[] = []) => runAsService<T>(db, sql, params);

  test('clears a committed change, unless it was saved again since', async () => {
    await save(EDITOR, 'src/content/games/order.json', 'text', '["a"]');
    await save(EDITOR, 'src/content/games/destrua.mdx', 'text', 'x');
    const { rows } = await db.query<{ path: string; updated_at: string }>('select path, updated_at::text from public.portfolio_changes order by path');
    const [destrua, order] = rows;
    expect(await service('delete from public.portfolio_changes where path = $1 and updated_at = $2 returning path', [order.path, order.updated_at])).toEqual([{ path: order.path }]);
    expect(await service('delete from public.portfolio_changes where path = $1 and updated_at = $2 returning path', [destrua.path, '2000-01-01'])).toEqual([]);
    expect((await db.query('select path from public.portfolio_changes')).rows).toEqual([{ path: destrua.path }]);
  });

  test('records a deleted game, again if it is deleted a second time, and forgets it on restore', async () => {
    const record = (sha: string, position: number) =>
      service(
        `insert into public.portfolio_deletions (slug, commit_sha, position, deleted_by, deleted_at) values ('destrua', $1, $2, $3, now())
          on conflict (slug) do update set slug = excluded.slug, commit_sha = excluded.commit_sha, position = excluded.position, deleted_by = excluded.deleted_by, deleted_at = excluded.deleted_at`,
        [sha, position, EDITOR],
      );
    await record('a'.repeat(40), 3);
    await record('b'.repeat(40), 1);
    expect((await db.query('select commit_sha, position from public.portfolio_deletions')).rows).toEqual([{ commit_sha: 'b'.repeat(40), position: 1 }]);
    await service(`delete from public.portfolio_deletions where slug = any($1)`, [['destrua']]);
    expect((await db.query('select * from public.portfolio_deletions')).rows).toEqual([]);
  });

  test('reads the words to avoid, and leaves changing them to the panel', async () => {
    expect(await service('select kind, words from public.cv_rules order by kind')).toEqual([{ kind: 'never', words: [] }]);
    expect(await service('select name, aliases, words from public.portfolio_companies')).toEqual([]);
    await expect(service(`update public.cv_rules set words = '{x}'`)).rejects.toThrow(/permission denied/);
    await expect(service(`insert into public.portfolio_companies (name) values ('x')`)).rejects.toThrow(/permission denied/);
  });

  test('gets nothing else: no roles, no requests, no saving changes', async () => {
    await expect(service(`update public.portfolio_members set role = 'admin' where user_id = $1`, [EDITOR])).rejects.toThrow(/permission denied/);
    await expect(service(`insert into public.portfolio_requests (user_id) values ($1)`, [VISITOR])).rejects.toThrow(/permission denied/);
    await expect(service(`insert into public.portfolio_changes (path, kind, content) values ('src/content/games/order.json', 'text', '[]')`)).rejects.toThrow(/permission denied/);
  });
});

describe("Wander's admin flag", () => {
  test('a Wander admin with no portfolio role can do nothing here', async () => {
    const { rows } = await db.query<{ is_admin: boolean }>('select is_admin from public.profiles where id = $1', [WANDER_ADMIN]);
    expect(rows[0].is_admin).toBe(true);

    await save(EDITOR, 'src/content/games/order.json');
    await as(VISITOR, `insert into public.portfolio_requests (display_name) values ('Vi')`);

    expect(await as(WANDER_ADMIN, 'select public.portfolio_my_role() as role')).toEqual([{ role: null }]);
    expect(await as(WANDER_ADMIN, 'select user_id from public.portfolio_members')).toEqual([]);
    expect(await as(WANDER_ADMIN, 'select * from public.portfolio_changes')).toEqual([]);
    expect(await as(WANDER_ADMIN, 'select * from public.portfolio_deletions')).toEqual([]);
    expect(await as(WANDER_ADMIN, 'select user_id from public.portfolio_requests')).toEqual([]);
    expect(await as(WANDER_ADMIN, `select name from storage.objects where bucket_id = 'portfolio-media'`)).toEqual([]);
    await expect(setRole(WANDER_ADMIN, VISITOR, 'editor')).rejects.toThrow(/Only portfolio members/);
    await expect(setRole(WANDER_ADMIN, WANDER_ADMIN, 'admin')).rejects.toThrow(/Only portfolio members/);
    await expect(save(WANDER_ADMIN, 'src/content/games/cursed-blight.mdx')).rejects.toThrow(/row-level security/);
    await expect(save(WANDER_ADMIN, 'src/config/theme.json')).rejects.toThrow(/row-level security/);
    await expect(upload(WANDER_ADMIN, 'src/content/games/cursed-blight.webp')).rejects.toThrow(/row-level security/);
    await as(WANDER_ADMIN, 'delete from public.portfolio_changes');
    expect((await db.query('select * from public.portfolio_changes')).rows).toHaveLength(1);
  });
});
