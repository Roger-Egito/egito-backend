/**
 * Where jobs are found: the services that sell job posts, every source of a job, the jobs that
 * didn't pass the filter, and who rejected one. Every job, company and person here is made up, and
 * the answers of the services have the fields their docs say.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Rules } from '../supabase/functions/discover/filter.ts';
import { countryOf, type DueService, leftToday, readService } from '../supabase/functions/discover/services.ts';
import { freshDb, runAs, runAsService } from './db.ts';

const RULES: Rules = {
  home: ['Coral City', 'Norway'],
  fields: { games: { titles: [], not: ['artist*', 'c++'], unsure: true }, ai: { titles: ['prompt*'], not: [], unsure: false }, other: { titles: ['tester', 'game design*'], not: ['artist*'], unsure: false } },
  core: ['designer*', 'tester*'],
  senior: ['senior'],
  high: ['director*'],
  years: 5,
};
const NOW = new Date('2026-12-26T12:00:00Z');
const due = (over: Partial<DueService> = {}): DueService => ({ via: 'theirstack', key: 'k'.repeat(30), limit: 350, usedMonth: 0, usedToday: 0, today: '2026-12-26', searched: {}, pending: [], rules: RULES, fields: {}, ...over });
interface Call {
  url: string;
  auth: string;
  body: Record<string, unknown>;
}
/** Answers each search in turn. */
function service(...answers: (object | Response)[]) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>).Authorization!, body: JSON.parse((init.body as string) ?? '{}') });
    const answer = answers.shift() ?? (url.includes('apify') ? [] : { data: [] });
    return answer instanceof Response ? answer : Response.json(answer);
  };
  return { calls, world: { fetch, now: () => NOW.getTime() } as Parameters<typeof readService>[1] };
}
const LATER = NOW.getTime() + 60_000;

const theirs = (id: number, over = {}) => ({ id, job_title: 'Tester', company: 'Old Name', company_object: { name: 'Tidepool', industry_id: 109 }, url: `https://board.test/${id}`, final_url: `https://tidepool.test/${id}`, source_url: `https://uk.indeed.com/viewjob?jk=${id}`, locations: [{ display_name: 'Coral City, Norway' }], remote: false, date_posted: '2026-12-25', salary_string: '', description: 'We make games.', hiring_team: [{ full_name: 'Ana Reef', linkedin_url: 'https://www.linkedin.com/in/ana-reef', role: 'Producer' }, { full_name: 'No Page' }], ...over });
const fantastic = (id: number, over = {}) => ({ id, title: 'Tester', organization: 'Tidepool', url: `https://no.linkedin.com/jobs/view/tester-${id}?trk=x`, locations_normalized: ['Oslo, Norway'], location_type: null, date_posted: '2026-12-26T01:00:00', description_text: 'We make games.', org_linkedin_industry: 'Computer Games', ai_salary_min_value: 10, ai_salary_max_value: 20, ai_salary_currency: 'NOK', ai_salary_unit_text: 'HOUR', recruiter_name: 'Ana Reef', recruiter_url: 'https://no.linkedin.com/in/ana-reef', recruiter_title: null, ...over });
const bebity = (id: number, over = {}) => ({ id: String(id), title: 'Tester', companyName: 'Tidepool', location: 'Oslo, Norway', workType: 'On-site', jobUrl: `https://www.linkedin.com/jobs/view/tester-at-tidepool-${id}?refId=x`, applyUrl: `https://tidepool.test/${id}`, publishedAt: '2026-12-26', salary: '', description: 'We make games.', posterFullName: 'Ana Reef', posterProfileUrl: 'https://no.linkedin.com/in/ana-reef', sector: 'Computer Games', companyIndustries: 'Computer Games', ...over });

describe('the services', () => {
  test('TheirStack is asked for the titles and places of the filter, only what came after the last time', async () => {
    const { calls, world } = service({ data: [theirs(1), theirs(2, { job_title: 'Artist' })] });
    const read = await readService(due({ limit: 3500, searched: { 'games remote': '2026-12-26T09:00:00.000Z' } }), world, LATER);
    const games = calls.find(({ body }) => 'industry_id_or' in body && 'workplace_types_or' in body)!;
    expect(calls).toHaveLength(4);
    expect(games).toMatchObject({ url: 'https://api.theirstack.com/v1/jobs/search', auth: `Bearer ${'k'.repeat(30)}` });
    expect(games.body).toEqual({ discovered_at_gte: '2026-12-26T09:00:00', limit: 25, industry_id_or: [109, 3131], workplace_types_or: ['remote'], job_title_pattern_not: ['\\bartist', '\\bc\\+\\+\\b'] });
    expect(calls.find(({ body }) => 'job_title_pattern_or' in body && 'job_country_code_or' in body)!.body).toEqual({ discovered_at_gte: '2026-12-25T12:00:00', limit: 25, job_country_code_or: ['NO'], job_title_pattern_or: ['\\btester\\b', '\\bgame design'], job_title_pattern_not: ['\\bartist'] });
    expect(read).toMatchObject({ used: 2, problem: null, jobs: [{ title: 'Tester', company: 'Tidepool', url: 'https://tidepool.test/1', seenAt: 'https://uk.indeed.com/viewjob?jk=1', place: 'Coral City, Norway', reach: 'open', people: [{ name: 'Ana Reef', url: 'https://www.linkedin.com/in/ana-reef', role: 'Producer' }] }], misses: [{ title: 'Artist', url: 'https://uk.indeed.com/viewjob?jk=2', reason: 'title' }] });
    expect(Object.keys(read.searched)).toHaveLength(4);
  });
  test('Fantastic Jobs looks for games companies, in any language, with a cap on what a run can cost', async () => {
    const { calls, world } = service([fantastic(5, { title: 'Producer' }), fantastic(6, { title: 'Producer', org_linkedin_industry: 'Jogos para computador' }), fantastic(7, { title: 'Producer', org_linkedin_industry: 'Banking' })]);
    const read = await readService(due({ via: 'fantastic', limit: 7500 }), world, LATER);
    expect(calls).toHaveLength(2);
    const home = calls.find(({ body }) => 'locationSearch' in body)!;
    expect(home.url).toBe('https://api.apify.com/v2/acts/fantastic-jobs~advanced-linkedin-job-search-api/run-sync-get-dataset-items?maxTotalChargeUsd=0.510');
    expect(home.body).toEqual({ timeRange: '24h', limit: 100, descriptionType: 'text', industryFilter: expect.arrayContaining(['Computer Games', 'Mobile Gaming Apps', 'Jogos para computador']), locationSearch: ['Norway'], titleExclusionSearch: ['artist:*', 'c++'] });
    expect(calls.find((call) => call !== home)!.body).toMatchObject({ industryFilter: expect.any(Array), aiWorkArrangementFilter: ['Remote OK', 'Remote Solely'] });
    expect(read).toMatchObject({ problem: null, misses: [{ url: 'https://www.linkedin.com/jobs/view/7', reason: 'title' }] });
    expect(read.jobs[1]).toMatchObject({ url: 'https://www.linkedin.com/jobs/view/6' });
    expect(read.jobs.slice(0, 1)).toMatchObject([{ company: 'Tidepool', url: 'https://www.linkedin.com/jobs/view/5', place: 'Oslo, Norway', pay: '10 to 20 NOK per hour', reach: 'open', people: [{ name: 'Ana Reef', url: 'https://www.linkedin.com/in/ana-reef', role: '' }] }]);
  });
  test('Fantastic Jobs looks further back when its last read was over a day ago', async () => {
    const asks = async (at: string) => {
      const { calls, world } = service([]);
      await readService(due({ via: 'fantastic', limit: 7500, searched: { 'games home': at, 'games remote': at } }), world, LATER);
      return calls[0]!.body;
    };
    const ago = (hours: number) => new Date(NOW.getTime() - hours * 60 * 60 * 1000).toISOString();
    expect(await asks(ago(28))).toMatchObject({ timeRange: '7d', datePostedAfter: ago(28).slice(0, 10) });
    expect(await asks(ago(20))).toMatchObject({ timeRange: '24h' });
    expect(await asks(ago(20))).not.toHaveProperty('datePostedAfter');
  });
  test('the LinkedIn Jobs Scraper starts its searches, and collects them later', async () => {
    const start = service({ data: { id: 'run1' } }, { data: { id: 'run2' } });
    const first = await readService(due({ via: 'bebity', limit: 1550, searched: { 'games home': '2026-12-20T12:00:00.000Z', 'games remote': '2026-12-25T11:59:00.000Z' } }), start.world, LATER);
    // Twice a day's share of 50, half for each.
    const home = start.calls.find(({ body }) => 'locations' in body)!;
    expect(home.url).toBe('https://api.apify.com/v2/acts/bebity~linkedin-jobs-scraper/runs?maxTotalChargeUsd=0.0800&timeout=900');
    expect(home.body).toEqual({ industry: ['109', '3131'], publishedAt: 'r604800', rows: 50, locations: ['Norway'] });
    expect(start.calls.find((call) => call !== home)!.body).toEqual({ industry: ['109', '3131'], publishedAt: 'r86400', rows: 50, workTypes: ['2'] });
    expect(first).toMatchObject({ used: 0, jobs: [], searched: {}, problem: null, pending: [{ run: 'run1', at: NOW.toISOString() }, { run: 'run2' }] });

    const pending = [{ name: 'games home', run: 'run1', at: '2026-12-26T11:58:00.000Z' }, { name: 'games remote', run: 'run2', at: '2026-12-26T11:58:00.000Z' }];
    const later = service({ data: { status: 'SUCCEEDED', defaultDatasetId: 'set1' } }, [bebity(5), bebity(6, { title: 'Artist' }), bebity(7, { applyUrl: '' })], { data: { status: 'RUNNING' } });
    const second = await readService(due({ via: 'bebity', pending }), later.world, LATER);
    expect(later.calls.map(({ url }) => url)).toEqual(['https://api.apify.com/v2/actor-runs/run1', 'https://api.apify.com/v2/datasets/set1/items?format=json&clean=true', 'https://api.apify.com/v2/actor-runs/run2']);
    expect(second).toMatchObject({ used: 3, searched: { 'games home': '2026-12-26T11:58:00.000Z' }, pending: [{ run: 'run2' }], problem: null, misses: [{ title: 'Artist' }] });
    expect(second.jobs).toMatchObject([
      { url: 'https://tidepool.test/5', seenAt: 'https://www.linkedin.com/jobs/view/5', reach: 'open', people: [{ name: 'Ana Reef', url: 'https://www.linkedin.com/in/ana-reef' }] },
      { url: 'https://www.linkedin.com/jobs/view/7' },
    ]);
  });
  test("a job at a company that isn't in games goes through the rest of the filter, and many of them are a problem", async () => {
    const answer = (jobs: object[]) => service({ data: { status: 'SUCCEEDED', defaultDatasetId: 'set1' } }, jobs).world;
    const pending = [{ name: 'games home', run: 'run1', at: '2026-12-26T11:58:00.000Z' }];
    const bank = { sector: 'Banking', companyIndustries: 'Banking, Financial Services' };
    // The bank's job isn't a title for other companies, and the industry can be in either field.
    const mixed = await readService(due({ via: 'bebity', pending }), answer([bebity(5, { title: 'Producer', ...bank }), bebity(6, { title: 'Producer', companyIndustries: null }), bebity(7, { title: 'Producer', sector: '', companyIndustries: 'Software, Mobile Gaming Apps' })]), LATER);
    expect(mixed).toMatchObject({ problem: null, misses: [{ url: 'https://www.linkedin.com/jobs/view/5', reason: 'title' }] });
    expect(mixed.jobs.map(({ seenAt }) => seenAt)).toEqual(['https://www.linkedin.com/jobs/view/6', 'https://www.linkedin.com/jobs/view/7']);
    const wrong = await readService(due({ via: 'bebity', pending }), answer(Array.from({ length: 10 }, (_, n) => bebity(n, n < 4 ? {} : bank))), LATER);
    expect(wrong).toMatchObject({ used: 10, searched: { 'games home': pending[0]!.at }, problem: 'Only 4 of the 10 jobs in a search for games companies were at one' });
    const quick = await readService(due({ via: 'fantastic', limit: 7500 }), service(Array.from({ length: 10 }, (_, n) => fantastic(n, n < 4 ? {} : { org_linkedin_industry: 'Banking' })), [fantastic(20)]).world, LATER);
    expect(quick).toMatchObject({ used: 11, problem: 'Only 4 of the 10 jobs in a search for games companies were at one' });
  });
  test('a search that fails keeps what it found, and one that never ends is dropped', async () => {
    const at = (time: string) => due({ via: 'bebity', pending: [{ name: 'games home', run: 'run1', at: time }] });
    const failed = await readService(at('2026-12-26T11:58:00Z'), service({ data: { status: 'FAILED', defaultDatasetId: 'set1' } }, [bebity(5)]).world, LATER);
    expect(failed).toMatchObject({ used: 1, jobs: [{ title: 'Tester' }], searched: {}, pending: [], problem: "LinkedIn Jobs Scraper's search ended with FAILED" });
    const down = () => service(new Response('', { status: 503 })).world;
    expect(await readService(at('2026-12-26T11:58:00Z'), down(), LATER)).toMatchObject({ pending: [{ run: 'run1' }], problem: 'LinkedIn Jobs Scraper answered 503' });
    expect(await readService(at('2026-12-26T10:00:00Z'), down(), LATER)).toMatchObject({ pending: [], problem: 'LinkedIn Jobs Scraper answered 503' });
    expect(await readService(at('2026-12-26T10:00:00Z'), service({ data: { status: 'RUNNING' } }).world, LATER)).toMatchObject({ pending: [], problem: "LinkedIn Jobs Scraper didn't finish a search in an hour" });
  });
  test('spreads the month over its days, and never goes over it', async () => {
    expect(leftToday({ limit: 350, usedMonth: 0, usedToday: 0, today: '2026-12-01' })).toBe(12);
    expect(leftToday({ limit: 350, usedMonth: 12, usedToday: 12, today: '2026-12-01' })).toBe(0);
    expect(leftToday({ limit: 350, usedMonth: 340, usedToday: 0, today: '2026-12-31' })).toBe(10);
    expect(leftToday({ limit: 350, usedMonth: 360, usedToday: 0, today: '2026-12-26' })).toBe(0);
    // Started late in the month, it doesn't use the whole month in a few days.
    expect(leftToday({ limit: 310, usedMonth: 5, usedToday: 5, today: '2026-12-26' })).toBe(15);
    const { calls, world } = service();
    expect((await readService(due({ usedMonth: 350 }), world, LATER)).note).toBe("This month's jobs are used up");
    expect((await readService(due({ usedMonth: 40, usedToday: 40 }), world, LATER)).note).toBe("Today's share is used up, and starts again at midnight");
    // Fewer than Fantastic Jobs can be asked for.
    expect((await readService(due({ via: 'fantastic', limit: 9 }), world, LATER)).note).toBe("This month's jobs are used up");
    expect(calls).toEqual([]);
  });
  test('asks for no more than what is left as it goes', async () => {
    const { calls, world } = service({ data: [theirs(1), theirs(2)] }, { data: [theirs(3)] });
    const read = await readService(due({ limit: 93, usedMonth: 75 }), world, LATER);
    expect(calls.map(({ body }) => body.limit)).toEqual([1, 1]);
    expect(read).toMatchObject({ used: 3, note: null });
  });
  test('keeps what it read when a later search fails, and says why', async () => {
    const { world } = service({ data: [theirs(1)] }, Response.json({ error: { title: 'Payment', description: 'No credits' } }, { status: 402 }));
    const read = await readService(due({ limit: 3500 }), world, LATER);
    expect(read).toMatchObject({ used: 1, problem: 'TheirStack has no free jobs left until its next month' });
    expect([read.jobs.length, Object.keys(read.searched).length]).toEqual([1, 1]);
    expect((await readService(due(), service(new Response('no', { status: 401 })).world, LATER)).problem).toBe("TheirStack doesn't take the key");
    expect((await readService(due(), service(Response.json({ error: { message: 'Bad words' } }, { status: 400 })).world, LATER)).problem).toBe('TheirStack answered 400: Bad words');
    expect((await readService(due(), service(Response.json({ error: { message: 'Limit exceeded' } }, { status: 403 })).world, LATER)).problem).toBe('TheirStack answered 403: Limit exceeded');
    expect((await readService(due(), service({ strange: true }).world, LATER)).problem).toContain("didn't answer as expected");
  });
  test('stops in time, and needs a country', async () => {
    const { calls, world } = service();
    expect((await readService(due(), world, NOW.getTime() - 1)).problem).toBeNull();
    expect((await readService(due({ rules: { ...RULES, home: ['Coral City'] } }), world, LATER)).problem).toContain('country');
    expect(calls).toEqual([]);
    expect(countryOf(['brazil'])).toEqual({ code: 'BR', name: 'Brazil' });
  });
});

describe('the database', () => {
  const OWNER = '00000000-0000-0000-0000-00000000000a';
  const ADMIN = '00000000-0000-0000-0000-00000000000b';
  const EDITOR = '00000000-0000-0000-0000-00000000000e';
  let db: PGlite;
  let key: string;
  const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;
  const facts = (user = OWNER) => runAs<{ id: string; title: string; finds: { via: string; url: string }[]; rejected_by: string | null; status: string; is_applied: boolean; applied_by: string | null }>(db, user, 'select * from public.job_facts order by title');
  const job = (over = {}) => ({ company: 'Tidepool', title: 'Tester', url: 'https://tidepool.test/1', place: 'Norway', text: '', reach: 'open', why: '', warnings: [], ...over });
  const missed = (over = {}) => ({ company: 'Tidepool', title: 'Artist', url: 'https://tidepool.test/9', place: 'Oslo', reason: 'title', why: 'x', ...over });
  const read = async (via: string, jobs: object[], misses: object[] = [], used = jobs.length, problem: string | null = null, searched = {}, pending: object[] = []) =>
    (await runAsService<{ n: number }>(db, 'select public.discover_service_read($1, $2, $3, $4, $5, $6, $7, $8, $9) as n', [key, via, via, JSON.stringify(jobs), JSON.stringify(misses), used, JSON.stringify(searched), problem, JSON.stringify(pending)]))[0]!.n;
  const next = async () => (await runAsService<{ got: DueService | null }>(db, 'select public.discover_service($1) as got', [key]))[0]!.got;

  beforeAll(async () => {
    db = await freshDb();
    await db.query(`insert into auth.users (id, email) values ($1, 'a@x.test'), ($2, 'b@x.test'), ($3, 'e@x.test')`, [OWNER, ADMIN, EDITOR]);
    await db.query(`insert into public.portfolio_members (user_id, role, display_name) values ($1, 'owner', 'A'), ($2, 'admin', 'B'), ($3, 'editor', 'E')`, [OWNER, ADMIN, EDITOR]);
    key = (await one<{ decrypted_secret: string }>(`select decrypted_secret from vault.decrypted_secrets where name = 'discover_key'`)).decrypted_secret;
  });
  beforeEach(async () => {
    await db.exec(`truncate public.jobs, public.job_boards, public.job_misses cascade; truncate net.calls;
      update public.job_search set rules = '${JSON.stringify(RULES)}', function_url = 'https://project.test/discover', is_on = true;
      insert into public.job_boards (system, slug, name, next_at) values ('lever', 'tidepool', 'Tidepool', 'infinity');
      update public.job_services set has_key = false, is_on = false, used_month = 0, used_today = 0, used_on = current_date, searched = '{}', pending = '[]', busy_until = null, read_at = null, error = null;
      update public.job_times set counted_from = '-infinity', asked_at = null, is_by_hand = false, result = null, result_at = null, last_run = null, first_run = case every_minutes when 1440 then time '09:00' end;
      update public.job_search set quiet_from = null, quiet_to = null;`);
  });

  test('keeps every source of a job, the first one first', async () => {
    expect(await read('theirstack', [job({ seenAt: 'https://uk.indeed.com/viewjob?jk=1' })])).toBe(1);
    // The same address, the address the first one saw it at, and only the same title and company.
    expect(await read('linkedin', [job({ company: 'Another Name' })])).toBe(0);
    expect(await read('hand', [job({ url: 'https://uk.indeed.com/viewjob?jk=1', company: 'Third Name' })])).toBe(0);
    expect(await read('fantastic', [job({ url: 'https://www.linkedin.com/jobs/view/7', title: ' tester', company: 'TIDEPOOL' })])).toBe(0);
    expect(await read('fantastic', [job({ url: 'https://www.linkedin.com/jobs/view/7' })])).toBe(0);
    const [only, ...rest] = await facts();
    expect(rest).toEqual([]);
    expect(only!.finds.map(({ via }) => via).sort()).toEqual(['fantastic', 'hand', 'linkedin', 'theirstack']);
    expect(only!.finds.find(({ via }) => via === 'theirstack')!.url).toBe('https://uk.indeed.com/viewjob?jk=1');
  });
  test('a job someone adds says so by itself', async () => {
    await runAs(db, ADMIN, `insert into public.jobs (company, title, url) values ('Driftwood', 'Tester', 'https://driftwood.test/1')`);
    expect((await facts())[0]!.finds).toMatchObject([{ via: 'hand', url: 'https://driftwood.test/1' }]);
  });
  test('says who rejected a job, and nobody once it is back', async () => {
    await read('theirstack', [job(), job({ url: 'https://tidepool.test/2', title: 'Writer' })]);
    const [tester, writer] = await facts();
    await runAs(db, ADMIN, `select public.job_set_status($1, 'skipped', 'new', 'Too far')`, [tester!.id]);
    await runAs(db, OWNER, 'select public.job_send($1)', [writer!.id]);
    expect(await facts()).toMatchObject([{ status: 'skipped', rejected_by: ADMIN, is_applied: false }, { status: 'waiting', rejected_by: null, is_applied: true, applied_by: OWNER }]);
    await runAs(db, OWNER, `select public.job_set_status($1, 'new', 'skipped')`, [tester!.id]);
    expect((await facts())[0]).toMatchObject({ status: 'new', rejected_by: null });
  });
  test('keeps what the filter left out once, and counts it by day and site', async () => {
    await read('theirstack', [], [missed(), missed({ url: 'https://UK.indeed.com/viewjob?jk=3', reason: 'place' }), missed({ url: 'not an address' })]);
    await read('theirstack', [], [missed()]);
    expect(await runAs(db, ADMIN, 'select via, host, reason, jobs from public.job_miss_counts order by host')).toEqual([{ via: 'theirstack', host: 'tidepool.test', reason: 'title', jobs: 1 }, { via: 'theirstack', host: 'uk.indeed.com', reason: 'place', jobs: 1 }]);
  });
  test('one that was left out can be kept, once', async () => {
    await read('theirstack', [], [missed()]);
    const { id } = await one<{ id: number }>('select id from public.job_misses');
    const keep = async () => (await runAs<{ job: string }>(db, ADMIN, 'select public.job_keep_miss($1) as job', [id]))[0]!.job;
    expect(await keep()).toBe(await keep());
    expect(await facts()).toMatchObject([{ title: 'Artist', status: 'new', finds: [{ via: 'theirstack' }] }]);
    expect(await runAs(db, ADMIN, 'select * from public.job_miss_counts')).toEqual([]);
    await expect(runAs(db, EDITOR, 'select public.job_keep_miss($1)', [id])).rejects.toThrow('Only the Owner and Admins');
  });
  test('a service is read when it is due, with its key, and what it gave counts', async () => {
    const calls = async () => (await db.exec('truncate net.calls; select public.discover_start()'), (await one<{ n: number }>('select count(*)::int as n from net.calls')).n);
    expect([await calls(), await next()]).toEqual([0, null]);
    await runAs(db, OWNER, 'select public.job_service_connect($1, $2)', ['theirstack', ' first-key-aaaaaaaaaaaa ']);
    await runAs(db, OWNER, 'select public.job_service_connect($1, $2)', ['theirstack', 'second-key-aaaaaaaaaaa']);
    expect(await calls()).toBe(1);
    expect(await next()).toMatchObject({ via: 'theirstack', key: 'second-key-aaaaaaaaaaa', limit: 350, usedMonth: 0, usedToday: 0, fields: { tidepool: 'games' }, rules: { years: 5 } });
    expect([await calls(), await next()]).toEqual([0, null]);
    await read('theirstack', [job()], [], 4, 'Broke after', { 'games home': '2026-12-26T09:00:00Z' });
    await db.exec(`update public.job_times set counted_from = '-infinity'`);
    expect(await next()).toMatchObject({ usedMonth: 4, usedToday: 4, searched: { 'games home': '2026-12-26T09:00:00Z' } });
    expect(await runAs(db, OWNER, `select error, read_at from public.job_services where via = 'theirstack'`)).toEqual([{ error: 'Broke after', read_at: null }]);
    await db.exec(`update public.job_services set busy_until = null, used_on = current_date - 40; update public.job_times set counted_from = '-infinity'`);
    expect(await next()).toMatchObject({ usedMonth: 0, usedToday: 0 });
  });
  test('searches that were started are collected soon, and the next ones start at their time', async () => {
    await runAs(db, OWNER, 'select public.job_service_connect($1, $2)', ['bebity', 'some-key-aaaaaaaaaaaaaaa']);
    // All on Apify have the key, and only the one that was connected is on.
    expect(await runAs(db, OWNER, `select via, has_key, is_on from public.job_services where key_of is not null order by via`)).toEqual([{ via: 'bebity', has_key: true, is_on: true }, { via: 'fantastic', has_key: true, is_on: false }, { via: 'reddit', has_key: true, is_on: false }, { via: 'theirstack', has_key: false, is_on: false }]);
    const when = () => one<{ minutes: number | null; read: boolean }>(`select round(extract(epoch from busy_until - now()) / 60)::int as minutes, read_at is not null as read from public.job_services where via = 'bebity'`);
    const run = { name: 'games home', run: 'run1', at: '2026-12-26T09:00:00Z' };
    expect(await next()).toMatchObject({ via: 'bebity', key: 'some-key-aaaaaaaaaaaaaaa', limit: 1800, pending: [] });
    await read('bebity', [], [], 0, null, {}, [run]);
    expect(await when()).toEqual({ minutes: 1, read: false });
    expect(await next()).toBeNull();
    await db.exec(`update public.job_services set busy_until = now()`);
    expect(await next()).toMatchObject({ pending: [run] });
    expect(await when()).toEqual({ minutes: 5, read: false });
    await read('bebity', [job()], [], 1, null, { 'games home': run.at });
    expect(await when()).toEqual({ minutes: null, read: true });
    expect(await next()).toBeNull();
    await db.exec(`update public.job_times set counted_from = '-infinity'`);
    expect(await next()).toMatchObject({ pending: [], usedMonth: 1, searched: { 'games home': run.at } });
  });
  test('keeps who posted a job, from every source, once', async () => {
    const people = (...urls: string[]) => ({ people: urls.map((url) => ({ name: 'Ana Reef', url, role: 'Producer' })) });
    await read('theirstack', [job(people('https://www.linkedin.com/in/ana-reef', 'javascript:alert(1)'))]);
    await read('bebity', [job(people('https://www.linkedin.com/in/ana-reef', 'https://www.linkedin.com/in/bo'))]);
    const got = async (user: string) => runAs<{ people: object[] }>(db, user, 'select people from public.job_facts');
    const [{ people: found }] = (await got(ADMIN)) as [{ people: object[] }];
    expect(found).toHaveLength(2);
    expect(found).toMatchObject([{ name: 'Ana Reef', role: 'Producer', url: 'https://www.linkedin.com/in/ana-reef' }, { name: 'Ana Reef', role: 'Producer', url: 'https://www.linkedin.com/in/bo' }]);
    expect(await runAs(db, EDITOR, 'select * from public.job_people')).toEqual([]);
  });
  test('only the Owner sees and changes the services, and nobody reads a key back', async () => {
    await runAs(db, OWNER, 'select public.job_service_connect($1, $2)', ['fantastic', 'some-key-aaaaaaaaaaaaaaa']);
    expect(await runAs(db, OWNER, `update public.job_services set monthly_limit = 100 where via = 'fantastic' returning monthly_limit`)).toEqual([{ monthly_limit: 100 }]);
    expect(await runAs(db, ADMIN, 'select * from public.job_services')).toEqual([]);
    expect(await runAs(db, ADMIN, 'update public.job_services set is_on = false returning via')).toEqual([]);
    await expect(runAs(db, ADMIN, 'select public.job_service_connect($1, $2)', ['fantastic', 'some-key-aaaaaaaaaaaaaaa'])).rejects.toThrow('Only the Owner');
    await expect(runAs(db, OWNER, 'select public.job_service_connect($1, $2)', ['fantastic', 'short'])).rejects.toThrow("doesn't look like a key");
    await expect(runAs(db, OWNER, 'select public.discover_service($1)', [key])).rejects.toThrow('permission denied');
    await expect(runAsService(db, `select public.discover_service('wrong')`)).rejects.toThrow("isn't the key");
  });
  test('finds the jobs that did not match by their words, with how many for each reason', async () => {
    const at = (n: number) => `https://tidepool.test/${n}`;
    await read('theirstack', [], [missed({ url: at(1) }), missed({ url: at(2), title: 'Accountant' }), missed({ url: at(3), title: 'Sound Artist', reason: 'place' }), missed({ url: at(4), title: 'Old Artist' })]);
    await db.query(`update public.job_misses set found_at = now() - (substring(url from '\\d+$') || ' hours')::interval`);
    const find = async (args = '', user = ADMIN) => (await runAs<{ r: { counts: object; misses: { title: string }[] } }>(db, user, `select public.job_find_misses(${args}) as r`))[0]!.r;
    const titles = async (args = '') => (await find(args)).misses.map(({ title }) => title);
    expect(await find('many => 0')).toEqual({ counts: { title: 3, place: 1 }, misses: [] });
    expect(await titles()).toEqual(['Artist', 'Accountant', 'Sound Artist', 'Old Artist']);
    expect(await titles('many => 2')).toEqual(['Artist', 'Accountant']);
    // The words can go over from the title into the company, and % is only a letter.
    expect(await titles(`' ARTIST tide '`)).toEqual(['Artist', 'Sound Artist', 'Old Artist']);
    expect(await titles(`'%'`)).toEqual([]);
    expect(await titles(`'artist', 'place'`)).toEqual(['Sound Artist']);
    expect((await find(`'artist', 'place'`)).counts).toEqual({ title: 2, place: 1 });
    // One that was kept isn't one of them anymore.
    await runAs(db, OWNER, 'select public.job_keep_miss(id) from public.job_misses where title = $1', ['Old Artist']);
    expect((await find()).counts).toEqual({ title: 2, place: 1 });
    expect(await find('', EDITOR)).toEqual({ counts: {}, misses: [] });
  });
  test('Admins mark favorites, and the list says how a job fits and what it was posted with', async () => {
    const board = (await one<{ id: string }>('select id from public.job_boards')).id;
    await runAsService(db, 'select public.discover_save($1, $2, $3, $4, $5, $6, $7)', [key, board, '', [], false, JSON.stringify([job()]), '[]']);
    const said = () => runAs(db, ADMIN, 'select fit, fit_notes, is_favorite, system from public.job_facts');
    expect(await said()).toEqual([{ fit: null, fit_notes: '', is_favorite: false, system: 'lever' }]);
    await db.exec(`update public.jobs set fit = 4, fit_notes = 'Unity'`);
    expect(await runAs(db, EDITOR, 'update public.jobs set is_favorite = true returning id')).toEqual([]);
    expect(await runAs(db, ADMIN, 'update public.jobs set is_favorite = true returning is_favorite')).toEqual([{ is_favorite: true }]);
    expect(await said()).toEqual([{ fit: 4, fit_notes: 'Unity', is_favorite: true, system: 'lever' }]);
  });
  test('Editors see none of it', async () => {
    await read('theirstack', [job()], [missed()]);
    for (const table of ['job_facts', 'job_finds', 'job_misses', 'job_miss_counts']) expect(await runAs(db, EDITOR, `select * from public.${table}`)).toEqual([]);
  });
});
