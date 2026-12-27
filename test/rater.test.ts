/**
 * Claude rating the new jobs by itself: when its task is started, what happens when that fails, and which
 * jobs go out by email after. The studios are made up.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Alert } from '../supabase/functions/discover/alerts.ts';
import { type Rater, startRating } from '../supabase/functions/discover/rater.ts';
import { freshDb, runAs, runAsService } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000e';
const TASK = 'https://api.anthropic.com/v1/claude_code/routines/trig_01Tidepool/fire';
const TOKEN = `sk-ant-oat01-${'x'.repeat(40)}`;

describe('starting the task', () => {
  test('sends the token to its address, and no job with it', async () => {
    const calls: [string, RequestInit][] = [];
    await startRating({ url: TASK, token: TOKEN }, { fetch: async (url, init) => (calls.push([String(url), init!]), Response.json({ type: 'routine_fire' })) });
    expect(calls).toMatchObject([[TASK, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'anthropic-version': '2023-06-01' } }]]);
    expect(calls[0]![1].body).toBeUndefined();
  });
  test('says why it was refused, without the token', async () => {
    const refused = (answer: Response) => startRating({ url: TASK, token: TOKEN }, { fetch: async () => answer });
    await expect(refused(Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'The routine is paused' } }, { status: 400 }))).rejects.toThrow(/^The routine is paused$/);
    await expect(refused(new Response('<html>', { status: 503 }))).rejects.toThrow(/^Claude answered 503$/);
  });
});

describe('the database', () => {
  let db: PGlite;
  let key: string;
  const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;
  const start = async () => (await runAsService<{ got: Rater | null }>(db, 'select public.discover_rater($1) as got', [key]))[0]!.got;
  const ended = (problem: string | null) => runAsService(db, 'select public.discover_rated($1, $2)', [key, problem]);
  const mail = async () => (await runAsService<{ got: Alert | null }>(db, 'select public.discover_alert($1) as got', [key]))[0]!.got;
  const calls = async () => (await db.exec('truncate net.calls; select public.discover_start()'), (await one<{ n: number }>('select count(*)::int as n from net.calls')).n);
  let made = 0;
  const add = async (title = 'Tester') => (await one<{ id: string }>(`insert into public.jobs (lane, company, title, url, description) values ('board', 'Tidepool', $1, $2, 'We make games.') returning id`, [title, `https://jobs.test/${++made}`])).id;
  const rate = (...ratings: [string, number][]) => runAs(db, OWNER, 'select public.claude_rate_jobs($1)', [JSON.stringify(ratings.map(([job, fit]) => ({ job, fit, notes: `Fits ${fit}` })))]);
  /** Moves everything that happened back in time. */
  const pass = (time: string) =>
    db.exec(`update public.job_rater set started_at = started_at - interval '${time}', wait_until = wait_until - interval '${time}';
      update public.jobs set found_at = found_at - interval '${time}', alert_at = alert_at - interval '${time}'`);

  beforeAll(async () => {
    db = await freshDb();
    await db.query(`insert into auth.users (id, email) values ($1, 'a@x.test'), ($2, 'b@x.test'), ($3, 'e@x.test')`, [OWNER, ADMIN, EDITOR]);
    await db.query(`insert into public.portfolio_members (user_id, role, email, display_name) values ($1, 'owner', 'a@x.test', 'A'), ($2, 'admin', 'b@x.test', 'B'), ($3, 'editor', 'e@x.test', 'E')`, [OWNER, ADMIN, EDITOR]);
    // The tests say whether it's the time to rate, so they pass at any time.
    await db.exec(`alter function public.job_is_rating_time(timestamptz) rename to real_rating_time;
      create function public.job_is_rating_time(moment timestamptz) returns boolean language sql stable as $$ select current_setting('test.rating_time') = 'yes' $$`);
    key = (await one<{ decrypted_secret: string }>(`select decrypted_secret from vault.decrypted_secrets where name = 'discover_key'`)).decrypted_secret;
  });
  beforeEach(async () => {
    await db.exec(`set test.rating_time = 'yes';
      truncate public.jobs, public.job_boards cascade;
      update public.job_search set function_url = 'https://project.test/discover', is_on = true, quiet_from = null, quiet_to = null;
      update public.job_alerts set script_url = 'https://script.google.com/macros/s/x/exec', send_to = '{a@x.test}', wait_until = '-infinity';
      update public.job_rater set fire_url = null, started_at = null, left_then = 0, wait_until = '-infinity', error = null;`);
    await runAs(db, OWNER, 'select public.job_rater_connect($1, $2)', [TASK, TOKEN]);
  });

  test('starts it for new jobs, and at most once an hour', async () => {
    expect([await calls(), await start()]).toEqual([0, null]);
    await add();
    expect([await calls(), await start()]).toEqual([1, { url: TASK, token: TOKEN }]);
    await ended(null);
    await add();
    expect([await calls(), await start()]).toEqual([0, null]);
    await pass('1 hour');
    expect([await calls(), await start()]).toMatchObject([1, { url: TASK }]);
  });
  test('starts only 10 minutes past the hour', async () => {
    const isTime = async (clock: string) => (await one<{ got: boolean }>('select public.real_rating_time($1) as got', [`2026-12-27 ${clock}-03`])).got;
    expect(await Promise.all(['18:00', '18:09:59', '18:10', '18:14:59', '18:15'].map(isTime))).toEqual([false, false, true, true, false]);
    await add();
    await db.exec(`set test.rating_time = 'no'`);
    expect([await calls(), await start()]).toEqual([0, null]);
    await db.exec(`set test.rating_time = 'yes'`);
    expect([await calls(), await start()]).toMatchObject([1, { url: TASK }]);
  });
  test('goes on with what a run left, but not when it got nowhere', async () => {
    const [first] = [await add(), await add(), await add()];
    await start();
    await pass('1 hour');
    expect(await start()).toBeNull();
    await rate([first, 2]);
    expect(await start()).not.toBeNull();
    await pass('1 hour');
    expect(await start()).toBeNull();
    // Once a day it tries again anyway.
    await pass('24 hours');
    expect(await start()).not.toBeNull();
  });
  test('does nothing in the quiet time, while the search is off, or without a task', async () => {
    await add();
    await db.exec(`update public.job_search set quiet_from = (public.job_local(now()) - interval '1 hour')::time, quiet_to = (public.job_local(now()) + interval '1 hour')::time`);
    expect([await calls(), await start()]).toEqual([0, null]);
    await db.exec('update public.job_search set quiet_from = null, quiet_to = null, is_on = false');
    expect(await start()).toBeNull();
    await db.exec('update public.job_search set is_on = true; update public.job_rater set fire_url = null');
    expect(await start()).toBeNull();
    await db.exec(`update public.job_rater set fire_url = '${TASK}'`);
    expect(await start()).not.toBeNull();
  });
  test('tries again in the next hour after a problem, and shows it until then', async () => {
    await add();
    await start();
    await ended('The routine is paused');
    expect(await start()).toBeNull();
    expect(await one('select error from public.job_rater')).toEqual({ error: 'The routine is paused' });
    // Still this hour's time.
    await pass('5 minutes');
    expect(await start()).toBeNull();
    await pass('55 minutes');
    expect(await start()).not.toBeNull();
    await ended(null);
    expect(await one('select error, started_at is not null as started from public.job_rater')).toEqual({ error: null, started: true });
  });

  test('emails only 4 and 5 stars, the best first, once the run is done with them', async () => {
    const [good, best, fair] = [await add('Good'), await add('Best'), await add('Fair')];
    expect(await calls()).toBe(1);
    await rate([good, 4], [best, 5], [fair, 3]);
    expect(await mail()).toBeNull();
    await pass('9 minutes');
    // The next batch of the same run goes in the same email.
    const late = await add('Late');
    await rate([late, 4]);
    await pass('9 minutes');
    expect(await mail()).toBeNull();
    await pass('1 minute');
    const sent = (await mail())!;
    expect(sent.jobs.map(({ title, fit, notes, isWaiting }) => [title, fit, notes, isWaiting])).toEqual([['Best', 5, 'Fits 5', true], ['Good', 4, 'Fits 4', true], ['Late', 4, 'Fits 4', true]]);
    await runAsService(db, 'select public.discover_alerted($1, $2, null)', [key, sent.jobs.map(({ id }) => id)]);
    // Rated again later, it isn't sent twice.
    await rate([good, 5]);
    await pass('1 hour');
    expect(await mail()).toBeNull();
  });
  test('leaves out one that was rated lower, whose stars were discarded, or that someone moved on from', async () => {
    const [lower, discarded, skipped, approved] = [await add('Lower'), await add('Discarded'), await add('Skipped'), await add('Approved')];
    await rate([lower, 4], [discarded, 4], [skipped, 5], [approved, 4]);
    await rate([lower, 3]);
    const decide = async (job: string, yes: boolean) => {
      const { id, revision } = await one<{ id: string; revision: number }>('select id, revision from public.job_proposals where job_id = $1', [job]);
      await runAs(db, OWNER, `select public.${yes ? 'job_approve' : 'job_decline'}($1, $2)`, [id, revision]);
    };
    await decide(discarded, false);
    await decide(approved, true);
    await db.query(`update public.jobs set status = 'skipped' where id = $1`, [skipped]);
    await pass('10 minutes');
    expect((await mail())!.jobs.map(({ title, fit, isWaiting }) => [title, fit, isWaiting])).toEqual([['Approved', 4, false]]);
  });

  test('takes only a task of Claude, with its token', async () => {
    const connect = (address: string, token: string | null, user = OWNER) => runAs(db, user, 'select public.job_rater_connect($1, $2)', [address, token]);
    for (const address of ['https://elsewhere.test/fire', `${TASK}/x`, 'https://api.anthropic.com.x.test/v1/claude_code/routines/trig_1/fire', 'https://api.anthropic.com/v1/messages']) await expect(connect(address, TOKEN)).rejects.toThrow('check constraint');
    for (const token of ['short', null, `${TOKEN}\nX: y`]) await expect(connect(TASK, token)).rejects.toThrow("isn't the token");
    for (const user of [ADMIN, EDITOR]) await expect(connect(TASK, TOKEN, user)).rejects.toThrow('Only the Owner');
  });
  test('only the Owner sees it, and nobody reads the token', async () => {
    expect(await runAs(db, OWNER, 'select fire_url from public.job_rater')).toEqual([{ fire_url: TASK }]);
    for (const user of [ADMIN, EDITOR]) expect(await runAs(db, user, 'select * from public.job_rater')).toEqual([]);
    await expect(runAs(db, null, 'select * from public.job_rater')).rejects.toThrow('permission denied');
    await expect(runAs(db, OWNER, `update public.job_rater set error = 'x'`)).rejects.toThrow('permission denied');
    for (const user of [null, OWNER]) await expect(runAs(db, user, 'select public.discover_rater($1)', [key])).rejects.toThrow('permission denied');
    await expect(runAsService(db, `select public.discover_rater('wrong')`)).rejects.toThrow("isn't the key");
  });
});
