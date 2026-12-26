/**
 * A real Postgres (PGlite, in-process) with every migration applied, for checking them as
 * the roles the app uses. Supabase's own pieces the migrations rely on are stood in for
 * by a few lines below, the way Supabase defines them:
 *   - the auth schema, and auth.uid(), auth.email() and auth.jwt() reading the signed-in
 *     user from the JWT claims
 *   - the authenticator role the Data API connects as, which holds its settings
 *   - the anon and authenticated roles, and service_role (the secret key), which bypasses
 *     Row Level Security but, like in this project, gets no table unless a migration
 *     grants it
 *   - the storage schema: buckets, and objects with Row Level Security on and the table
 *     itself granted to both roles, so the policies alone decide who reads what
 *   - the realtime schema: messages, with its policies checked against realtime.topic() when
 *     someone joins a channel, and realtime.send(), which adds a message for a channel
 *   - the schedule (cron), calls out of the database (net) and the vault, which only write down what
 *     they were given. PGlite doesn't have those extensions, so the lines that ask for them are left out
 */
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';

const SUPABASE_STAND_IN = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create role authenticator noinherit;
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb not null default '{}');
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.email() returns text language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.email', true), '') $$;
  create function auth.jwt() returns jsonb language sql stable as
    $$ select nullif(current_setting('request.jwt.claims', true), '')::jsonb $$;
  grant usage on schema public, auth to anon, authenticated, service_role;
  grant execute on function auth.uid(), auth.email(), auth.jwt() to anon, authenticated, service_role;

  create schema storage;
  create table storage.buckets (
    id text primary key, name text not null, public boolean default false,
    file_size_limit bigint, allowed_mime_types text[]
  );
  create table storage.objects (
    id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets (id),
    name text, owner_id text, metadata jsonb
  );
  alter table storage.objects enable row level security;
  grant usage on schema storage to anon, authenticated, service_role;
  grant select, insert, update, delete on storage.objects to anon, authenticated;

  create schema realtime;
  create table realtime.messages (id bigint generated always as identity, topic text not null, extension text not null, event text, payload jsonb, private boolean);
  alter table realtime.messages enable row level security;
  create function realtime.topic() returns text language sql stable as $$ select nullif(current_setting('realtime.topic', true), '') $$;
  create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void language sql as
    $$ insert into realtime.messages (topic, extension, event, payload, private) values (topic, 'broadcast', event, payload, private) $$;
  grant usage on schema realtime to anon, authenticated, service_role;
  grant select, insert on realtime.messages to anon, authenticated;

  create schema extensions;
  create function extensions.gen_random_bytes(many int) returns bytea language sql as $$ select decode(substr(repeat(md5(random()::text), 1 + many / 16), 1, many * 2), 'hex') $$;
  create schema cron;
  create table cron.job (jobid bigint generated always as identity, jobname text unique, schedule text, command text);
  create table cron.job_run_details (jobid bigint, end_time timestamptz);
  create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
    $$ insert into cron.job (jobname, schedule, command) values (job_name, schedule, command) returning jobid $$;
  create schema net;
  create table net.calls (id bigint generated always as identity, url text, headers jsonb);
  create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 2000) returns bigint language sql as
    $$ insert into net.calls (url, headers) values (url, headers) returning id $$;
  create schema vault;
  create table vault.decrypted_secrets (id uuid default gen_random_uuid(), name text unique, description text not null default '', secret text, decrypted_secret text, key_id uuid, nonce bytea, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
  create function vault.create_secret(new_secret text, new_name text default null, new_description text default '') returns uuid language sql as
    $$ insert into vault.decrypted_secrets (name, decrypted_secret, description) values (new_name, new_secret, new_description) returning id $$;
  create function vault.update_secret(secret_id uuid, new_secret text default null) returns void language sql as
    $$ update vault.decrypted_secrets set decrypted_secret = new_secret where id = secret_id $$;
`;
const MISSING = /^create extension .*\b(pg_cron|pg_net)\b.*;$/gm;

const MIGRATIONS = new URL('../supabase/migrations/', import.meta.url);
const migrations = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

export const ROGER = '00000000-0000-0000-0000-000000000001';
export const PLAYER = '00000000-0000-0000-0000-000000000002';

/** Applies every migration, with `ahead` right before the one it's for. */
async function migrated(ahead?: { of: string; run: (db: PGlite) => Promise<unknown> }) {
  const db = new PGlite();
  await db.exec(SUPABASE_STAND_IN);
  await db.query(`insert into auth.users (id, raw_user_meta_data) values ($1, '{"full_name": "Roger"}')`, [ROGER]);
  for (const file of migrations) {
    if (file === ahead?.of) await ahead.run(db);
    await db.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8').replace(MISSING, ''));
  }
  await db.query(`insert into auth.users (id, raw_user_meta_data) values ($1, '{"name": "Kallista"}')`, [PLAYER]);
  await db.query(`update public.profiles set is_admin = true where id = $1`, [ROGER]);
  return db;
}

/** The files of a migrated database, which the tests of a file share. Loading them is about 7 times faster than migrating. */
let ready: Promise<Blob> | undefined;
async function readyFiles() {
  const db = await migrated();
  try {
    return await db.dumpDataDir('none');
  } finally {
    await db.close();
  }
}

/**
 * A fresh database: Roger signed in before the migrations ran (the backfill must cover
 * him) and is the admin, and a player signed in after them. `ahead` runs right before one of the
 * migrations, to leave rows from back then for it to deal with. A file that makes one for each
 * test closes it after the test.
 */
export async function freshDb(ahead?: Parameters<typeof migrated>[0]) {
  if (ahead) return migrated(ahead);
  ready ??= readyFiles();
  return PGlite.create({ loadDataDir: await ready });
}

/**
 * Runs SQL as a person would through the Data API (SET ROLE authenticated with their user
 * ID as the JWT subject and their account's email in the claims, or anon with no user),
 * then goes back to the owner.
 */
export async function runAs<T>(db: PGlite, user: string | null, sql: string, params: unknown[] = []) {
  await db.query(
    `select set_config('request.jwt.claim.sub', $1, false),
       set_config('request.jwt.claim.email', coalesce((select email from auth.users where id = nullif($1, '')::uuid), ''), false)`,
    [user ?? ''],
  );
  await db.exec(`set role ${user ? 'authenticated' : 'anon'}`);
  try {
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec('reset role');
  }
}

/**
 * Runs SQL as a server holding the secret key would (SET ROLE service_role, no user), then
 * goes back to the owner.
 */
export async function runAsService<T>(db: PGlite, sql: string, params: unknown[] = []) {
  await db.query(`select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.email', '', false)`);
  await db.exec('set role service_role');
  try {
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec('reset role');
  }
}
