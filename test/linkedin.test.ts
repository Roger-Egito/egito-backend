/**
 * LinkedIn's alert emails: the jobs in one, the script that hands them over, and what the database
 * does with them. Every job, company and address here is made up.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Rules } from '../supabase/functions/discover/filter.ts';
import { type Inbox, jobsIn, readInbox } from '../supabase/functions/discover/linkedin.ts';
import type { Sorted } from '../supabase/functions/discover/sort.ts';
import { freshDb, runAs, runAsService } from './db.ts';
import { google, KEY, SCRIPT } from './google.ts';

type MailJob = Sorted['jobs'][number];
const RULES: Rules = {
  home: ['Atlantis'],
  fields: { games: { titles: [], not: ['artist*'], unsure: true }, ai: { titles: ['prompt*'], not: [], unsure: false }, other: { titles: ['tester*', 'game*'], not: ['artist*'], unsure: false } },
  core: ['designer*', 'tester*'],
  senior: ['senior'],
  high: ['director*'],
  years: 5,
};
const LINE = '-'.repeat(57);
const link = (id: number, word = 'View job') => `${word}: https://www.linkedin.com/comm/jobs/view/${id}/?trackingId=a%3D%3D&refId=b&trk=eml-email_job_alert_digest_01-${id + 7}`;
const ENGLISH = ['Your job alert for tester in Atlantis', '2 new jobs match your preferences.', '', 'Game Tester', 'Tidepool', 'Atlantis (Remote)', '', 'This company is actively hiring', '2 connections', 'Fast growing', link(4000000001), '', LINE, '', 'Senior Tester', 'Driftwood', 'Coral City, Atlantis (Hybrid)', link(4000000002), '', LINE, '', 'See all jobs on LinkedIn: https://www.linkedin.com/comm/jobs/search?keywords=tester', '', 'Unsubscribe: https://www.linkedin.com/comm/psettings'].join('\r\n');

describe('an alert email', () => {
  test('gives its jobs, with an address that has nothing about me in it', () => {
    expect(jobsIn(ENGLISH)).toEqual({
      unread: 0,
      jobs: [
        { id: '4000000001', title: 'Game Tester', company: 'Tidepool', place: 'Atlantis (Remote)', url: 'https://www.linkedin.com/jobs/view/4000000001' },
        { id: '4000000002', title: 'Senior Tester', company: 'Driftwood', place: 'Coral City, Atlantis (Hybrid)', url: 'https://www.linkedin.com/jobs/view/4000000002' },
      ],
    });
  });
  test('reads the same in another language', () => {
    const mail = ['Seu alerta de vaga para tester em Atlantis', 'Tester', 'Tidepool', 'Atlantis (Remoto)', '', 'Candidatura simplificada', link(4000000001, 'Ver vaga')].join('\n');
    expect(jobsIn(mail).jobs).toMatchObject([{ title: 'Tester', company: 'Tidepool', place: 'Atlantis (Remoto)' }]);
  });
  test('keeps a job once when it has several links', () => {
    expect(jobsIn(`Tester\nTidepool\nAtlantis\n${link(1)}\n${link(1, 'Apply')}`)).toMatchObject({ jobs: [{ id: '1' }], unread: 0 });
    expect(jobsIn(`${link(1, 'Logo')}\nTester\nTidepool\nAtlantis\n${link(1)}`)).toMatchObject({ jobs: [{ id: '1' }], unread: 0 });
  });
  test("counts a job it can't read instead of guessing, and doesn't take the one before", () => {
    expect(jobsIn(`Tester\nTidepool\nAtlantis\n${link(1)}\n\nTester\nTidepool\n${link(2)}`)).toMatchObject({ jobs: [{ id: '1' }], unread: 1 });
  });
  test("leaves out links that aren't to a job on LinkedIn", () => {
    for (const url of ['https://www.linkedin.com/comm/jobs/search?keywords=1', 'https://linkedin.com.x.test/jobs/view/1', 'https://x.test/?to=linkedin.com/jobs/view/1']) expect(jobsIn(`Tester\nTidepool\nAtlantis\n${url}`)).toEqual({ jobs: [], unread: 0 });
  });
});

describe('reading the inbox', () => {
  const inbox = (over: Partial<Inbox> = {}): Inbox => ({ url: SCRIPT, key: KEY, since: '2026-12-25T00:00:00Z', rules: RULES, fields: {}, ...over });
  const mail = (body: string, over = {}) => ({ from: 'LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>', at: '2026-12-26T09:00:00Z', body, ...over });

  test("gets only LinkedIn's alerts, from the asked moment on", async () => {
    const { fetch, searched } = google({ mails: [mail(ENGLISH), mail(`Game Tester\nOld\nAtlantis\n${link(5)}`, { at: '2026-12-24T09:00:00Z' }), mail(`Game Tester\nFake\nAtlantis\n${link(6)}`, { from: '"jobalerts-noreply@linkedin.com" <someone@x.test>' })] });
    const { jobs } = await readInbox(inbox(), { fetch });
    expect(searched).toEqual([`from:jobalerts-noreply@linkedin.com after:${Date.parse('2026-12-25T00:00:00Z') / 1000}`]);
    expect(jobs.map(({ company }) => company)).toEqual(['Tidepool', 'Driftwood']);
  });
  test('needs the key', async () => {
    const { fetch, searched } = google({ mails: [mail(ENGLISH)] });
    await expect(readInbox(inbox({ key: 'cd'.repeat(32) }), { fetch })).rejects.toThrow("isn't the one");
    expect(searched).toEqual([]);
  });
  test('filters by the kind of company, and says that the post was not read', async () => {
    const body = [['Level Designer', 'Tidepool', 1], ['Level Designer', 'A Bank', 2], ['Game Artist', 'A Bank', 3], ['Game Director', 'A Bank', 4], ['Tester', 'A Bank', 5]].map(([title, company, id]) => `${title}\n${company}\nAtlantis\n${link(Number(id))}\n`).join('\n') + `\nTester\nFar Away\nNorway (Remote)\n${link(6)}`;
    const { jobs } = await readInbox(inbox({ fields: { tidepool: 'games' } }), { fetch: google({ mails: [mail(body)] }).fetch });
    expect(jobs.map(({ title, company, alert }) => [title, company, alert])).toEqual([['Level Designer', 'Tidepool', true], ['Game Director', 'A Bank', false], ['Tester', 'A Bank', true]]);
    expect(jobs[0]).toMatchObject({ reach: 'open', warnings: [{ text: "Only LinkedIn's title and place were checked, not the post", level: 'low' }] });
  });
  test('says so when the emails look different now', async () => {
    await expect(readInbox(inbox(), { fetch: google({ mails: [mail('Something new')] }).fetch })).rejects.toThrow("don't look like before");
    expect(await readInbox(inbox(), { fetch: google().fetch })).toEqual({ jobs: [], misses: [], unread: 0 });
  });
});

describe('the database', () => {
  const OWNER = '00000000-0000-0000-0000-00000000000a';
  const ADMIN = '00000000-0000-0000-0000-00000000000b';
  let db: PGlite;
  let key: string;
  const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;
  const next = async () => (await runAsService<{ got: Inbox | null }>(db, 'select public.discover_inbox($1) as got', [key]))[0]!.got;
  const done = async (jobs: Partial<MailJob>[], unread = 0, problem: string | null = null) => (await runAsService<{ n: number }>(db, 'select public.discover_inbox_read($1, $2, $3, $4, $5) as n', [key, JSON.stringify(jobs), '[]', unread, problem]))[0]!.n;
  const job = (over: Partial<MailJob> = {}): Partial<MailJob> => ({ company: 'Tidepool', title: 'Tester', url: 'https://www.linkedin.com/jobs/view/1', place: 'Atlantis', text: '', reach: 'open', why: "It's in Atlantis", warnings: [{ text: 'x', level: 'low' }], alert: true, ...over });

  beforeAll(async () => {
    db = await freshDb();
    await db.query(`insert into auth.users (id, email) values ($1, 'a@x.test'), ($2, 'b@x.test')`, [OWNER, ADMIN]);
    await db.query(`insert into public.portfolio_members (user_id, role, display_name) values ($1, 'owner', 'A'), ($2, 'admin', 'B')`, [OWNER, ADMIN]);
    key = (await one<{ decrypted_secret: string }>(`select decrypted_secret from vault.decrypted_secrets where name = 'discover_key'`)).decrypted_secret;
  });
  beforeEach(async () => {
    await db.exec(`truncate public.jobs, public.job_boards cascade; truncate net.calls;
      update public.job_search set rules = '${JSON.stringify(RULES)}', function_url = 'https://project.test/discover', is_on = true;
      insert into public.job_boards (system, slug, name, next_at) values ('lever', 'tidepool', 'Tidepool', 'infinity');
      update public.job_alerts set reads_linkedin = false, linkedin_next_at = '-infinity', linkedin_read_at = null, linkedin_error = null, linkedin_unread = 0;`);
    await runAs(db, OWNER, 'select public.job_alerts_connect($1, $2)', [SCRIPT, KEY]);
    await runAs(db, OWNER, 'update public.job_alerts set reads_linkedin = true');
  });

  test('is read every 10 minutes, and only while it is on', async () => {
    await db.exec('select public.discover_start()');
    expect(await one('select count(*)::int as n from net.calls')).toEqual({ n: 1 });
    expect(await next()).toMatchObject({ url: SCRIPT, key: KEY, fields: { tidepool: 'games' }, rules: { years: 5 } });
    expect(await next()).toBeNull();
    expect(await one('select extract(epoch from linkedin_next_at - now())::int / 60 as wait from public.job_alerts')).toEqual({ wait: 9 });
    for (const off of ['update public.job_alerts set reads_linkedin = false', 'update public.job_alerts set reads_linkedin = true; update public.job_search set is_on = false']) {
      await db.exec(`update public.job_alerts set linkedin_next_at = now(); ${off}`);
      expect(await next()).toBeNull();
    }
  });
  test('starts a day before the last time that worked', async () => {
    const back = async () => (await one<{ hours: number }>(`select round(extract(epoch from now() - $1::timestamptz) / 3600)::int as hours`, [(await next())!.since])).hours;
    expect(await back()).toBe(24);
    await db.exec(`update public.job_alerts set linkedin_next_at = now(), linkedin_read_at = now() - interval '3 days'`);
    expect(await back()).toBe(96);
    await done([], 0, 'No answer');
    await db.exec('update public.job_alerts set linkedin_next_at = now()');
    expect(await back()).toBe(96);
  });
  test('saves a job once, also when its studio is followed', async () => {
    expect(await done([job(), job({ url: 'https://www.linkedin.com/jobs/view/2', company: 'A Bank' }), job({ url: 'https://www.linkedin.com/jobs/view/3', company: 'tidepool ' })])).toBe(2);
    expect(await done([job()])).toBe(0);
    expect(await one(`select lane, source, status, blockers, alert_at is not null as alerts from public.jobs where company = 'A Bank'`)).toEqual({ lane: 'email', source: 'LinkedIn', status: 'new', blockers: [{ text: 'x', level: 'low' }], alerts: true });
  });
  test('open panels hear of a problem, and not of each reading', async () => {
    await db.exec('delete from realtime.messages');
    const heard = async () => (await db.query(`select 1 from realtime.messages where event = 'search'`)).rows.length;
    await next();
    await done([]);
    expect(await heard()).toBe(0);
    await done([], 2, 'No answer');
    expect(await heard()).toBe(1);
    expect(await one('select linkedin_error, linkedin_unread from public.job_alerts')).toEqual({ linkedin_error: 'No answer', linkedin_unread: 2 });
  });
  test('only the Owner turns it on, and only the function reads', async () => {
    expect(await runAs(db, ADMIN, 'update public.job_alerts set reads_linkedin = false returning id')).toEqual([]);
    await expect(runAs(db, OWNER, 'select public.discover_inbox($1)', [key])).rejects.toThrow('permission denied');
    await expect(runAsService(db, `select public.discover_inbox('wrong')`)).rejects.toThrow("isn't the key");
  });
});
