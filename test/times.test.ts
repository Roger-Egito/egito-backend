/**
 * When each source of jobs is read (`*_job_times.sql`): the first and last run of a day, the quiet time,
 * and searches by hand, on a real Postgres. The times are Brazil's, 3 hours behind UTC.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, expect, test } from 'vitest';
import { freshDb, runAs, runAsService } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000e';
const FIELD = { titles: ['tester'], not: [], unsure: false };
const RULES = { home: ['Norway'], fields: { games: FIELD, ai: FIELD, other: FIELD }, core: ['tester*'], senior: ['senior'], high: ['director*'], years: 5 };
let db: PGlite;
let key: string;
const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;
const times = (via: string, first: string | null, last: string | null, user = OWNER) => runAs(db, user, 'select public.job_set_times($1, $2, $3)', [via, first, last]);
const quiet = (from: string | null, to: string | null, user = OWNER) => runAs(db, user, 'select public.job_set_quiet($1, $2)', [from, to]);
const search = (via: string | null, user = OWNER) => runAs(db, user, 'select public.job_search_now($1)', [via]);
const next = async () => (await runAsService<{ got: { via: string; today: string } | null }>(db, 'select public.discover_service($1) as got', [key]))[0]!.got;
const boards = async () => (await runAsService<{ got: { boards: object[] } }>(db, 'select public.discover_claim($1) as got', [key]))[0]!.got.boards.length;
const read = (via: string, { jobs = [] as object[], problem = null as string | null, pending = [] as object[], note = null as string | null } = {}) =>
  runAsService(db, `select public.discover_service_read($1, $2, $2, $3, '[]', $4, '{}', $5, $6, $7)`, [key, via, JSON.stringify(jobs), jobs.length, problem, JSON.stringify(pending), note]);
const state = (via: string) => one<{ asked: boolean; result: string | null }>('select asked_at is not null as asked, result from public.job_times where via = $1', [via]);
/** Whether a run is due at this moment in Brazil, when the last one was at another. */
const isTime = async (via: string, last: string, now: string) => {
  await db.query(`update public.job_times set counted_from = ($2 || '-03')::timestamptz where via = $1`, [via, last]);
  return (await one<{ due: boolean }>(`select public.job_is_time($1, ($2 || '-03')::timestamptz) as due`, [via, now])).due;
};
const isOpen = async (now: string) => (await one<{ open: boolean }>(`select public.job_is_open('linkedin', ($1 || '-03')::timestamptz) as open`, [now])).open;
const job = (n: number) => ({ company: `Studio ${n}`, title: 'Tester', url: `https://tidepool.test/${n}`, place: 'Norway', text: '', reach: 'open', why: '', warnings: [] });

beforeAll(async () => {
  db = await freshDb();
  await db.query(`insert into auth.users (id, email) values ($1, 'a@x.test'), ($2, 'b@x.test'), ($3, 'e@x.test')`, [OWNER, ADMIN, EDITOR]);
  await db.query(`insert into public.portfolio_members (user_id, role, display_name) values ($1, 'owner', 'A'), ($2, 'admin', 'B'), ($3, 'editor', 'E')`, [OWNER, ADMIN, EDITOR]);
  key = (await one<{ decrypted_secret: string }>(`select decrypted_secret from vault.decrypted_secrets where name = 'discover_key'`)).decrypted_secret;
});
beforeEach(async () => {
  await db.exec(`truncate public.jobs, public.job_boards, net.calls cascade;
    update public.job_search set rules = '${JSON.stringify(RULES)}', function_url = 'https://project.test/discover', is_on = true, quiet_from = null, quiet_to = null;
    update public.job_services set has_key = true, is_on = via in ('theirstack', 'fantastic', 'bebity'), used_month = 0, used_today = 0, pending = '[]', busy_until = null, read_at = null, error = null;
    update public.job_times set counted_from = now(), asked_at = null, is_by_hand = false, result = null, result_at = null, first_run = null, last_run = null where window_minutes is null or window_minutes = 60;
    update public.job_times set counted_from = now(), asked_at = null, is_by_hand = false, result = null, result_at = null, first_run = '06:00', last_run = case when every_minutes = 480 then time '14:00' end where window_minutes = 240;
    update public.job_alerts set reads_linkedin = false;`);
});

/** The runs of a day in Brazil, like "2026-12-26 09:14". */
const runs = async (via: string, day = '2026-12-26') => (await db.query<{ at: string }>(`select to_char(r, 'YYYY-MM-DD HH24:MI') as at from public.job_times t, public.job_runs(t, $2::date) r where t.via = $1 order by r`, [via, day])).rows.map(({ at }) => at);
/** Some minutes after a moment. */
const after = (at: string, minutes: number) => new Date(Date.parse(`${at.replace(' ', 'T')}Z`) + minutes * 60_000).toISOString().slice(0, 16).replace('T', ' ');

test('each run is at a random minute of its hour, known ahead', async () => {
  await times('theirstack', '09:00', '21:00');
  const all = (await Promise.all(Array.from({ length: 14 }, (_, day) => runs('theirstack', `2026-12-${day + 10}`)))).flat();
  expect(all.slice(0, 5).map((at) => at.slice(11, 13))).toEqual(['09', '12', '15', '18', '21']);
  const minutes = all.map((at) => Number(at.slice(14)));
  expect(new Set(minutes).size).toBeGreaterThan(15);
  // The schedule only looks at the even ones.
  expect(minutes.every((minute) => minute % 2 === 0)).toBe(true);
  expect(await runs('theirstack', '2026-12-10')).toEqual(all.slice(0, 5));
});
test('no site or studio is read more than twice a day, all together and at other times each day', async () => {
  expect((await db.query(`select via from public.job_times where every_minutes < 480 order by via`)).rows).toEqual([{ via: 'linkedin' }, { via: 'theirstack' }]);
  const daily = ['bebity', 'fantastic', 'gamesjobsindex', 'reddit'];
  const seen = new Set<string>();
  for (let day = 1; day <= 28; day++) {
    const on = `2026-12-${String(day).padStart(2, '0')}`;
    const [first, ...others] = await Promise.all(daily.map((via) => runs(via, on)));
    expect(first).toHaveLength(1);
    for (const other of others) expect(other).toEqual(first);
    const [twice, ...same] = (await Promise.all(['workwithindies', 'gamejobs', 'remotegamejobs', 'studios'].map((via) => runs(via, on)))) as [string[], ...string[][]];
    for (const other of same) expect(other).toEqual(twice);
    expect([twice.length, twice[0]]).toEqual([2, first![0]]);
    const [one, two] = twice.map((at) => at.slice(11)) as [string, string];
    expect([one >= '06:00' && one < '10:00', two >= '14:00' && two < '18:00']).toEqual([true, true]);
    seen.add(one);
  }
  expect(seen.size).toBeGreaterThan(15);
});
test('runs at its times, and as soon as it can when it missed one', async () => {
  await times('theirstack', '09:00', '21:00');
  const [nine, noon, , six, last] = (await runs('theirstack')) as [string, string, string, string, string];
  expect(await isTime('theirstack', after(nine, 1), after(noon, -1))).toBe(false);
  expect(await isTime('theirstack', after(nine, 1), noon)).toBe(true);
  expect(await isTime('theirstack', after(nine, 1), after(noon, 60))).toBe(true);
  expect(await isTime('theirstack', after(last, 1), '2026-12-27 08:59')).toBe(false);
  expect(await isTime('theirstack', after(six, 1), '2026-12-27 00:30')).toBe(true);
  const [daily] = (await runs('fantastic')) as [string];
  expect(await isTime('fantastic', '2026-12-25 12:00', after(daily, -1))).toBe(false);
  expect(await isTime('fantastic', '2026-12-25 12:00', after(daily, 1))).toBe(true);
  expect(await isTime('fantastic', '2026-12-25 12:00', '2026-12-26 23:00')).toBe(true);
});
test('without times it runs all day, and never in the quiet time', async () => {
  await quiet('23:00', '06:00');
  const [first] = (await runs('theirstack', '2026-12-27')) as [string];
  expect((await runs('theirstack', '2026-12-27')).map((at) => at.slice(11, 13))).toEqual(['06', '09', '12', '15', '18', '21']);
  // The runs of the quiet time weren't missed.
  expect(await isTime('theirstack', '2026-12-26 22:00', after(first, -1))).toBe(false);
  expect(await isTime('theirstack', '2026-12-26 22:00', first)).toBe(true);
  // One missed right before it waits for its end.
  expect(await isTime('theirstack', '2026-12-26 20:59', '2026-12-26 23:00')).toBe(false);
  expect(await isTime('theirstack', '2026-12-26 20:59', '2026-12-27 06:00')).toBe(true);
  expect(await isOpen('2026-12-26 22:59')).toBe(true);
  expect(await isOpen('2026-12-26 23:00')).toBe(false);
  expect(await isOpen('2026-12-27 05:59')).toBe(false);
  expect(await isOpen('2026-12-27 06:00')).toBe(true);
  await db.exec(`update public.job_search set quiet_from = '12:00', quiet_to = '14:00'`);
  expect([await isOpen('2026-12-27 11:59'), await isOpen('2026-12-27 12:00'), await isOpen('2026-12-27 14:00')]).toEqual([true, false, true]);
});
test('a time is changed for all that are read as often', async () => {
  const set = async () => Object.fromEntries((await db.query<{ via: string; at: string }>(`select via, coalesce(to_char(first_run, 'HH24'), '') || '-' || coalesce(to_char(last_run, 'HH24'), '') as at from public.job_times order by via`)).rows.map(({ via, at }) => [via, at]));
  await times('fantastic', '09:00', null);
  await times('theirstack', '08:00', '20:00');
  expect(await set()).toEqual({ bebity: '09-', fantastic: '09-', gamesjobsindex: '09-', reddit: '09-', workwithindies: '09-17', gamejobs: '09-17', remotegamejobs: '09-17', studios: '09-17', theirstack: '08-20', linkedin: '-' });
  await times('studios', '10:00', null);
  expect(await set()).toMatchObject({ fantastic: '10-', workwithindies: '10-18', theirstack: '08-20' });
});
test('tells when each one is next read', async () => {
  const all = async (user = OWNER) => Object.fromEntries((await runAs<{ via: string; next_at: Date | null }>(db, user, 'select * from public.job_next_reads()')).map(({ via, next_at }) => [via, next_at]));
  // Nothing is planned for the studios without one.
  expect((await all()).studios).toBeNull();
  await db.exec(`insert into public.job_boards (system, slug, name) values ('lever', 'tidepool', 'Tidepool'); update public.job_alerts set linkedin_next_at = now() + interval '6 minutes'`);
  const told = await all();
  // It's the first moment that's due, and not a second before.
  for (const via of ['bebity', 'fantastic', 'gamejobs', 'gamesjobsindex', 'reddit', 'remotegamejobs', 'studios', 'theirstack', 'workwithindies']) {
    const [row] = (await db.query<{ is: boolean; was: boolean; ahead: boolean }>(`select public.job_is_time($1, $2) as is, public.job_is_time($1, $2::timestamptz - interval '1 second') as was, $2::timestamptz > now() as ahead`, [via, told[via]])).rows;
    expect([via, row]).toEqual([via, { is: true, was: false, ahead: true }]);
  }
  expect([told.gamejobs, told.remotegamejobs]).toEqual([told.studios, told.studios]);
  expect(told.fantastic).toEqual(told.gamesjobsindex);
  const minutes = (at: Date | null | undefined) => Math.round((at!.getTime() - Date.now()) / 60_000) || 0;
  expect(minutes(told.linkedin)).toBe(6);
  // In the quiet time, it's when that ends.
  await db.exec(`update public.job_search set quiet_from = (public.job_local(now()) - interval '1 hour')::time, quiet_to = (public.job_local(now()) + interval '1 hour')::time`);
  expect(minutes((await all()).linkedin)).toBe(60);
  await db.exec(`update public.job_search set quiet_from = null, quiet_to = null; update public.job_times set counted_from = now() - interval '2 days' where via = 'gamejobs'`);
  expect(minutes((await all()).gamejobs)).toBe(0);
  expect([Object.keys(await all(ADMIN)), Object.keys(await all(EDITOR))]).toEqual([['studios'], []]);
});
test("LinkedIn's emails are read from the first run to the last", async () => {
  await times('linkedin', '08:00', '23:50');
  expect([await isOpen('2026-12-26 07:59'), await isOpen('2026-12-26 08:00'), await isOpen('2026-12-26 23:59'), await isOpen('2026-12-27 00:00')]).toEqual([false, true, true, false]);
});
test('takes no time that breaks the rules', async () => {
  await quiet('23:00', '06:00');
  await times('theirstack', '09:00', '21:00');
  for (const last of ['20:00', '09:00', '06:00']) await expect(times('theirstack', '09:00', last)).rejects.toThrow('one of the runs after the first');
  await expect(times('theirstack', '05:00', '20:00')).rejects.toThrow('quiet time');
  await expect(times('theirstack', '09:30', '21:30')).rejects.toThrow('on the hour');
  await expect(times('reddit', '13:00', null)).rejects.toThrow('start by 12:00');
  // The second read of Work With Indies would be in it.
  await expect(times('reddit', '12:00', null)).rejects.toThrow('quiet time');
  await expect(times('theirstack', '08:00', '23:00')).rejects.toThrow('quiet time');
  await expect(times('theirstack', '09:00', null)).rejects.toThrow('both');
  await expect(times('fantastic', null, null)).rejects.toThrow('once or twice a day');
  await expect(times('fantastic', '09:00', '10:00')).rejects.toThrow('once or twice a day');
  await expect(times('nobody', null, null)).rejects.toThrow('no such source');
  // It names the ones in the way, and stays as it was.
  await expect(quiet('21:00', '09:30')).rejects.toThrow('bebity, fantastic, gamejobs, gamesjobsindex, reddit, remotegamejobs, studios, theirstack, workwithindies');
  await expect(quiet('21:00', null)).rejects.toThrow('job_search_quiet');
  await expect(quiet('21:00', '21:00')).rejects.toThrow('job_search_quiet');
  expect(await one('select quiet_from, quiet_to from public.job_search')).toEqual({ quiet_from: '23:00:00', quiet_to: '06:00:00' });
  await quiet(null, null);
});
test('changing a time starts nothing', async () => {
  await db.exec(`update public.job_times set counted_from = now() - interval '2 days'`);
  expect((await one<{ n: number }>('select count(*)::int as n from public.discover_services_due()')).n).toBe(3);
  await quiet(null, null);
  expect(await next()).toBeNull();
  await db.exec(`update public.job_times set counted_from = now() - interval '2 days' where via = 'theirstack'`);
  await times('theirstack', '00:00', '21:00');
  expect(await next()).toBeNull();
  expect((await db.query('select * from net.calls')).rows).toEqual([]);
});
test('a search by hand runs in the quiet time, leaves the times as they are and says what it found', async () => {
  // All of the day but a minute that's far from now.
  await db.exec(`update public.job_search set quiet_from = (public.job_local(now()) + interval '12 hours')::time, quiet_to = (public.job_local(now()) + interval '11 hours 59 minutes')::time; update public.job_times set counted_from = now() - interval '1 hour'`);
  const before = await one('select counted_from from public.job_times where via = $1', ['theirstack']);
  expect(await next()).toBeNull();
  await search('theirstack');
  expect((await db.query('select * from net.calls')).rows).toHaveLength(1);
  await expect(search('theirstack')).rejects.toThrow('already searching');
  expect(await next()).toMatchObject({ via: 'theirstack', today: (await one<{ day: string }>(`select to_char(public.job_local(now()), 'YYYY-MM-DD') as day`)).day });
  await expect(search('theirstack')).rejects.toThrow('already searching');
  await read('theirstack', { jobs: [job(1), job(2)] });
  expect(await state('theirstack')).toEqual({ asked: false, result: '2 new jobs' });
  expect(await one('select counted_from from public.job_times where via = $1', ['theirstack'])).toEqual(before);
  await search('theirstack');
  expect(await state('theirstack')).toEqual({ asked: true, result: null });
  await next();
  await read('theirstack', { note: "Today's share is used up" });
  expect((await state('theirstack')).result).toBe("Today's share is used up");
  // A run of the schedule has nobody to tell.
  await db.exec(`update public.job_times set result = null; update public.job_search set quiet_from = null, quiet_to = null; update public.job_times set counted_from = now() - interval '2 days' where via = 'theirstack'`);
  expect(await next()).toMatchObject({ via: 'theirstack' });
  await read('theirstack', { jobs: [job(3)] });
  expect((await state('theirstack')).result).toBeNull();
});
test('one that takes long tells when all of it is there', async () => {
  await search('bebity');
  await next();
  const run = { name: 'games home', run: 'run1', at: '2026-12-26T09:00:00Z' };
  await read('bebity', { pending: [run] });
  await expect(search('bebity')).rejects.toThrow('already searching');
  // What it found is collected in the quiet time too.
  await db.exec(`update public.job_services set busy_until = now(); update public.job_search set quiet_from = '00:00', quiet_to = '23:59:59'`);
  await next();
  await read('bebity', { jobs: [job(1)], pending: [run] });
  expect((await state('bebity')).result).toBeNull();
  await db.exec(`update public.job_services set busy_until = now()`);
  await next();
  await read('bebity', { jobs: [job(2)] });
  expect((await state('bebity')).result).toBe('2 new jobs');
});
test('searching all skips what is off, and the studios take as many runs as they need', async () => {
  await db.exec(`insert into public.job_boards (system, slug, name, is_new, read_at, is_on) select 'lever', 'studio-' || n, 'Studio ' || n, false, now() - interval '1 minute', n < 71 from generate_series(1, 71) n;
    update public.job_services set is_on = false where via = 'fantastic'; update public.job_services set has_key = false where via = 'bebity'`);
  await search(null);
  expect((await db.query('select via from public.job_times where asked_at is not null order by via')).rows).toEqual([{ via: 'studios' }, { via: 'theirstack' }]);
  expect([await boards(), (await state('studios')).asked]).toEqual([60, true]);
  expect([await boards(), (await state('studios')).asked]).toEqual([10, false]);
  expect(await boards()).toBe(0);
  await expect(search('fantastic')).rejects.toThrow("It's off");
  await expect(search('linkedin')).rejects.toThrow("It's off");
  await db.exec('update public.job_search set is_on = false');
  await expect(search(null)).rejects.toThrow('paused');
});
test("the studios' run is over once all were taken, and then the next one is told", async () => {
  await db.exec(`insert into public.job_boards (system, slug, name, is_new, read_at) select 'lever', 'studio-' || n, 'Studio ' || n, false, now() - interval '3 days' from generate_series(1, 70) n; update public.job_times set counted_from = now() - interval '2 days' where via = 'studios'`);
  const isAhead = async () => (await runAs<{ is: boolean }>(db, OWNER, `select next_at > now() as is from public.job_next_reads() where via = 'studios'`))[0]!.is;
  expect([await isAhead(), await boards(), await isAhead(), await boards(), await isAhead(), await boards()]).toEqual([false, 60, false, 10, true, 0]);
});
test("LinkedIn's emails can be read by hand too", async () => {
  await db.exec(`update public.job_alerts set reads_linkedin = true, script_url = 'https://script.google.com/macros/s/x/exec', linkedin_next_at = 'infinity'`);
  const inbox = async () => (await runAsService<{ got: object | null }>(db, 'select public.discover_inbox($1) as got', [key]))[0]!.got;
  expect(await inbox()).toBeNull();
  await search('linkedin');
  expect(await inbox()).toHaveProperty('since');
  expect(await inbox()).toBeNull();
  await runAsService(db, `select public.discover_inbox_read($1, '[]', '[]', 0, null)`, [key]);
  expect(await state('linkedin')).toEqual({ asked: false, result: 'No new jobs' });
});
test("Admins only see the studios' times and search them, and Editors nothing", async () => {
  const seen = async (user: string) => (await runAs<{ via: string }>(db, user, 'select via from public.job_times order by via')).map(({ via }) => via);
  expect([await seen(OWNER), await seen(ADMIN), await seen(EDITOR)]).toEqual([['bebity', 'fantastic', 'gamejobs', 'gamesjobsindex', 'linkedin', 'reddit', 'remotegamejobs', 'studios', 'theirstack', 'workwithindies'], ['studios'], []]);
  await db.exec(`insert into public.job_boards (system, slug, name) values ('lever', 'tidepool', 'Tidepool')`);
  await search('studios', ADMIN);
  for (const via of ['theirstack', 'linkedin', null]) await expect(search(via, ADMIN)).rejects.toThrow('Only the Owner');
  // The studios' times are the ones of the Owner's sources too.
  for (const via of ['theirstack', 'studios']) await expect(times(via, '09:00', null, ADMIN)).rejects.toThrow('Only the Owner');
  await expect(quiet('23:00', '06:00', ADMIN)).rejects.toThrow('Only the Owner');
  await expect(search('studios', EDITOR)).rejects.toThrow('Only the Owner and Admins');
  await expect(runAs(db, OWNER, `update public.job_times set first_run = '09:00'`)).rejects.toThrow('permission denied');
});
