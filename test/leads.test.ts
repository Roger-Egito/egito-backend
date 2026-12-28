/** Jobs that are there under several links, and studios whose board is added by itself. All of them are made up. */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { boardIn } from '../supabase/functions/discover/boards.ts';
import { findBoards } from '../supabase/functions/discover/leads.ts';
import { freshDb, ROGER as OWNER, runAs, runAsService } from './db.ts';

const UUID = '0a24ad44-1335-47ac-9081-b5f9b054f105';
const NOW = Date.parse('2026-12-28T12:00:00Z');
const TT = 'xmlns:tt="https://teamtailor.com/locations"';
const rss = (space: string) => `<rss ${space}><channel><item><title>Tester</title><link>https://tidepool.test/jobs/1</link></item></channel></rss>`;

describe('the board of a studio', () => {
  test.each([
    ['https://job-boards.eu.greenhouse.io/tidepool/jobs/12?gh_jid=12', 'greenhouse', 'tidepool', ''],
    [`https://jobs.lever.co/tidepool/${UUID}`, 'lever', 'tidepool', ''],
    [`https://jobs.eu.lever.co/tidepool/${UUID}/apply`, 'lever', 'tidepool', 'eu'],
    [`https://jobs.ashbyhq.com/Tide-Pool/${UUID}/application`, 'ashby', 'Tide-Pool', ''],
    ['https://apply.workable.com/tidepool/j/AB12/', 'workable', 'tidepool', ''],
    ['https://jobs.smartrecruiters.com/Tidepool2/744-tester', 'smartrecruiters', 'Tidepool2', ''],
    ['https://tidepool.teamtailor.com/jobs/8813641-tester', 'teamtailor', 'tidepool', ''],
    ['https://careers.tidepool.test/jobs/8813641-tester', 'teamtailor', 'careers.tidepool.test', ''],
    ['https://careers.tidepool.test/o/tester/c/new', 'recruitee', 'careers.tidepool.test', ''],
    ['https://tidepool.bamboohr.com/careers/8', 'bamboohr', 'tidepool', ''],
    ['https://tidepool.breezy.hr/p/ab12-tester', 'breezy', 'tidepool', ''],
  ])('%s', (link, system, slug, region) => expect(boardIn(link)).toEqual({ system, slug, region }));
  test('is nowhere in other links', () => {
    for (const link of ['https://apply.workable.com/j/AB12', 'https://boards.greenhouse.io/embed/job_app?token=1', 'https://tidepool.test/careers', 'https://tidepool.jobs.personio.com/job/1']) expect(boardIn(link)).toBeNull();
  });

  const find = async (pages: Record<string, string | number | { to: string }>, known: string[], ...links: string[]) => {
    const asked: string[] = [];
    let clock = NOW;
    const world = {
      fetch: async (url: string) => {
        asked.push(url);
        const page = pages[url] ?? 404;
        const answer = new Response(typeof page === 'string' ? page : '', { status: typeof page === 'number' ? page : 200 });
        Object.defineProperty(answer, 'url', { value: typeof page === 'object' ? page.to : url });
        return answer;
      },
      now: () => clock,
      wait: async (ms: number) => void (clock += ms),
    };
    const done = await findBoards({ known, leads: links.map((url, id) => ({ id: String(id), url })) }, world, NOW + 60_000);
    return { asked, done, took: clock - NOW };
  };
  const LEVER = 'https://api.lever.co/v0/postings/tidepool?mode=json';
  const LIST = JSON.stringify([{ id: '1', text: 'Tester', hostedUrl: 'https://jobs.lever.co/tidepool/1' }]);
  const board = { system: 'lever', slug: 'tidepool', region: '' };

  test('counts when it answers and has jobs, and is only asked for once', async () => {
    const links = [`https://jobs.lever.co/tidepool/${UUID}`, `https://jobs.lever.co/Tidepool/${UUID}`];
    expect(await find({ [LEVER]: LIST }, [], ...links)).toEqual({ asked: [LEVER], done: [{ id: '0', board }, { id: '1' }], took: 0 });
    expect(await find({}, ['lever tidepool '], ...links)).toMatchObject({ asked: [], done: [{ id: '0' }, { id: '1' }] });
    expect((await find({ [LEVER]: '[]' }, [], links[0]!)).done).toEqual([{ id: '0' }]);
    expect((await find({ [LEVER]: 503 }, [], links[0]!)).done).toEqual([{ id: '0', isLater: true }]);
  });
  test("a site with links like Teamtailor's isn't a studio", async () => {
    const links = ['https://jobsite.test/jobs/40196-tester', 'https://jobs.tidepool.test/jobs/40196-tester'];
    const { done } = await find({ 'https://jobsite.test/jobs.rss': rss(''), 'https://jobs.tidepool.test/jobs.rss': rss(TT) }, [], ...links);
    expect(done).toEqual([{ id: '0' }, { id: '1', board: { system: 'teamtailor', slug: 'jobs.tidepool.test', region: '' } }]);
  });
  test("Workable's short links lead to the studio, a second apart", async () => {
    const list = 'https://apply.workable.com/api/v1/widget/accounts/tidepool?details=true';
    const got = await find({ 'https://apply.workable.com/j/AB12': { to: 'https://apply.workable.com/tidepool/j/AB12' }, [list]: JSON.stringify({ jobs: [{ shortcode: 'AB12', title: 'Tester', url: 'https://apply.workable.com/j/AB12' }] }) }, [], 'https://apply.workable.com/j/AB12');
    expect(got).toEqual({ asked: ['https://apply.workable.com/j/AB12', list], done: [{ id: '0', board: { system: 'workable', slug: 'tidepool', region: '' } }], took: 1000 });
  });
});

describe('the database', () => {
  let db: PGlite;
  let key: string;
  const rows = async <T>(sql: string, given: unknown[] = []) => (await db.query<T>(sql, given)).rows;
  const add = (old: PGlite, title: string, url: string, over: Record<string, unknown> = {}) => {
    const job = { lane: 'site', source: 'TheirStack', company: 'Tidepool', title, url, ...over };
    return old.query<{ id: string }>(`insert into public.jobs (${Object.keys(job).join(', ')}) values (${Object.keys(job).map((_, n) => `$${n + 1}`).join(', ')}) returning id`, Object.values(job));
  };
  const short = (code: string) => `https://apply.workable.com/j/${code}`;
  const long = (code: string) => `https://apply.workable.com/tidepool/j/${code}/`;
  const claim = async () => (await runAsService<{ got: { known: string[]; leads: { id: string; url: string }[] } | null }>(db, 'select public.discover_leads($1) as got', [key]))[0]!.got;
  const save = async (done: object[]) => (await runAsService<{ added: number }>(db, 'select public.discover_leads_read($1, $2) as added', [key, JSON.stringify(done)]))[0]!.added;
  const found = (...jobs: object[]) => runAsService(db, `select public.discover_service_read(key => $1, via => 'theirstack', source => 'TheirStack', jobs => $2, misses => '[]', used => 0, searched => '{}', problem => null)`, [key, JSON.stringify(jobs)]);
  const job = (title: string, url: string, over = {}) => ({ title, url, company: title, place: 'Remote', text: 'A post.', reach: 'open', why: '', warnings: [], kind: 'games', ...over });

  beforeAll(async () => {
    db = await freshDb({
      of: '20270105000000_job_studios_found.sql',
      run: async (old) => {
        // Twice, and nobody did anything with either.
        await add(old, 'plain', short('AA1'), { description: 'Short' });
        await add(old, 'plain', long('AA1'), { company: 'Tidepool (Reef)', description: 'The longer post', source: 'Games Jobs Index' });
        // The one that was discarded stays, whatever the other one has.
        await add(old, 'skipped', short('BB2'), { status: 'skipped' });
        await add(old, 'skipped', long('BB2'), { company: 'Tidepool (Reef)', description: 'The longer post' });
        // Both have something of a person's.
        await add(old, 'both', short('CC3'), { is_favorite: true });
        await add(old, 'both', long('CC3'), { company: 'Tidepool (Reef)', status: 'skipped' });
        await add(old, 'starred', short('DD4'), { fit: 5 });
        await add(old, 'starred', long('DD4'), { company: 'Tidepool (Reef)', description: 'The longer post' });
        await add(old, 'alone', short('EE5'));
      },
    });
    const field = { titles: [], not: [], unsure: true };
    await db.query(`update public.job_search set rules = $1, function_url = 'https://project.test/discover', is_on = true, quiet_from = null, quiet_to = null`, [JSON.stringify({ home: ['Norway'], fields: { games: field, ai: field, other: field }, core: [], senior: [], high: [], years: 5 })]);
    await db.query(`insert into public.portfolio_members (user_id, role, email, display_name) values ($1, 'owner', 'a@x.test', 'A')`, [OWNER]);
    key = (await rows<{ k: string }>(`select decrypted_secret k from vault.decrypted_secrets where name = 'discover_key'`))[0]!.k;
  }, 60_000);
  afterAll(() => db.close());

  test('links that lead to the same job are the same', async () => {
    const same = [
      ['https://boards.greenhouse.io/tidepool/jobs/12', 'https://job-boards.greenhouse.io/tidepool/jobs/12?gh_jid=12', 'https://tidepool.test/jobs?gh_jid=12', 'https://boards.greenhouse.io/embed/job_app?for=tidepool&token=12'],
      [`https://jobs.lever.co/tidepool/${UUID}`, `https://jobs.lever.co/tidepool/${UUID.toUpperCase()}/apply?x=1`],
      [`https://jobs.ashbyhq.com/tidepool/${UUID}`, `https://jobs.ashbyhq.com/Tidepool/${UUID}/application`],
      ['https://apply.workable.com/j/AB12', 'https://apply.workable.com/tidepool/j/AB12/', 'https://apply.workable.com/tidepool/j/ab12/apply'],
      ['https://jobs.smartrecruiters.com/Tidepool/744', 'https://jobs.smartrecruiters.com/Tidepool/744-tester'],
      ['https://www.tidepool.test/jobs/1/', 'http://tidepool.test/jobs/1'],
      ['https://tidepool.test/jobs/2'], ['https://tidepool.test/jobs#a'], ['https://tidepool.test/jobs/#b'], ['https://tidepool.test/jobs?id=1'], ['https://tidepool.test/jobs?id=2'],
    ];
    const links = await Promise.all(same.map(async (urls) => new Set((await rows<{ link: string }>('select public.job_link(u) as link from unnest($1::text[]) u', [urls])).map(({ link }) => link))));
    expect(links.map(({ size }) => size)).toEqual(same.map(() => 1));
    expect(new Set(links.flatMap((link) => [...link])).size).toBe(same.length);
  });
  test('the ones that were there twice were joined, and nothing a person did was lost', async () => {
    expect(await rows('select title, status, fit, is_favorite, description from public.jobs order by title, status')).toEqual([
      { title: 'alone', status: 'new', fit: null, is_favorite: false, description: '' },
      { title: 'both', status: 'new', fit: null, is_favorite: true, description: '' },
      { title: 'both', status: 'skipped', fit: null, is_favorite: false, description: '' },
      { title: 'plain', status: 'new', fit: null, is_favorite: false, description: 'The longer post' },
      { title: 'skipped', status: 'skipped', fit: null, is_favorite: false, description: '' },
      { title: 'starred', status: 'new', fit: 5, is_favorite: false, description: '' },
    ]);
  });
  test('one that comes in again by another link joins the one that is there', async () => {
    await found(job('alone', long('EE5'), { company: 'Tidepool (Reef)', reach: 'ask' }));
    expect(await rows(`select 1 from public.jobs where title = 'alone'`)).toHaveLength(1);
  });
  test('only jobs I can take, at a kind of company I follow, lead to a board', async () => {
    await db.exec('delete from public.job_leads');
    await found(job('Coral', 'https://jobs.lever.co/coral/1'), job('Unsure', 'https://jobs.lever.co/unsure/1', { reach: 'ask' }), job('Bank', 'https://jobs.lever.co/bank/1', { kind: undefined }));
    const due = (await claim())!;
    expect(due.leads.map(({ url }) => url)).toEqual(['https://jobs.lever.co/coral/1']);
    expect(await claim()).toBeNull();
    expect(await save([{ id: due.leads[0]!.id, board: { system: 'lever', slug: 'coral', region: '' } }])).toBe(1);
    expect(await rows('select name, slug, field, is_auto, is_on, is_new from public.job_boards')).toEqual([{ name: 'Coral', slug: 'coral', field: 'games', is_auto: true, is_on: true, is_new: true }]);
  });
  test('one that was removed is not added again, and one that was paused stays paused', async () => {
    await runAs(db, OWNER, `delete from public.job_boards where slug = 'coral'`);
    await runAs(db, OWNER, `insert into public.job_boards (system, slug, name, field) values ('lever', 'Paused', 'Paused', 'games')`);
    await runAs(db, OWNER, `update public.job_boards set is_on = false where slug = 'Paused'`);
    await found(job('Coral 2', 'https://jobs.lever.co/coral/2'), job('Paused 2', 'https://jobs.lever.co/paused/2'));
    const due = (await claim())!;
    expect(due.known.sort()).toEqual(['lever coral ', 'lever paused ']);
    expect(await save(due.leads.map(({ id, url }) => ({ id, board: { system: 'lever', slug: url.split('/')[3], region: '' } })))).toBe(0);
    expect(await rows('select slug, is_on, is_auto from public.job_boards')).toEqual([{ slug: 'Paused', is_on: false, is_auto: false }]);
  });
  test('a site with a problem is tried three times', async () => {
    await found(job('Later', 'https://jobs.lever.co/later/1'));
    for (const left of [1, 1, 0]) {
      await db.exec(`update public.job_leads set next_at = now() where next_at is not null`);
      await save((await claim())!.leads.map(({ id }) => ({ id, isLater: true })));
      expect(await rows(`select 1 from public.job_leads l join public.jobs j on j.id = l.job_id where j.reach = 'open' and l.next_at is not null`)).toHaveLength(left);
    }
  });
  test('the ones added by themselves are read about once an hour, and the others every 10 minutes', async () => {
    await db.exec(`delete from public.job_boards; insert into public.job_boards (system, slug, name, is_auto, is_new) values ('lever', 'a', 'Auto', true, false), ('lever', 'b', 'By hand', false, false), ('lever', 'c', 'New', true, true)`);
    await runAsService(db, 'select public.discover_claim($1)', [key]);
    const got = await rows<{ name: string; minutes: number }>('select name, extract(epoch from next_at - now())::int / 60 as minutes from public.job_boards order by name');
    expect(got.map(({ name, minutes }) => [name, minutes > 50])).toEqual([['Auto', true], ['By hand', false], ['New', false]]);
  });
  test('only the function can look for studios, with the key', async () => {
    await expect(runAsService(db, `select public.discover_leads('wrong')`)).rejects.toThrow("isn't the key");
    await expect(runAsService(db, `select public.discover_leads_read('wrong', '[]')`)).rejects.toThrow("isn't the key");
    await expect(runAs(db, OWNER, 'select * from public.job_leads')).rejects.toThrow('permission denied');
    await expect(runAs(db, OWNER, 'update public.job_boards set is_auto = true')).rejects.toThrow('permission denied');
  });
});
