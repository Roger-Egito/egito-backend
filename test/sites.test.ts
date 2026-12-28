/**
 * Job sites with a feed, and the posts of subreddits where people hire. Every job, company and person here is
 * made up, in the shape each site had on 2026-12-27.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Rules } from '../supabase/functions/discover/filter.ts';
import { readIndex } from '../supabase/functions/discover/gamesindex.ts';
import { isHiring, jobsOf } from '../supabase/functions/discover/reddit.ts';
import { type DueService, readService } from '../supabase/functions/discover/services.ts';
import { type DueSite, readSite } from '../supabase/functions/discover/sites.ts';
import { freshDb, runAs, runAsService } from './db.ts';

const RULES: Rules = {
  home: ['Coral City', 'Norway', 'South America'],
  fields: { games: { titles: [], not: ['artist*'], unsure: true }, ai: { titles: [], not: [], unsure: false }, other: { titles: ['tester'], not: [], unsure: false } },
  core: ['designer*', 'tester*'],
  senior: ['senior'],
  high: ['director*'],
  years: 5,
};
const NOW = Date.parse('2026-12-27T12:00:00Z');
const LATER = NOW + 60_000;
const FIRST = { first: '2026-12-01T00:00:00.000Z' };
const due = (via: string, over: Partial<DueSite> = {}): DueSite => ({ via, searched: FIRST, seen: [], rules: RULES, fields: {}, ...over });

/** Answers each address with its page, and 404 for any other. */
function web(pages: Record<string, string | number>) {
  const asked: string[] = [];
  let clock = NOW;
  const world = {
    fetch: async (url: string) => {
      asked.push(url);
      const page = pages[url] ?? 404;
      return typeof page === 'number' ? new Response('', { status: page }) : new Response(page);
    },
    now: () => clock,
    wait: async (ms: number) => void (clock += ms),
  };
  return { asked, world };
}
const rss = (...items: string[]) => `<?xml version="1.0"?><rss><channel><title>A site</title>${items.join('')}</channel></rss>`;

describe('Remote Game Jobs', () => {
  const FEED = 'https://remotegamejobs.com/feed.rss';
  const url = (id: string) => `https://remotegamejobs.com/jobs/${id}`;
  const item = (id: string, title: string, posted = 'Sat, 26 Dec 2026 10:00:00 +0000') => `<item><title>Tidepool &amp; Co is hiring ${title} (Remote Job)</title><link>${url(id)}</link><pubDate>${posted}</pubDate><description>Cut short</description></item>`;
  const page = (over = {}) => `<html><script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', description: '<div>We make games.</div><div>Be kind.</div>', applicantLocationRequirements: [{ name: 'Sweden' }, { name: 'Norway' }], baseSalary: { currency: 'USD', value: { minValue: 10, maxValue: 20, unitText: 'HOUR' } }, ...over })}</script></html>`;

  test('opens the pages of the titles to look for, and only those', async () => {
    const { asked, world } = web({ [FEED]: rss(item('1', 'Tester'), item('2', '3D Artist')), [url('1')]: page() });
    const read = await readSite(due('remotegamejobs'), world, LATER);
    expect(asked).toEqual([FEED, url('1')]);
    expect(read).toMatchObject({ used: 2, problem: null, seen: [url('1'), url('2')], misses: [{ title: '3D Artist', company: 'Tidepool & Co', url: url('2'), reason: 'title' }] });
    expect(read.jobs).toMatchObject([{ title: 'Tester', company: 'Tidepool & Co', url: url('1'), place: 'Sweden, Norway', pay: '10 to 20 USD per hour', text: 'We make games.\nBe kind.', posted: '2026-12-26T10:00:00.000Z', isRemote: true, reach: 'open' }]);
  });
  test('a job for every country there is says so in a word', async () => {
    const { world } = web({ [FEED]: rss(item('1', 'Tester')), [url('1')]: page({ applicantLocationRequirements: Array.from({ length: 240 }, (_, n) => ({ name: `Country ${n}` })) }) });
    expect((await readSite(due('remotegamejobs'), world, LATER)).jobs).toMatchObject([{ place: 'Anywhere', reach: 'open', why: 'Remote, from anywhere' }]);
  });
  test("what it had last time isn't looked at again", async () => {
    const { asked, world } = web({ [FEED]: rss(item('1', 'Tester')) });
    expect(await readSite(due('remotegamejobs', { seen: [url('1'), url('gone')] }), world, LATER)).toMatchObject({ used: 0, jobs: [], misses: [], seen: [url('1')] });
    expect(asked).toEqual([FEED]);
  });
  test('the first read only keeps what I can clearly take', async () => {
    const { asked, world } = web({ [FEED]: rss(item('1', 'Tester'), item('2', 'Designer'), item('3', 'Tester', 'Sun, 01 Nov 2026 10:00:00 +0000')), [url('1')]: page(), [url('2')]: page({ applicantLocationRequirements: { name: 'Canada' } }) });
    const read = await readSite(due('remotegamejobs', { searched: {} }), world, LATER);
    expect(asked).toEqual([FEED, url('1'), url('2')]);
    expect(read).toMatchObject({ jobs: [{ title: 'Tester' }], misses: [{ title: 'Designer', url: url('2'), reason: 'place', why: 'Remote, but listed in Canada' }], searched: { first: '2026-12-27T12:00:00.000Z' } });
    expect(read.seen).toHaveLength(3);
    // Later on, a job like the second one is kept to look at.
    expect((await readSite(due('remotegamejobs', { seen: [url('1')] }), world, LATER)).jobs).toMatchObject([{ title: 'Designer', reach: 'ask' }]);
  });
  test('a job that is gone is done with, and one that fails waits', async () => {
    const { world } = web({ [FEED]: rss(item('1', 'Tester'), item('2', 'Tester'), item('3', 'Tester')), [url('2')]: 500, [url('3')]: page() });
    expect(await readSite(due('remotegamejobs'), world, LATER)).toMatchObject({ used: 2, jobs: [{ url: url('3') }], seen: [url('1'), url('3')], problem: "Remote Game Jobs: answered 500 for a job's page" });
  });
  test('stops at a refusal, instead of asking for the next page', async () => {
    const { asked, world } = web({ [FEED]: rss(item('1', 'Tester'), item('2', 'Tester')), [url('1')]: 429, [url('2')]: page() });
    expect(await readSite(due('remotegamejobs'), world, LATER)).toMatchObject({ jobs: [], seen: [], problem: "Remote Game Jobs: answered 429 for a job's page" });
    expect(asked).toEqual([FEED, url('1')]);
  });
  test.each([[0, 1000], [0.9999, 4000]])('opens 15 pages at most, one to four seconds apart, and none after its time (%s)', async (random, pace) => {
    const chance = vi.spyOn(Math, 'random').mockReturnValue(random);
    const many = Array.from({ length: 30 }, (_, n) => String(n));
    const { asked, world } = web({ [FEED]: rss(...many.map((id) => item(id, 'Tester'))), ...Object.fromEntries(many.map((id) => [url(id), page()])) });
    expect((await readSite(due('remotegamejobs'), world, LATER)).seen).toHaveLength(15);
    expect([asked.length, world.now() - NOW]).toEqual([16, 15 * pace]);
    chance.mockRestore();
    expect((await readSite(due('remotegamejobs'), web({ [FEED]: rss(item('1', 'Tester')) }).world, NOW - 1)).seen).toEqual([]);
  });
  test('says so when the feed is refused or changed, and keeps what it had', async () => {
    const problem = async (page: string | number) => {
      const read = await readSite(due('remotegamejobs'), web({ [FEED]: page }).world, LATER);
      expect(read.seen).toBeUndefined();
      return read.problem;
    };
    expect(await problem(403)).toBe('Remote Game Jobs answered 403');
    expect(await problem('<html>Hello</html>')).toContain("doesn't look like before");
    expect(await problem(rss('<item><title>Something else</title></item>'))).toContain("doesn't look like before");
    expect((await readSite(due('remotegamejobs'), web({ [FEED]: rss(item('2', 'Artist'), '<item><title>Something else</title></item>') }).world, LATER)).problem).toBe("1 of the 2 jobs in Remote Game Jobs's feed couldn't be read");
  });
});

describe('Work With Indies', () => {
  const FEED = 'https://www.workwithindies.com/careers/rss.xml';
  const url = (id: string) => `https://www.workwithindies.com/careers/${id}`;
  const item = (id: string, title: string) => `<item><title>${title}</title><link>${url(id)}</link><description>We make games.  Tags: [Design] [Freelance]</description><pubDate>Sat, 26 Dec 2026 00:00:00 GMT</pubDate></item>`;
  const page = (where: string, pay = '') => `<html><script type="application/ld+json">{"@type": "JobPosting", "description": "Broken \_here", "applicantLocationRequirements": {"name": "United Kingdom"}}</script><div class="job-description-container"><div class="posted">December 26, 2026</div><div class="tags job-type">Contract</div><div class="tags location">Not read</div><div class="tags remote">${where}</div><div class="tags salary${pay ? '' : ' w-condition-invisible w-dyn-bind-empty'}">${pay}</div><div class="job-description w-richtext"><p>We make games.</p> <p>Be kind.</p></div><div class="company-divider-box"></div><div class="game-description w-richtext"><p>About us</p></div></div></html>`;
  test("opens the pages of the titles to look for, and keeps the site's own link", async () => {
    const { asked, world } = web({ [FEED]: rss(item('1', 'Tidepool is hiring a Tester to work from Anywhere'), item('2', 'Tidepool is hiring an Artist to work from Oslo')), [url('1')]: page('Remote', '$10 - $20') });
    const read = await readSite(due('workwithindies'), world, LATER);
    expect(asked).toEqual([FEED, url('1')]);
    expect(read).toMatchObject({ problem: null, seen: [url('1'), url('2')], misses: [{ title: 'Artist', place: 'Oslo' }] });
    expect(read.jobs).toMatchObject([{ title: 'Tester', company: 'Tidepool', url: url('1'), place: 'Anywhere', pay: '$10 - $20', text: 'We make games.\nBe kind.', isRemote: true, reach: 'open', warnings: [] }]);
  });
  test('the page says if it is remote, and the feed from where', async () => {
    const places = [['NA, SA, or EU', 'Remote'], ['GMT ± 2 hours', 'Remote'], ['NA & EU timezones', 'Remote'], ['United Kingdom', 'Remote'], ['Hartford, CT', 'On-site']] as const;
    const { world } = web({ [FEED]: rss(...places.map(([place], n) => item(String(n), `Tidepool is hiring a  Designer ${n} to work from ${place}`))), ...Object.fromEntries(places.map(([, where], n) => [url(String(n)), page(where)])) });
    const { jobs } = await readSite(due('workwithindies'), world, LATER);
    expect(jobs.map(({ place, isRemote, reach }) => [place, isRemote, reach])).toEqual([
      ['North America, South America, or Europe', true, 'open'],
      ['GMT ± 2 hours', true, 'ask'],
      ['North America & Europe timezones', true, 'ask'],
      ['United Kingdom', true, 'ask'],
      ['Hartford, CT', false, 'ask'],
    ]);
  });
  test('reads the pages of jobs that are in the panel already, each of them once', async () => {
    const again = ['gone', 'old', 'broken', 'down', 'late'].map(url);
    const { asked, world } = web({ [FEED]: rss(item('1', 'Tidepool is hiring a Tester to work from Anywhere')), [url('1')]: page('Remote'), [url('old')]: page('On-site', '$10'), [url('broken')]: '<html>New look</html>', [url('down')]: 429, [url('late')]: page('Remote') });
    const read = await readSite(due('workwithindies', { again }), world, LATER);
    expect(asked).toEqual([FEED, url('1'), ...again.slice(0, 4)]);
    expect(read.jobs).toHaveLength(1);
    expect(read.posts).toEqual([{ url: url('gone') }, { url: url('old'), remote: false, pay: '$10', text: 'We make games.\nBe kind.' }, { url: url('broken') }]);
    expect(read.problem).toBe("Work With Indies: answered 429 for a job's page");
  });
  test('when the site refuses, keeps what its feed says and asks for the pages another time', async () => {
    const items = ['Tester to work from Anywhere', 'Designer to work from GMT ± 2 hours', 'Designer to work from Oslo', 'Artist to work from Oslo'].map((job, n) => item(String(n), `Tidepool is hiring a ${job}`));
    const { asked, world } = web({ [FEED]: rss(...items), [url('0')]: 403 });
    const read = await readSite(due('workwithindies', { again: [url('old')] }), world, LATER);
    expect(asked).toEqual([FEED, url('0')]);
    expect(read).toMatchObject({ posts: [], unread: ['0', '1', '2'].map(url), seen: ['0', '1', '2', '3'].map(url), problem: "Work With Indies: answered 403 for a job's page" });
    expect(read.jobs.map(({ isRemote, reach, why }) => [isRemote, reach, why])).toEqual([
      [true, 'open', 'Remote, from anywhere'],
      [true, 'ask', 'Remote, but listed in GMT ± 2 hours'],
      [undefined, 'ask', "Listed in Oslo, and the feed doesn't say if it's remote"],
    ]);
    expect(read.jobs[0]!.warnings).toEqual([{ text: "Only the short text of the site's feed was checked, not the post", level: 'low' }]);
  });
  test('says when the page changed, and tries it again', async () => {
    const { world } = web({ [FEED]: rss(item('1', 'Tidepool is hiring a Tester to work from Anywhere')), [url('1')]: '<html>New look</html>' });
    expect(await readSite(due('workwithindies'), world, LATER)).toMatchObject({ jobs: [], misses: [], seen: [], problem: "Work With Indies: A job's page doesn't look like before" });
  });
});

describe('GameJobs.co', () => {
  const FEED = 'https://gamejobs.co/?format=atom';
  const url = (id: string) => `https://gamejobs.co/${id}`;
  const entry = (id: string, title: string) => `<entry>\n<title>${title}</title><id>${url(id)}</id><link rel="alternate" href="${url(id)}"></link><updated>2026-12-26T10:00:00+00:00</updated></entry>`;
  const page = (place: string, over = '') => `<article class="w800"><h1>Tester</h1><div><a href="/search?c=x" class="c">Tidepool</a></div><div><a href="/search?w=x" class="w">${place}</a></div>${over}<div><a class="btn mr10" href="https://jobs.lever.co/tidepool/1?a=1&amp;b=2" rel="nofollow">Apply</a></div><div class="job-description"><div><p>We make games.</p></div></div><div data-nosnippet class="banner-ad">Ad</div></article>`;
  test("gets the place, the text and the studio's own post from the page", async () => {
    const { world } = web({ [FEED]: `<feed>${entry('1', 'Tester at Large at Tidepool')}</feed>`, [url('1')]: page('Remote') });
    expect((await readSite(due('gamejobs'), world, LATER)).jobs).toMatchObject([{ title: 'Tester at Large', company: 'Tidepool', url: 'https://jobs.lever.co/tidepool/1?a=1&b=2', seenAt: url('1'), place: 'Remote', isRemote: true, text: 'We make games.', reach: 'open' }]);
  });
  test('leaves out one that closed, and says when the page changed', async () => {
    const { world } = web({ [FEED]: `<feed>${entry('1', 'Tester at Tidepool')}${entry('2', 'Tester at Driftwood')}</feed>`, [url('1')]: page('Oslo, Norway', '<p>This job might no longer be available.</p>'), [url('2')]: '<html>New look</html>' });
    expect(await readSite(due('gamejobs'), world, LATER)).toMatchObject({ jobs: [], misses: [], seen: [url('1')], problem: "GameJobs.co: A job's page doesn't look like before" });
  });
});

describe('Reddit', () => {
  test.each([
    ['[HIRING] Unity programmer for a card game', '', '', true],
    ['[Paid] Need a level designer', '', '', true],
    ['Looking for a composer', 'HIRING', 'We have a budget.', true],
    ['Looking for a writer', '', 'This is a paid position.', true],
    ['[HIRING] Someone to work on my game', '', 'No agencies. People for hire can write me.', true],
    ['Looking for work with us on a paid project', '', '', true],
    ['[FOR HIRE] Unity programmer', '', 'I have been paid by many studios.', false],
    ['3D artist', 'For Hire', '', false],
    ['Pixel artist available for work', '', 'Paid only.', false],
    ['Composer looking for a paid job', '', '', false],
    ['Concept artist, paid commissions', '', 'Here is my portfolio.', false],
    ['Looking for a programmer', '', 'It is not paid, but we share revenue.', false],
    ['[Unpaid] Looking for a tester', '', '', false],
    ['Join our team', '', 'We make games for fun.', false],
  ])('%s (%s)', (title, flair, text, is) => expect(isHiring(title, flair, text)).toBe(is));

  const post = (id: string, over = {}) => ({ type: 'post', id, title: '[HIRING] Unity programmer', author: 'reef_games', permalink: `https://www.reddit.com/r/gameDevJobs/comments/${id}/x/`, selfText: 'A small game.', linkFlairText: 'HIRING', isStickied: false, createdAt: '2026-12-27T10:00:00.000Z', ...over });
  test('turns a post into a job of whoever wrote it', () => {
    const jobs = jobsOf([post('1'), post('2', { isStickied: true }), post('3', { author: '[deleted]' }), post('4', { selfText: 'On-site in Oslo.' }), { type: 'status', warning: 'Not available' }]);
    expect(jobs).toEqual([
      { id: '1', title: '[HIRING] Unity programmer', company: 'u/reef_games', url: 'https://www.reddit.com/r/gameDevJobs/comments/1/x/', place: '', remote: true, posted: '2026-12-27T10:00:00.000Z', text: 'A small game.', kind: 'games' },
      expect.objectContaining({ id: '4', remote: false }),
    ]);
  });

  const service = (over: Partial<DueService> = {}): DueService => ({ via: 'reddit', key: 'k'.repeat(30), limit: 1000, usedMonth: 0, usedToday: 0, today: '2026-12-01', searched: {}, pending: [], rules: RULES, fields: {}, ...over });
  test('starts one search of both subreddits, with a cap on its cost, and collects it later', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const answers: object[] = [{ data: { id: 'run1' } }, { data: { status: 'SUCCEEDED', defaultDatasetId: 'set1' } }, [post('1'), post('2', { title: '[FOR HIRE] Artist', linkFlairText: 'FOR HIRE' })]];
    const world = { now: () => NOW, fetch: async (url: string, init: RequestInit) => (calls.push({ url, body: init.body && JSON.parse(init.body as string) }), Response.json(answers.shift())) };
    const started = await readService(service(), world, LATER);
    // A thousand over 31 days is 33 a day.
    expect(calls).toEqual([{ url: 'https://api.apify.com/v2/acts/automation-lab~reddit-scraper/runs?maxTotalChargeUsd=0.0426&timeout=600', body: { urls: ['https://www.reddit.com/r/gameDevClassifieds/', 'https://www.reddit.com/r/gameDevJobs/'], sort: 'new', postedAfter: '2026-12-26T12:00:00.000Z', maxPostsPerSource: 16, includeComments: false } }]);
    expect(started).toMatchObject({ used: 0, problem: null, pending: [{ name: 'posts', run: 'run1' }] });
    // Every post is paid for, also the ones that aren't jobs.
    expect(await readService(service({ pending: started.pending }), world, LATER)).toMatchObject({ used: 2, pending: [], misses: [], jobs: [{ company: 'u/reef_games', reach: 'open' }] });
  });
});

describe('Games Jobs Index', () => {
  const FILE = 'https://gamesjobsindex.com/jobs.json';
  const one = (id: string, over = {}) => ({ id, source_url: `https://boards.tidepool.test/${id}`, company: 'Tidepool', title: 'Tester', location: 'Remote', country: null, remote: true, workplace: 'remote', posted_at: '2026-12-26T10:00:00Z', first_seen: '2026-12-27T06:20:00.000Z', description_snippet: 'We make games.', salary_text: null, ...over });
  const canary = { id: 'canary', source_url: 'https://gamesjobsindex.com/', company: 'The Index', title: 'Tester, owned by someone', first_seen: '2026-12-27T06:36:00.000Z', _canary: true };
  const read = (searched: DueSite['searched'], ...records: unknown[]) => readIndex(due('gamesjobsindex', { searched }), web({ [FILE]: JSON.stringify({ _meta: {}, records: [...records, canary] }) }).world);
  const FOLLOWED = { first: '2026-12-20T00:00:00.000Z', until: '2026-12-26T07:00:00.000Z' };

  test('the first read has everything, with what I can clearly take on the board', async () => {
    const site = { location: 'Lisbon', country: 'PT', remote: false, workplace: 'onsite' };
    const got = await read({}, one('1', { posted_at: '2026-03-01T00:00:00Z' }), one('2', { title: '3D Artist' }), one('3', site));
    expect(got).toMatchObject({ used: 3, problem: null, searched: { first: '2026-12-27T12:00:00.000Z', until: '2026-12-27T06:20:00.000Z' } });
    expect(got.jobs).toMatchObject([{ title: 'Tester', url: 'https://boards.tidepool.test/1', reach: 'open', isRemote: true, warnings: [{ text: 'Only the start of the post was checked', level: 'low' }] }]);
    expect(got.misses).toMatchObject([{ title: '3D Artist', reason: 'title' }, { title: 'Tester', place: 'Lisbon, Portugal', reason: 'place', why: "On-site in Lisbon, Portugal, and the whole post wasn't checked" }]);
  });
  test('after that, only what the Index added since', async () => {
    const got = await read(FOLLOWED, one('old', { first_seen: FOLLOWED.until }), one('new'), one('unsure', { location: 'Oslo Office', country: 'SE', remote: false, workplace: null, posted_at: null, description_snippet: '' }), one('back', { posted_at: '2026-10-01T00:00:00Z' }));
    expect(got).toMatchObject({ used: 3, misses: [], searched: { first: FOLLOWED.first, until: '2026-12-27T06:20:00.000Z' } });
    expect(got.jobs.map(({ url, isRemote, reach }) => [url.split('/').at(-1), isRemote, reach])).toEqual([['new', true, 'open'], ['unsure', undefined, 'ask'], ['back', true, 'open']]);
    // Without a date of its own, it was posted by the day the Index found it.
    expect(got.jobs[1]).toMatchObject({ posted: '2026-12-27T06:20:00.000Z', why: "Listed in Oslo Office, Sweden, and the whole post wasn't checked", warnings: [{ text: "The post wasn't checked" }] });
  });
  test('says which jobs have more to read, and gives the dates of the ones from before once', async () => {
    const listed = [one('new'), one('plain', { source_url: 'http://tidepool.test/1' }), one('old', { first_seen: FOLLOWED.until, posted_at: null })];
    const got = await read(FOLLOWED, ...listed);
    expect(got.jobs.map(({ isShort, isOld, kind }) => [isShort, isOld, kind])).toEqual([[true, false, 'games'], [false, false, 'games']]);
    expect(got.dates).toContainEqual({ url: 'https://boards.tidepool.test/old', posted: FOLLOWED.until });
    expect((await read({ ...FOLLOWED, ...got.searched, until: FOLLOWED.until }, ...listed)).dates).toEqual([]);
  });
  test('nothing new is no problem', async () => {
    expect(await read({ ...FOLLOWED, until: '2026-12-27T06:20:00.000Z' }, one('1'))).toMatchObject({ used: 0, jobs: [], misses: [], problem: null });
  });
  test('jobs that share a page stay apart', async () => {
    const page = 'https://tidepool.test/careers';
    const got = await read(FOLLOWED, one('a', { source_url: page }), one('b b', { source_url: page, title: 'Designer' }), one('c', { source_url: `${page}#jobs` }), one('d', { source_url: `${page}#jobs` }));
    expect(got.jobs.map(({ url }) => url)).toEqual([`${page}#a`, `${page}#b%20b`, `${page}#jobs&c`, `${page}#jobs&d`]);
  });
  test('says when it refuses, or when the file is not what it was', async () => {
    const answers = (body: string | number) => readIndex(due('gamesjobsindex'), web({ [FILE]: body }).world);
    expect((await answers(403)).problem).toBe('Games Jobs Index answered 403');
    expect((await answers('<html>')).problem).toContain("couldn't be read");
    expect((await answers('{"records": []}')).problem).toContain("doesn't look like before");
    expect(await read(FOLLOWED, one('1'), { id: '2' })).toMatchObject({ used: 1, problem: "1 of the 2 jobs in Games Jobs Index's file couldn't be read" });
  });
});

describe('the database', () => {
  const OWNER = '00000000-0000-0000-0000-00000000000a';
  const FEEDS = ['gamejobs', 'remotegamejobs', 'workwithindies'];
  let db: PGlite;
  let key: string;
  const next = async () => (await runAsService<{ got: (DueService & DueSite) | null }>(db, 'select public.discover_service($1) as got', [key]))[0]!.got;
  const read = (seen: string[] | null) => runAsService(db, `select public.discover_service_read(key => $1, via => 'gamejobs', source => 'GameJobs.co', jobs => '[]', misses => '[]', used => 1, searched => '{"first": "2026-12-27T12:00:00Z"}', problem => null, seen => $2)`, [key, seen]);
  beforeAll(async () => {
    db = await freshDb();
    await db.query(`insert into auth.users (id, email) values ($1, 'a@x.test')`, [OWNER]);
    await db.query(`insert into public.portfolio_members (user_id, role, display_name) values ($1, 'owner', 'A')`, [OWNER]);
    key = (await db.query<{ decrypted_secret: string }>(`select decrypted_secret from vault.decrypted_secrets where name = 'discover_key'`)).rows[0]!.decrypted_secret;
  });
  beforeEach(async () => {
    await db.exec(`update public.job_search set rules = '${JSON.stringify(RULES)}', function_url = 'https://project.test/discover', is_on = true;
      update public.job_services set is_on = false, seen = '{}', searched = '{}', busy_until = null;
      update public.job_times set counted_from = now() - interval '2 days'`);
  });

  test('sites need no key, wait to be turned on, and are read twice a day', async () => {
    expect(await next()).toBeNull();
    expect(await runAs(db, OWNER, 'update public.job_services set is_on = true where via = any ($1) returning via, has_key, monthly_limit', [FEEDS])).toEqual(expect.arrayContaining(FEEDS.map((via) => ({ via, has_key: true, monthly_limit: null }))));
    expect([(await next())!.via, (await next())!.via, (await next())!.via, await next()]).toEqual([...FEEDS, null]);
  });
  test('keeps what a feed had, and a read that failed leaves it', async () => {
    await runAs(db, OWNER, `update public.job_services set is_on = true where via = 'gamejobs'`);
    expect(await next()).toMatchObject({ via: 'gamejobs', key: null, limit: null, seen: [], searched: {} });
    await read(['https://gamejobs.co/1']);
    await read(null);
    await db.exec(`update public.job_times set counted_from = now() - interval '2 days'`);
    expect(await next()).toMatchObject({ seen: ['https://gamejobs.co/1'], searched: { first: '2026-12-27T12:00:00Z' } });
  });
  test('a paid one always has a limit, and both on Apify fit in what is free', async () => {
    await expect(runAs(db, OWNER, `update public.job_services set monthly_limit = null where via = 'reddit'`)).rejects.toThrow('job_services_free');
    await expect(runAs(db, OWNER, `select public.job_service_connect('gamejobs', 'some-key-aaaaaaaaaaaaaaa')`)).rejects.toThrow('no such service');
    const limits = Object.fromEntries((await db.query<{ via: string; monthly_limit: number }>(`select via, monthly_limit from public.job_services where key_of = 'fantastic'`)).rows.map(({ via, monthly_limit }) => [via, monthly_limit]));
    expect(limits.fantastic! * 0.005 + 62 * 0.01 + limits.reddit! * 0.00115 + 31 * 0.003).toBeLessThan(5);
  });
  test('Reddit uses the key of the Apify account', async () => {
    await runAs(db, OWNER, `select public.job_service_connect('fantastic', 'some-key-aaaaaaaaaaaaaaa')`);
    await runAs(db, OWNER, `update public.job_services set is_on = via = 'reddit'`);
    expect(await next()).toMatchObject({ via: 'reddit', key: 'some-key-aaaaaaaaaaaaaaa', limit: 1000 });
  });

  describe('one read at a random time', () => {
    const moments = async (days: number) => (await db.query<{ at: string }>(`select to_char(r, 'HH24:MI') as at from public.job_times t, generate_series(0, $1 - 1) n, public.job_runs(t, date '2026-12-01' + n) r where t.is_limited order by n`, [days])).rows.map(({ at }) => at);
    /** Whether it's due at that time in Brazil today, or as many days later. */
    const isDue = async (time: string, later = 0, minutes = 0) => (await db.query<{ due: boolean }>(`select public.job_is_time('gamesjobsindex', ((public.job_local(now())::date + $2::int) + $1::time + make_interval(mins => $3)) at time zone 'America/Sao_Paulo') as due`, [time, later, minutes])).rows[0]!.due;
    /** Its moment today, or as many days later. */
    const today = async (later = 0) => (await db.query<{ at: string }>(`select to_char(r, 'HH24:MI') as at from public.job_times t, public.job_runs(t, public.job_local(now())::date + $1::int) r where t.is_limited`, [later])).rows[0]!.at;
    beforeEach(() => db.exec(`update public.job_services set is_on = via = 'gamesjobsindex', started_at = null; update public.job_search set quiet_from = null, quiet_to = null;
      update public.job_times set first_run = '04:00', counted_from = now() - interval '2 days', asked_at = null where via = 'gamesjobsindex'`));

    test('each day has its own, always in the four hours, and it stays the same', async () => {
      const all = await moments(200);
      expect(all.every((at) => at >= '04:00' && at < '08:00')).toBe(true);
      expect(new Set(all).size).toBeGreaterThan(90);
      expect([all.some((at) => at < '04:30'), all.some((at) => at >= '07:30')]).toEqual([true, true]);
      expect(await moments(200)).toEqual(all);
    });
    test("it's due for an hour from its moment, and not after", async () => {
      const at = await today();
      expect([await isDue(at, 0, -1), await isDue(at), await isDue(at, 0, 59), await isDue(at, 0, 60), await isDue('20:00')]).toEqual([false, true, true, false, false]);
    });
    test('a day that was read is over, whatever changes after', async () => {
      await db.exec(`update public.job_services set started_at = (public.job_local(now())::date + time '00:01') at time zone 'America/Sao_Paulo' where via = 'gamesjobsindex'`);
      expect([await isDue(await today()), await isDue(await today(1), 1)]).toEqual([false, true]);
      await runAs(db, OWNER, `select public.job_set_times('gamesjobsindex', '10:00', null)`);
      await db.exec(`update public.job_times set counted_from = now() - interval '2 days'`);
      expect([await isDue(await today()), await isDue(await today(1), 1)]).toEqual([false, true]);
    });
    test("can't be searched by hand, alone or with all", async () => {
      await expect(runAs(db, OWNER, `select public.job_search_now('gamesjobsindex')`)).rejects.toThrow('only read once a day');
      await runAs(db, OWNER, `update public.job_services set is_on = true where via = 'gamejobs'`);
      await runAs(db, OWNER, 'select public.job_search_now()');
      expect((await db.query(`select via from public.job_times where asked_at is not null and via like 'game%'`)).rows).toEqual([{ via: 'gamejobs' }]);
    });
    test('the whole window stays out of the quiet time and in the day', async () => {
      await expect(runAs(db, OWNER, `select public.job_set_quiet('07:00', '07:30')`)).rejects.toThrow('gamesjobsindex');
      await runAs(db, OWNER, `select public.job_set_quiet('23:00', '04:00')`);
      await expect(runAs(db, OWNER, `select public.job_set_times('gamesjobsindex', '12:00', null)`)).rejects.toThrow('quiet time');
      await expect(runAs(db, OWNER, `select public.job_set_times('gamesjobsindex', '13:00', null)`)).rejects.toThrow('start by 12:00');
      await runAs(db, OWNER, `select public.job_set_times('gamesjobsindex', '05:00', null)`);
    });
    // Last, since it changes the schedule itself.
    test('handing it out counts as the read of the day, even if the run breaks', async () => {
      // Its moment is right now.
      await db.exec(`create or replace function public.job_moment(starts timestamp, window_minutes int) returns timestamp language sql stable set search_path = '' as 'select public.job_local(now())'`);
      await db.exec(`update public.job_times set counted_from = now() - interval '2 days'`);
      expect((await next())?.via).toBe('gamesjobsindex');
      await db.exec(`update public.job_services set busy_until = null; update public.job_times set counted_from = now() - interval '2 days'`);
      expect(await next()).toBeNull();
    });
  });
});

test('jobs of Work With Indies that were in the panel get their whole post, and new stars from Claude', async () => {
  const OWNER = '00000000-0000-0000-0000-00000000000a';
  const SHORT = `[{"text": "Only the short text of the site's feed was checked, not the post", "level": "low"}, {"text": "Asks for Norwegian", "level": "high"}]`;
  const url = (id: string) => `https://www.workwithindies.com/careers/${id}`;
  const db = await freshDb({
    of: '20270102000000_job_site_posts.sql',
    run: async (old) => {
      await old.query(`insert into auth.users (id, email) values ($1, 'a@x.test')`, [OWNER]);
      const add = (id: string, over: Record<string, unknown> = {}) => {
        const row: Record<string, unknown> = { lane: 'site', source: 'Work With Indies', url: url(id), company: 'Tidepool', title: id, description: 'Short.', blockers: SHORT, ...over };
        return old.query(`insert into public.jobs (${Object.keys(row).join(', ')}) values (${Object.keys(row).map((_, n) => `$${n + 1}`).join(', ')})`, Object.values(row));
      };
      await add('pending');
      await add('approved', { fit: 3, fit_notes: 'From the short text', blockers: '[]' });
      await add('mine', { fit: 5 });
      await add('sheet', { lane: 'import', source: 'Spreadsheet', description: 'My notes', status: 'rejected', is_applied: true, fit: 2 });
      await add('studio', { lane: 'board', source: 'greenhouse', url: 'https://boards.tidepool.test/1', description: 'The whole post' });
      await add('elsewhere', { source: 'Remote Game Jobs', url: 'https://remotegamejobs.com/jobs/1' });
      await old.query(`insert into public.job_finds (job_id, via, url) select id, 'workwithindies', $1 from public.jobs where title = 'studio'`, [url('studio')]);
      await old.query(`insert into public.job_proposals (what, job_id, data, author, decided_at, is_approved) select 'fit', id, '{"fit": 3}', $1, case when title = 'approved' then now() end, case when title = 'approved' then true end from public.jobs where title in ('pending', 'approved')`, [OWNER]);
    },
  });
  try {
    const again = async () => (await db.query<{ again: string[] }>(`select again from public.job_services where via = 'workwithindies'`)).rows[0]!.again;
    const list = await again();
    expect([...list].sort()).toEqual(['approved', 'mine', 'pending', 'sheet'].map(url));
    expect(list.at(-1)).toBe(url('sheet'));

    const key = (await db.query<{ decrypted_secret: string }>(`select decrypted_secret from vault.decrypted_secrets where name = 'discover_key'`)).rows[0]!.decrypted_secret;
    const save = (posts: object[]) => runAsService(db, `select public.discover_service_read(key => $1, via => 'workwithindies', source => 'Work With Indies', jobs => '[]', misses => '[]', used => 0, searched => '{}', problem => null, posts => $2)`, [key, JSON.stringify(posts)]);
    await save(['approved', 'mine', 'sheet'].map((id) => ({ url: url(id), text: 'The whole post', pay: '$10', remote: true })));
    expect(await again()).toEqual([url('pending')]);
    await save([{ url: url('pending'), text: 'The whole post', remote: false }]);
    expect(await again()).toEqual([]);
    await runAsService(db, `select public.discover_service_read(key => $1, via => 'workwithindies', source => 'Work With Indies', jobs => '[]', misses => '[]', used => 0, searched => '{}', problem => null, unread => $2)`, [key, [url('refused')]]);
    expect(await again()).toEqual([url('refused')]);

    const { rows } = await db.query<Record<string, unknown>>(`select title, description, pay, is_remote, fit, blockers, (select count(*)::int from public.job_proposals p where p.job_id = j.id) as ratings from public.jobs j order by title`);
    const language = [{ text: 'Asks for Norwegian', level: 'high' }];
    expect(rows.filter(({ title }) => title !== 'elsewhere' && title !== 'studio')).toEqual([
      { title: 'approved', description: 'The whole post', pay: '$10', is_remote: true, fit: null, blockers: [], ratings: 0 },
      { title: 'mine', description: 'The whole post', pay: '$10', is_remote: true, fit: 5, blockers: language, ratings: 0 },
      { title: 'pending', description: 'The whole post', pay: '', is_remote: false, fit: null, blockers: language, ratings: 0 },
      { title: 'sheet', description: 'The whole post\n\nMy notes', pay: '$10', is_remote: true, fit: 2, blockers: language, ratings: 0 },
    ]);
    expect((await db.query<{ title: string }>('select title from public.job_unrated() order by title')).rows.map(({ title }) => title)).toEqual(['approved', 'elsewhere', 'pending', 'studio']);
  } finally {
    await db.close();
  }
}, 60_000);

test("saved links of Reddit's posts that had the site twice are mended, and others stay", async () => {
  const twice = (id: string) => `https://www.reddit.comhttps://www.reddit.com/r/gameDevJobs/comments/${id}/x/`;
  const db = await freshDb({
    of: '20270103000000_job_reddit_links.sql',
    run: async (old) => {
      await old.query(`insert into public.jobs (lane, source, url, company, title) values ('site', 'Reddit', $1, 'u/reef', 'A'), ('site', 'Else', 'https://tidepool.test/1', 'Tidepool', 'B')`, [twice('1')]);
      await old.query(`insert into public.job_finds (job_id, via, url) select id, 'reddit', url from public.jobs where title = 'A'`);
      await old.query(`insert into public.job_misses (via, url, company, title, reason) values ('reddit', $1, 'u/reef', 'C', 'title')`, [twice('2')]);
    },
  });
  try {
    const { rows } = await db.query<{ url: string }>('select url from public.jobs union all select url from public.job_finds union all select url from public.job_misses order by url');
    expect(rows.map(({ url }) => url)).toEqual(['https://tidepool.test/1', ...['1', '1', '2'].map((id) => `https://www.reddit.com/r/gameDevJobs/comments/${id}/x/`)]);
  } finally {
    await db.close();
  }
}, 60_000);
