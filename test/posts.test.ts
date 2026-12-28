/** The whole post of a job whose source only had the start. Every job and company here is made up. */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Rules } from '../supabase/functions/discover/filter.ts';
import { isAllowed, isReadable, readPosts, type Unread } from '../supabase/functions/discover/posts.ts';
import { freshDb, ROGER, runAsService } from './db.ts';

const field = { titles: [], not: [], unsure: true };
const RULES: Rules = { home: ['Norway'], fields: { games: field, ai: field, other: field }, core: ['designer*'], senior: ['senior'], high: ['director*'], years: 5 };
const NOW = Date.parse('2026-12-28T12:00:00Z');
const LONG = 'Work from anywhere. '.repeat(20).trim();
const job = (url: string, over = {}) => ({ id: '', title: 'Designer', company: 'Tidepool', url, place: 'Remote', kind: 'games', remote: true, text: 'We make games.', posted: '2026-12-27T06:20:00.000Z', ...over });
const due = (url: string, over = {}, id = 1): Unread => ({ id, url, job: job(url, over) });

function web(pages: Record<string, string | number | { to: string }>) {
  const asked: string[] = [];
  let clock = NOW;
  const world = {
    fetch: async (url: string) => {
      asked.push(url);
      const page = pages[url] ?? 404;
      if (typeof page === 'number') return new Response('', { status: page });
      const answer = new Response(typeof page === 'string' ? page : '');
      Object.defineProperty(answer, 'url', { value: typeof page === 'string' ? url : page.to });
      return answer;
    },
    now: () => clock,
    wait: async (ms: number) => void (clock += ms),
  };
  return { asked, world };
}
const read = async (pages: Parameters<typeof web>[0], ...jobs: Unread[]) => {
  const { asked, world } = web(pages);
  return { asked, done: await readPosts({ rules: RULES, fields: {}, jobs }, world, NOW + 60_000) };
};
const posting = (over = {}) => ({ '@type': 'JobPosting', title: 'Designer', description: `<p>${LONG}</p>`, datePosted: '2026-12-20', ...over });
const page = (...postings: object[]) => `<html><script type="application/ld+json">${JSON.stringify(postings)}</script></html>`;

describe('reading a post from its link', () => {
  test.each([
    ['https://job-boards.eu.greenhouse.io/tidepool/jobs/12?gh_jid=12', 'https://boards-api.greenhouse.io/v1/boards/tidepool/jobs/12', { content: `&lt;p&gt;${LONG}&lt;/p&gt;`, first_published: '2026-12-20T00:00:00Z' }],
    ['https://jobs.eu.lever.co/tidepool/0a24ad44-1335-47ac-9081-b5f9b054f105', 'https://api.eu.lever.co/v0/postings/tidepool/0a24ad44-1335-47ac-9081-b5f9b054f105?mode=json', { description: LONG, createdAt: Date.parse('2026-12-20T00:00:00Z') }],
    ['https://apply.workable.com/tidepool/j/AB12/', 'https://apply.workable.com/api/v2/accounts/tidepool/jobs/AB12', { description: LONG, published: '2026-12-20T00:00:00Z' }],
    ['https://jobs.smartrecruiters.com/Tidepool/744-designer', 'https://api.smartrecruiters.com/v1/companies/Tidepool/postings/744', { releasedDate: '2026-12-20T00:00:00Z', jobAd: { sections: { jobDescription: { title: 'Job', text: LONG } } } }],
    ['https://tidepool.bamboohr.com/careers/8', 'https://tidepool.bamboohr.com/careers/8/detail', { result: { jobOpening: { description: LONG, datePosted: '2026-12-20' } } }],
  ])('from the system of %s', async (link, asks, answer) => {
    const { asked, done } = await read({ [asks]: JSON.stringify(answer) }, due(link));
    expect(asked).toEqual([asks]);
    expect(done).toMatchObject([{ id: 1, job: { title: 'Designer', url: link, posted: '2026-12-20T00:00:00.000Z', reach: 'open', warnings: [] } }]);
    expect(done[0]!.job!.text).toContain(LONG);
  });
  test("from a Breezy page, which doesn't have it as data anymore", async () => {
    const link = 'https://tidepool.breezy.hr/p/ab12-designer';
    const { done } = await read({ [link]: `<div class="description"><div><p>${LONG}</p></div><p>Voc&ecirc; far&aacute; jogos</p></div><div>Apply</div>` }, due(link));
    expect(done[0]!.job).toMatchObject({ text: `${LONG}\n\nVocê fará jogos`, posted: '2026-12-27T06:20:00.000Z' });
  });

  const OWN = 'https://jobs.tidepool.test/designer';
  const ROBOTS = 'https://jobs.tidepool.test/robots.txt';
  test("from what a studio's own page has for search engines", async () => {
    const { asked, done } = await read({ [OWN]: page(posting()) }, due(OWN));
    expect(asked).toEqual([ROBOTS, OWN]);
    expect(done).toMatchObject([{ job: { text: LONG, posted: '2026-12-20T00:00:00.000Z' } }]);
    const several = await read({ [OWN]: page(posting({ title: 'Tester', description: 'x'.repeat(500) }), posting()) }, due(OWN));
    expect(several.done).toMatchObject([{ job: { text: LONG } }]);
  });
  test("from the page's own text, from where the source's start is", async () => {
    const start = 'Our studio makes small games about boats and the people who sail them, and we...';
    const own = `<html><head><title>Designer</title></head><body><nav><a>Home</a> Designer</nav><header><h1 class="[&>b]:big">Designer</h1></header><!-- <p>old</p> --><p>Our studio makes <b>small</b> games about boats and the people who sail them, and we need you.</p><ul><li>${LONG}</li></ul><script>const x = 'code';</script><footer>Designer at Tidepool</footer></body></html>`;
    const text = async (body: string, over = {}) => (await read({ [OWN]: body }, due(OWN, { text: start, ...over }))).done;
    expect(await text(own)).toMatchObject([{ job: { text: `Designer\n\nOur studio makes small games about boats and the people who sail them, and we need you.\n\n- ${LONG}`, posted: '2026-12-27T06:20:00.000Z' } }]);
    // Without its title over it, it begins at the start itself.
    expect((await text(own, { title: 'Drawing games' }))[0]!.job!.text).toMatch(/^Our studio makes/);
    // A page that a browser has to build, or that has another job by now.
    for (const other of ['<div id="root"></div>', `<h1>Designer</h1><p>${LONG}</p>`]) expect(await text(other)).toEqual([{ id: 1, why: "its page doesn't have the post" }]);
  });
  test("a Greenhouse job on a studio's own site is read there, or from the page", async () => {
    const link = 'https://careers.tidepool.com/position?gh_jid=12';
    const asks = 'https://boards-api.greenhouse.io/v1/boards/tidepool/jobs/12';
    const board = await read({ [asks]: JSON.stringify({ content: LONG }) }, due(link));
    expect([board.asked, board.done[0]!.job!.text]).toEqual([[asks], LONG]);
    const own = await read({ [link]: page(posting()) }, due(link));
    expect([own.asked, own.done[0]!.job!.text]).toEqual([[asks, 'https://careers.tidepool.com/robots.txt', link], LONG]);
  });
  test('a short link that leads to a system is read there', async () => {
    const link = 'https://apply.workable.com/j/AB12';
    const asks = 'https://apply.workable.com/api/v2/accounts/tidepool/jobs/AB12';
    const { asked, done } = await read({ [link]: { to: 'https://apply.workable.com/tidepool/j/AB12' }, [asks]: JSON.stringify({ description: LONG }) }, due(link));
    expect(asked).toEqual(['https://apply.workable.com/robots.txt', link, asks]);
    expect(done[0]!.job!.text).toBe(LONG);
  });
  test('goes through the filter again', async () => {
    const closed = await read({ [OWN]: page(posting({ description: `${LONG} You must be based in Canada.`.replaceAll('Work from anywhere', 'We make games') })) }, due(OWN));
    expect(closed.done[0]).toMatchObject({ miss: { reason: 'closed', why: 'You must be based in Canada.', company: 'Tidepool' }, post: { warnings: [{ text: 'You must be based in Canada.', level: 'high' }] } });
    const unsure = page(posting({ description: 'We make games. '.repeat(30) }));
    const kept = await read({ [OWN]: unsure }, due(OWN, { place: 'Oslo Fjord Office' }));
    expect(kept.done[0]).toMatchObject({ job: { reach: 'ask' } });
    const old = await read({ [OWN]: unsure }, due(OWN, { place: 'Oslo Fjord Office', isOld: true }));
    expect(old.done[0]).toMatchObject({ miss: { reason: 'place' } });
  });
  test('says when it is gone, when to try later and when there is no more to read', async () => {
    const got = async (answer: string | number, robots: string | number = 404) => (await read({ [ROBOTS]: robots, [OWN]: answer }, due(OWN))).done;
    expect(await got(410)).toEqual([{ id: 1, isGone: true, why: 'its page is gone' }]);
    expect([await got(503), await got(429), await got('x', 503)]).toMatchObject(Array(3).fill([{ id: 1, isLater: true }]));
    expect([await got(403), await got('<p>Our jobs</p>'), await got(page(posting({ description: 'Short.' }))), await got(page(posting()), 'User-agent: *\nDisallow: /')]).toEqual(['it answered 403', "its page doesn't have the post", "its page doesn't have the post", "its robots.txt doesn't allow it"].map((why) => [{ id: 1, why }]));
  });
  test('asks each site once a second, and opens nothing it should not', async () => {
    const { world } = web({});
    const links = [1, 2, 3].map((id) => due(`${OWN}/${id}`, {}, id));
    await readPosts({ rules: RULES, fields: {}, jobs: links }, world, NOW + 60_000);
    expect(world.now() - NOW).toBe(3000);
    const closed = ['https://www.linkedin.com/jobs/view/1', 'https://www.workwithindies.com/careers/x', 'http://tidepool.test/1', 'https://10.0.0.1/x', 'https://localhost/x', 'https://tidepool.test/jobs#a', 'https://'];
    expect(closed.map(isReadable)).toEqual(closed.map(() => false));
    expect(await read({}, ...closed.map((link, id) => due(link, {}, id)))).toEqual({ asked: [], done: closed.map((_, id) => ({ id, why: "its link isn't one to open" })) });
  });
  test('robots.txt', () => {
    const says = (robots: string, path = '/jobs/1') => isAllowed(robots, `https://tidepool.test${path}`);
    expect([says(''), says('User-agent: *\nDisallow:'), says('User-agent: other\nDisallow: /'), says('User-agent: *\nDisallow: /jobs\nAllow: /jobs/1')]).toEqual([true, true, true, true]);
    expect([says('User-agent: *\r\nDisallow: / # all'), says('User-agent: other\nUser-agent: *\nDisallow: /jobs'), says('User-agent: job-reader\nDisallow: /*/1$')]).toEqual([false, false, false]);
    expect(says('User-agent: *\nDisallow: /*/1$', '/jobs/12')).toBe(true);
  });
});

test('the open jobs that stayed short are read once more', async () => {
  const link = (id: string) => `https://jobs.tidepool.test/${id}`;
  const db = await freshDb({
    of: '20270111000000_job_posts_again.sql',
    run: (old) => old.query(`insert into public.jobs (lane, source, url, company, title, description, status, is_applied) values
      ('site', 'Games Jobs Index', '${link('short')}', 'Tidepool', 'short', 'We make', 'new', false), ('site', 'Games Jobs Index', '${link('whole')}', 'Tidepool', 'whole', $1, 'new', false),
      ('site', 'Games Jobs Index', '${link('over')}', 'Tidepool', 'over', 'We make', 'skipped', false), ('site', 'Games Jobs Index', '${link('sent')}', 'Tidepool', 'sent', 'We make', 'waiting', true)`, [LONG]),
  });
  const { rows } = await db.query('select url, tries from public.job_unread');
  await db.close();
  expect(rows).toEqual([{ url: link('short'), tries: 0 }]);
}, 60_000);

describe('the database', () => {
  const url = (id: string) => `https://jobs.tidepool.test/${id}`;
  const NOTE = { text: 'Only the start of the post was checked', level: 'low' };
  let db: PGlite;
  let key: string;
  const rows = async <T>(sql: string, given: unknown[] = []) => (await db.query<T>(sql, given)).rows;
  const claim = async () => (await runAsService<{ got: { jobs: Unread[] } | null }>(db, 'select public.discover_unread($1) as got', [key]))[0]!.got?.jobs ?? null;
  const save = (done: object[]) => runAsService(db, 'select public.discover_unread_read($1, $2)', [key, JSON.stringify(done)]);
  const found = (via: string, source: string, ...jobs: object[]) => runAsService<{ added: number }>(db, `select public.discover_service_read(key => $1, via => $2, source => $3, jobs => $4, misses => '[]', used => 0, searched => '{}', problem => null) as added`, [key, via, source, JSON.stringify(jobs)]);
  const index = (id: string, over = {}) => ({ ...job(url(id), { title: id, reach: 'ask', why: 'Not sure', warnings: [NOTE], isShort: true }), ...over });
  const inPanel = (title: string) => rows<Record<string, unknown>>('select description, reach, blockers, fit, posted_at::date::text as posted, post_at is not null as again from public.jobs where title = $1', [title]);

  beforeAll(async () => {
    db = await freshDb({
      of: '20270104000000_job_whole_posts.sql',
      run: (old) => old.exec(`insert into public.jobs (lane, source, url, company, title, description, status) values
        ('site', 'Games Jobs Index', '${url('short')}', 'Tidepool', 'short', 'We make', 'new'), ('site', 'Games Jobs Index', '${url('over')}', 'Tidepool', 'over', 'We make', 'skipped'),
        ('site', 'Games Jobs Index', '${url('page')}#1', 'Tidepool', 'page', 'We make', 'new'), ('email', 'LinkedIn', 'https://www.linkedin.com/jobs/view/1/', 'Tidepool', 'mail', '', 'new')`),
    });
    await db.query(`update public.job_search set rules = $1, function_url = 'https://project.test/discover', is_on = true, quiet_from = null, quiet_to = null`, [JSON.stringify(RULES)]);
    key = (await rows<{ k: string }>(`select decrypted_secret k from vault.decrypted_secrets where name = 'discover_key'`))[0]!.k;
  }, 60_000);
  afterAll(() => db.close());

  test('only the open jobs with a short post and a link are read again', async () => {
    expect((await claim())!.map(({ url: link, job: its }) => [link, its.title, its.text])).toEqual([[url('short'), 'short', 'We make']]);
    // It's taken, so another run doesn't read it too.
    expect(await claim()).toBeNull();
  });
  test('its whole post replaces the start, and Claude rates it again', async () => {
    const [{ id }] = await rows<{ id: string }>(`update public.jobs set fit = 2, fit_notes = 'Hm' where title = 'short' returning id`) as [{ id: string }];
    await db.query(`insert into public.job_proposals (job_id, author, what, data, is_approved, decided_at) values ($1, $2, 'fit', '{"fit": 2}', true, now())`, [id, ROGER]);
    const [{ unread }] = await rows<{ unread: number }>('select id::int as unread from public.job_unread') as [{ unread: number }];
    await save([{ id: unread, post: { text: LONG, posted: '2026-12-20T00:00:00Z', reach: 'open', why: 'Anywhere', warnings: [{ text: 'Asks for 4 years of experience', level: 'medium' }] } }]);
    expect(await inPanel('short')).toEqual([{ description: LONG, reach: 'open', blockers: [{ text: 'Asks for 4 years of experience', level: 'medium' }], fit: null, posted: '2026-12-20', again: true }]);
    expect(await rows('select 1 from public.job_unread')).toEqual([]);
  });
  test('a new one waits outside the panel until its post is read', async () => {
    expect(await found('gamesjobsindex', 'Games Jobs Index', index('whole'), index('closed'), index('gone'), index('unread'), index('later'))).toEqual([{ added: 5 }]);
    expect(await inPanel('whole')).toEqual([]);
    const ids = Object.fromEntries((await claim())!.map(({ id, job: { title } }) => [title, id]));
    const miss = { company: 'Tidepool', title: 'closed', url: url('closed'), place: 'Canada', reason: 'closed', why: 'Only in Canada' };
    await save([{ id: ids.whole, job: { ...index('whole'), text: LONG, reach: 'open', why: 'Anywhere', warnings: [] } }, { id: ids.closed, miss, post: { text: LONG } }, { id: ids.gone, isGone: true }, { id: ids.unread }, { id: ids.later, isLater: true }]);
    expect(await inPanel('whole')).toMatchObject([{ description: LONG, reach: 'open', blockers: [] }]);
    expect(await inPanel('unread')).toMatchObject([{ description: 'We make games.', blockers: [NOTE] }]);
    expect(await rows(`select title, via, why from public.job_misses order by title`)).toEqual([{ title: 'closed', via: 'gamesjobsindex', why: 'Only in Canada' }, { title: 'gone', via: 'gamesjobsindex', why: 'Its page is gone' }]);
    expect([await inPanel('closed'), await inPanel('gone')]).toEqual([[], []]);
    expect(await rows(`select job ->> 'title' as title, next_at > now() + interval '5 minutes' as waits from public.job_unread`)).toEqual([{ title: 'later', waits: true }]);
  });
  const again = async (done: (id: number) => object) => {
    await db.exec('update public.job_unread set next_at = now()');
    await save((await claim())!.map(({ id }) => ({ id, ...done(id) })));
  };
  const waiting = () => rows(`select tries, job_id is not null as in_panel, next_at > now() + interval '23 hours' as a_day from public.job_unread`);
  test('after three tries, it comes in with what there is and is tried again each day', async () => {
    const isLater = () => ({ isLater: true });
    await again(isLater);
    expect([await inPanel('later'), await waiting()]).toEqual([[], [{ tries: 2, in_panel: false, a_day: false }]]);
    await again(isLater);
    expect(await inPanel('later')).toMatchObject([{ description: 'We make games.', blockers: [NOTE] }]);
    expect(await waiting()).toEqual([{ tries: 3, in_panel: true, a_day: true }]);
    await again(() => ({ post: { text: LONG, reach: 'open', why: 'Anywhere', warnings: [] } }));
    expect(await inPanel('later')).toMatchObject([{ description: LONG, blockers: [], again: true }]);
    expect(await waiting()).toEqual([]);
  });
  test('it stops after a week, or once nobody will apply', async () => {
    const wait = () => db.exec(`update public.jobs set status = 'new' where title = 'unread'; insert into public.job_unread (url, job_id, tries) select url, id, 3 from public.jobs where title = 'unread'`);
    await wait();
    for (let day = 1; day <= 7; day++) {
      expect(await waiting()).toHaveLength(1);
      await again(() => ({ isLater: true }));
    }
    expect(await waiting()).toEqual([]);
    await wait();
    await db.exec(`update public.jobs set status = 'skipped' where title = 'unread'`);
    expect([await claim(), await waiting()]).toEqual([[], []]);
  });
  test('a job with no post gets it from another source that has it', async () => {
    await found('theirstack', 'TheirStack', { ...job('https://tidepool.test/mail', { title: 'mail' }), text: LONG, reach: 'open', why: 'Anywhere', warnings: [] });
    expect(await inPanel('mail')).toMatchObject([{ description: LONG, reach: 'open' }]);
    // And a short one never takes the place of a whole one.
    await found('gamesjobsindex', 'Games Jobs Index', index('whole'));
    expect(await inPanel('whole')).toMatchObject([{ description: LONG }]);
    expect(await rows('select 1 from public.job_unread')).toEqual([]);
  });
  test('the dates of the Index fill in the ones that had none', async () => {
    await runAsService(db, `select public.discover_service_read(key => $1, via => 'gamesjobsindex', source => 'x', jobs => '[]', misses => '[]', used => 0, searched => '{}', problem => null, dates => $2)`, [key, JSON.stringify([{ url: url('over'), posted: '2026-12-22T00:00:00Z' }, { url: url('gone'), posted: '2026-12-01T00:00:00Z' }])]);
    expect(await inPanel('over')).toMatchObject([{ posted: '2026-12-22' }]);
    expect(await rows(`select posted_at::date::text as posted from public.job_misses where title = 'gone'`)).toEqual([{ posted: '2026-12-01' }]);
  });
  test('it starts a run only when there is something to read, and only with the key', async () => {
    const calls = async () => (await rows<{ n: number }>('select count(*)::int n from net.calls'))[0]!.n;
    await db.exec(`update public.job_services set is_on = false; update public.job_boards set is_on = false; delete from public.job_leads`);
    const before = await calls();
    await db.exec('select public.discover_start()');
    expect(await calls()).toBe(before);
    await found('gamesjobsindex', 'Games Jobs Index', index('next'));
    await db.exec('select public.discover_start()');
    expect(await calls()).toBe(before + 1);
    await expect(runAsService(db, `select public.discover_unread('wrong')`)).rejects.toThrow("isn't the key");
    await expect(runAsService(db, `select public.discover_unread_read('wrong', '[]')`)).rejects.toThrow("isn't the key");
  });
});
