/**
 * Emails about new jobs: what one says, the script in the Google account that sends it, and what the
 * database hands out. Every job, address and key here is made up.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { type Alert, type AlertJob, mailOf, sendAlert } from '../supabase/functions/discover/alerts.ts';
import { freshDb, runAs, runAsService } from './db.ts';
import { google, KEY, SCRIPT } from './google.ts';

const job = (over: Partial<AlertJob> = {}): AlertJob => ({ id: '1', url: 'https://jobs.test/1?a=1&b=2', title: 'Tester', company: 'Tidepool', place: 'Coral City', pay: '', fit: 4, notes: '', isWaiting: false, reach: 'open', why: "It's in Coral City", warnings: [], ...over });
const alert = (over: Partial<Alert> = {}): Alert => ({ url: SCRIPT, key: KEY, to: ['a@x.test', 'b@x.test'], isTest: false, jobs: [job()], ...over });

describe('the email', () => {
  test('has one job in its subject, and what matters about it inside', () => {
    const { subject, text } = mailOf(alert({ jobs: [job({ pay: '10 pearls', fit: 5, notes: 'All of it.', warnings: ['Asks for 3 years of experience'] })] }));
    expect(subject).toBe('★★★★★ Tester at Tidepool');
    expect(text).toBe("★★★★★ Tester at Tidepool\nCoral City · 10 pearls\nAll of it.\nPossible from Brazil: It's in Coral City\n⚠ Asks for 3 years of experience\nhttps://jobs.test/1?a=1&b=2");
  });
  test('says that the stars wait for a yes, when some do', () => {
    const { text, html } = mailOf(alert({ jobs: [job(), job({ isWaiting: true })] }));
    for (const one of [text, html]) expect(one).toMatch(/The stars are what Claude suggests, and wait for a yes on the Changes page\.(<\/p>)?$/);
    expect(mailOf(alert()).text).not.toContain('Claude');
  });
  test('counts several jobs and names some of the companies', () => {
    const at = (company: string) => job({ company });
    expect(mailOf(alert({ jobs: ['A', 'A', 'B'].map(at) })).subject).toBe('3 good jobs: A, B');
    expect(mailOf(alert({ jobs: ['A', 'B', 'C', 'D', 'E'].map(at) })).subject).toBe('5 good jobs: A, B, C and 2 more');
  });
  test("shows a stranger's text as text", () => {
    const { subject, html } = mailOf(alert({ jobs: [job({ title: 'Tester\r\n<img src=x>', url: 'https://jobs.test/"><b>', why: '<script>', notes: '<script>' })] }));
    expect(subject).toBe('★★★★ Tester <img src=x> at Tidepool');
    expect(html).not.toMatch(/<img|<b>|<script/);
  });
});

describe('the script', () => {
  test('sends one email to everyone', async () => {
    const { sent, fetch } = google();
    await sendAlert(alert(), { fetch });
    expect(sent).toMatchObject([{ to: 'a@x.test,b@x.test', subject: '★★★★ Tester at Tidepool', name: 'Egito Job Alerts' }]);
  });
  test('sends nothing without its key, or before it has one', async () => {
    for (const [own, given] of [[KEY, 'cd'.repeat(32)], [KEY, null], [null, null], [null, undefined]] as const) {
      const { sent, fetch } = google({ key: own });
      await expect(sendAlert(alert({ key: given as string }), { fetch })).rejects.toThrow("The key isn't the one this script has");
      expect(sent).toEqual([]);
    }
  });
  test('makes a key that the database takes, and keeps it', () => {
    const { script, saved, logged } = google({ key: null });
    script.start();
    const { key } = saved;
    script.start();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.key).toBe(key);
    expect(logged[1]).toContain(key);
  });
  test('says what went wrong', async () => {
    await expect(sendAlert(alert(), { fetch: google({ fails: true }).fetch })).rejects.toThrow('too many times for one day');
    await expect(sendAlert(alert(), { fetch: async () => new Response('<html>Sign in</html>') })).rejects.toThrow('deployed as a web app');
  });
});

describe('the database', () => {
  const OWNER = '00000000-0000-0000-0000-00000000000a';
  const ADMIN = '00000000-0000-0000-0000-00000000000b';
  const EDITOR = '00000000-0000-0000-0000-00000000000e';
  let db: PGlite;
  let key: string;
  const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;
  const next = async () => (await runAsService<{ got: Alert | null }>(db, 'select public.discover_alert($1) as got', [key]))[0]!.got;
  const done = (sent: Alert, problem: string | null = null) => runAsService(db, 'select public.discover_alerted($1, $2, $3)', [key, sent.jobs.map(({ id }) => id), problem]);
  const queue = (many: number) => db.query(`insert into public.jobs (lane, company, title, url, reach, fit, alert_at) select 'board', 'Tidepool', 'Tester ' || n, 'https://jobs.test/' || n, 'open', 4, now() - interval '10 minutes' from generate_series(1, $1::int) n`, [many]);
  const calls = async () => (await one<{ n: number }>('select count(*)::int as n from net.calls')).n;

  beforeAll(async () => {
    db = await freshDb();
    await db.query(`insert into auth.users (id, email) values ($1, 'a@x.test'), ($2, 'b@x.test'), ($3, 'e@x.test')`, [OWNER, ADMIN, EDITOR]);
    await db.query(`insert into public.portfolio_members (user_id, role, email, display_name) values ($1, 'owner', 'a@x.test', 'A'), ($2, 'admin', 'b@x.test', 'B'), ($3, 'editor', 'e@x.test', 'E')`, [OWNER, ADMIN, EDITOR]);
    key = (await one<{ decrypted_secret: string }>(`select decrypted_secret from vault.decrypted_secrets where name = 'discover_key'`)).decrypted_secret;
  });
  beforeEach(async () => {
    await db.exec(`truncate public.jobs, public.job_boards cascade; truncate net.calls;
      update public.job_search set function_url = 'https://project.test/discover', is_on = true;
      update public.job_alerts set script_url = null, send_to = '{}', test_asked_at = null, wait_until = '-infinity', sent_at = null, error = null;`);
    await runAs(db, OWNER, 'select public.job_alerts_connect($1, $2)', [SCRIPT, KEY]);
    await runAs(db, OWNER, `update public.job_alerts set send_to = '{a@x.test,b@x.test}'`);
  });

  test('hands out what waits once, and starts the function for it alone', async () => {
    await db.exec('select public.discover_start()');
    expect([await calls(), await next()]).toEqual([0, null]);
    await queue(2);
    await db.exec('select public.discover_start()');
    expect(await calls()).toBe(1);
    const mail = (await next())!;
    expect(mail).toMatchObject({ url: SCRIPT, key: KEY, to: ['a@x.test', 'b@x.test'], isTest: false, jobs: [{ title: 'Tester 1' }, { title: 'Tester 2' }] });
    // Another run at the same time.
    expect(await next()).toBeNull();
    await done(mail);
    expect(await next()).toBeNull();
    expect(await one('select count(*)::int as sent from public.jobs where alerted_at is not null')).toEqual({ sent: 2 });
  });
  test('sends 40 at most, and the rest in the next one', async () => {
    await queue(45);
    const first = (await next())!;
    await done(first);
    expect([first.jobs.length, (await next())!.jobs.length]).toEqual([40, 5]);
  });
  test('leaves out jobs someone moved on from, and waits while the search is off or nobody gets them', async () => {
    await queue(2);
    await db.exec(`update public.jobs set blockers = '[{"text": "Asks for German", "level": "high"}]'; update public.jobs set status = 'skipped' where title = 'Tester 1'; update public.job_search set is_on = false`);
    expect(await next()).toBeNull();
    await db.exec(`update public.job_search set is_on = true; update public.job_alerts set send_to = '{}'`);
    expect(await next()).toBeNull();
    await db.exec(`update public.job_alerts set send_to = '{a@x.test}'`);
    expect((await next())!.jobs.map(({ title, warnings }) => [title, warnings])).toEqual([['Tester 2', ['Asks for German']]]);
  });
  test('tries again 10 minutes after a problem, and shows it until then', async () => {
    await queue(1);
    await done((await next())!, 'Too many');
    expect(await next()).toBeNull();
    expect(await one('select error, extract(epoch from wait_until - now())::int / 60 >= 9 as waits from public.job_alerts')).toEqual({ error: 'Too many', waits: true });
    await db.exec(`update public.job_alerts set wait_until = now()`);
    await done((await next())!);
    expect(await one('select error, sent_at is not null as sent from public.job_alerts')).toEqual({ error: null, sent: true });
  });
  test('a test goes out right away, even with the search off, and takes no job with it', async () => {
    await queue(1);
    await db.exec('update public.job_search set is_on = false');
    await runAs(db, OWNER, 'select public.job_alerts_test()');
    expect(await calls()).toBe(1);
    const mail = (await next())!;
    expect(mail).toMatchObject({ isTest: true, jobs: [] });
    await done(mail);
    await db.exec('update public.job_search set is_on = true');
    expect((await next())!.jobs).toHaveLength(1);
  });
  test('a test needs somewhere to go', async () => {
    await db.exec(`update public.job_alerts set send_to = '{}'`);
    await expect(runAs(db, OWNER, 'select public.job_alerts_test()')).rejects.toThrow('needs the script and an address');
    await db.exec(`update public.job_search set function_url = null`);
    await expect(runAs(db, OWNER, 'select public.job_alerts_test()')).rejects.toThrow("isn't loaded yet");
  });
  test('takes a new script with its key, and only from Google', async () => {
    const other = 'cd'.repeat(32);
    await runAs(db, OWNER, 'select public.job_alerts_connect($1, $2)', [`${SCRIPT.slice(0, -5)}2/exec`, other]);
    await queue(1);
    expect(await next()).toMatchObject({ url: `${SCRIPT.slice(0, -5)}2/exec`, key: other });
    for (const address of ['https://elsewhere.test/exec', 'https://script.google.com.x.test/macros/s/a/exec', 'https://script.google.com/macros/s/a/dev']) {
      await expect(runAs(db, OWNER, 'select public.job_alerts_connect($1, $2)', [address, KEY])).rejects.toThrow('check constraint');
    }
    for (const wrong of ['short', null]) await expect(runAs(db, OWNER, 'select public.job_alerts_connect($1, $2)', [SCRIPT, wrong])).rejects.toThrow("isn't a key");
  });
  test('takes only email addresses', async () => {
    for (const wrong of ['someone', 'a@x.test,b@x.test', 'A <a@x.test>', 'a@x.test\nBcc: b@x.test', '']) {
      await expect(runAs(db, OWNER, 'update public.job_alerts set send_to = array[$1]', [wrong])).rejects.toThrow('check constraint');
    }
  });
  test('only the Owner sees and changes it, and nobody reads the key', async () => {
    for (const user of [ADMIN, EDITOR]) {
      expect(await runAs(db, user, 'select * from public.job_alerts')).toEqual([]);
      expect(await runAs(db, user, `update public.job_alerts set send_to = '{c@x.test}' returning id`)).toEqual([]);
      await expect(runAs(db, user, 'select public.job_alerts_test()')).rejects.toThrow('Only the Owner');
      await expect(runAs(db, user, 'select public.job_alerts_connect($1, $2)', [SCRIPT, KEY])).rejects.toThrow('Only the Owner');
    }
    await expect(runAs(db, null, 'select * from public.job_alerts')).rejects.toThrow('permission denied');
    await expect(runAs(db, OWNER, `update public.job_alerts set script_url = 'https://script.google.com/macros/s/x/exec'`)).rejects.toThrow('permission denied');
    for (const user of [null, OWNER]) await expect(runAs(db, user, 'select public.discover_alert($1)', [key])).rejects.toThrow('permission denied');
    await expect(runAsService(db, `select public.discover_alert('wrong')`)).rejects.toThrow("isn't the key");
  });
  test('open panels hear how it went', async () => {
    await db.exec('delete from realtime.messages');
    await queue(1);
    await done((await next())!);
    expect((await db.query(`select 1 from realtime.messages where event = 'search'`)).rows).toHaveLength(1);
  });
});
