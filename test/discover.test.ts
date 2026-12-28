/**
 * Jobs that come in by themselves: the first filter, one round of reading job boards, and what the
 * database hands out and saves. Every studio, job and address here is made up.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { askDetail, askList, type Board, type Listed, readList, textOf } from '../supabase/functions/discover/boards.ts';
import { judge, type Miss, type Rules, type Verdict, yearsAsked } from '../supabase/functions/discover/filter.ts';
import { discover, type DueBoard, type Read, type World } from '../supabase/functions/discover/run.ts';
import { freshDb, runAs, runAsService } from './db.ts';

const RULES: Rules = {
  home: ['Atlantis', 'Coral City', 'Southern Seas'],
  fields: { games: { titles: [], not: ['artist*', 'legal'], unsure: true }, ai: { titles: ['prompt*'], not: [], unsure: false }, other: { titles: ['tester*'], not: [], unsure: false } },
  core: ['designer*', 'tester*', 'programmer*'],
  senior: ['senior'],
  high: ['director*'],
  years: 5,
};
const job = (over: Partial<Listed> = {}): Listed => ({ id: '1', title: 'Game Designer', url: 'https://x.test/1', place: 'Oslo, Norway', text: 'We make games.', ...over });
const look = (over: Partial<Listed> = {}, kind = 'games') => judge(job(over), kind, RULES) as Partial<Verdict & Miss>;

describe('the first filter', () => {
  test.each<[string, Partial<Listed>, string]>([
    ['in my country', { place: 'Coral City' }, 'open'],
    ['remote with my region named', { place: 'Remote', text: 'We hire remotely. Candidates based in the Southern Seas are welcome.' }, 'open'],
    ['remote from anywhere', { place: 'Remote, Worldwide' }, 'open'],
    ['remote and silent', { place: 'Remote' }, 'open'],
    ['remote but listed in a country', { place: 'Remote, Norway' }, 'ask'],
    ['on-site and silent', {}, 'ask'],
    ['help with moving', { text: 'We offer relocation support.' }, 'helps'],
    ['a visa', { text: 'Visa sponsorship is available for this role.' }, 'helps'],
    ['no visa', { text: 'We are unable to provide visa sponsorship.' }, 'closed'],
    ['no visa, but help with moving inside the country', { text: "We can't sponsor visas." }, 'closed'],
    ['someone who can already work there', { text: 'You must be authorized to work in Norway.' }, 'closed'],
    ['remote, in touch with people', { place: 'Remote', text: 'You need to be in touch with ad networks.' }, 'open'],
    ['remote for residents only', { place: 'Remote', text: 'You must be located in Norway.' }, 'closed'],
    ['sponsors of an event, not of a visa', { text: 'You will manage our sponsorship deals and support sponsors.' }, 'ask'],
    ['a language named after my country', { title: 'Tester (Portuguese - Brazil)', place: 'Oslo' }, 'ask'],
    ['a league named after my region', { title: 'Tester, Southern Seas League' }, 'ask'],
    ['remote with my country in the title', { title: 'Tester (Atlantis)', place: 'Remote' }, 'open'],
    ['a legal line about equal opportunities', { text: 'We are an equal opportunity employer and support work authorization to work in any state.' }, 'ask'],
  ])('%s', (_, over, reach) => expect(look(over).reach ?? look(over).reason).toBe(reach === 'ask' && !look(over).reach ? 'place' : reach));

  test.each([
    ['at home in an office', { place: 'Coral City' }, false],
    ['at home, by its source', { place: 'Coral City', remote: true }, true],
    ['at home, by its text', { place: 'Coral City', text: 'This role is fully remote.' }, true],
    ['at home and hybrid', { place: 'Coral City', text: 'This is a hybrid role.\nRemote role for some teams.' }, false],
    ['somewhere else', { place: 'Remote', text: 'Work from anywhere.' }, true],
    ['somewhere else, with help to move', { text: 'We offer relocation support.' }, false],
  ])('says whether it is remote: %s', (_, over, isRemote) => expect(look(over)).toMatchObject({ isRemote }));

  test('says which line made it decide', () => {
    expect(look({ text: 'We make games.\n- We are unable to provide visa sponsorship.\nApply now.' }).why).toBe('We are unable to provide visa sponsorship.');
  });
  test('leaves out titles I would never take, and keeps unsure jobs only when they are close to what I do', () => {
    expect(look({ title: 'Senior Artist', place: 'Coral City' })).toEqual({ reason: 'title', why: '"artist" is a word to leave out' });
    expect(look({ title: 'Event Planner' })).toMatchObject({ reason: 'place' });
    expect(look({ title: 'Event Planner', place: 'Coral City' })).toMatchObject({ reach: 'open' });
    expect(look({ title: 'Prompt Designer' }, 'ai')).toMatchObject({ reason: 'place' });
    expect(look({ title: 'Driver', place: 'Coral City' }, 'ai')).toEqual({ reason: 'title', why: 'None of the words to look for are in the title' });
  });
  test("warns about what's in the way, and how serious it is", () => {
    expect(look({ title: 'Senior Game Designer', place: 'Coral City', text: 'You have 3-5 years of experience.' })).toMatchObject({ warnings: [{ text: 'The title is for someone more senior', level: 'medium' }, { text: 'Asks for 3 years of experience', level: 'medium' }] });
    expect(look({ title: 'Design Director', place: 'Coral City' })).toMatchObject({ warnings: [{ text: 'The title is for someone more senior', level: 'high' }] });
    expect(look({ place: 'Coral City', text: 'You have 8+ years of experience.' })).toMatchObject({ warnings: [{ text: 'Asks for 8 years of experience', level: 'high' }] });
    expect(look({ place: 'Coral City', text: 'You are fluent in German.' })).toMatchObject({ warnings: [{ text: 'Asks for German', level: 'high' }] });
    expect(look({ place: 'Coral City', text: 'Fluent German is a plus.' })).toMatchObject({ warnings: [] });
  });
  test('reads the years asked, not the years a studio has', () => {
    expect(yearsAsked('2+ years of experience with C#.\n4 years working on games.')).toBe(4);
    expect(yearsAsked('Our team has 20 years of experience.\n10 years of experience is a plus.')).toBe(0);
  });
});

const greenhouse = (jobs: object[]) => JSON.stringify({ jobs });
const listed = (id: number, title: string, place: string, text = 'We make games.', days = 1, edited?: string) => ({ id, title, absolute_url: `https://jobs.test/${id}`, location: { name: place }, first_published: new Date(Date.UTC(2026, 11, 25 - days)).toISOString(), updated_at: edited, content: `&lt;p&gt;${text}&lt;/p&gt;` });

test('reads a list, with text that was escaped twice', () => {
  const board: Board = { system: 'greenhouse', slug: 'tidepool', region: '' };
  const [one] = readList(board, greenhouse([listed(7, 'Tester', 'Oslo', 'Salt &amp;amp; sand')]), 0).jobs;
  expect(one).toMatchObject({ id: '7', title: 'Tester', url: 'https://jobs.test/7', place: 'Oslo' });
  expect(textOf(one!)).toBe('Salt & sand');
  expect(askDetail(board, one!)).toBeUndefined();
});

/** A clock that only moves when something waits, and the answers for each address. */
function world(answers: (url: string, headers: Record<string, string>) => Response) {
  let now = Date.UTC(2026, 11, 25);
  const calls: { url: string; at: number }[] = [];
  const it: World = {
    now: () => now,
    wait: async (ms) => void (now += ms),
    fetch: async (url, init) => {
      calls.push({ url, at: now });
      return answers(url, init.headers as Record<string, string>);
    },
  };
  return { it, calls };
}
function store() {
  const saved: Record<string, Read> = {};
  const failed: Record<string, string> = {};
  const finished: string[] = [];
  return {
    saved,
    failed,
    finished,
    save: async (board: string, read: Read) => ((saved[board] = read), read.jobs.length),
    fail: async (board: string, problem: string) => void (failed[board] = problem),
    done: async (boards: string[]) => void finished.push(...boards),
  };
}
const due = (over: Partial<DueBoard> = {}): DueBoard => ({ id: 'a', system: 'greenhouse', slug: 'tidepool', region: '', name: 'Tidepool', field: 'games', isNew: false, etag: null, seen: [], failures: 0, datedAt: '2026-12-25T00:00:00+00:00', ...over });

describe('one round', () => {
  test('saves only new matches', async () => {
    const kept = store();
    const { it } = world(() => new Response(greenhouse([listed(1, 'Tester', 'Coral City'), listed(2, 'Game Designer', 'Coral City'), listed(3, 'Artist', 'Coral City'), listed(4, 'Programmer', 'Oslo')]), { headers: { etag: 'W/"2"' } }));
    const done = await discover([due({ seen: ['1', '9'] })], RULES, kept, it);
    expect(kept.saved.a).toMatchObject({ etag: 'W/"2"', seen: ['1', '2', '3', '4'], isNew: false });
    expect(kept.saved.a!.jobs.map((found) => [found.title, found.reach])).toEqual([['Game Designer', 'open'], ['Programmer', 'ask']]);
    expect(kept.saved.a!.misses).toEqual([{ title: 'Artist', url: 'https://jobs.test/3', place: 'Coral City', posted: '2026-12-24T00:00:00.000Z', reason: 'title', why: '"artist" is a word to leave out' }]);
    expect(done).toMatchObject({ boards: 1, added: 2, failed: 0 });
  });
  test('writes nothing for a board that did not change', async () => {
    const kept = store();
    const { it } = world((_, headers) => (headers['If-None-Match'] === 'W/"2"' ? new Response(null, { status: 304 }) : new Response(greenhouse([listed(1, 'Tester', 'Oslo')]))));
    await discover([due({ etag: 'W/"2"', seen: ['1'] }), due({ id: 'b', slug: 'driftwood', seen: ['1'] })], RULES, kept, it);
    expect([kept.saved, kept.finished]).toEqual([{}, ['a', 'b']]);
  });
  test('says when posts from before were edited, each edit once', async () => {
    const list = [listed(1, 'Tester', 'Oslo', '', 9, '2026-12-25T06:00:00-05:00'), listed(2, 'Artist', 'Oslo', '', 9, '2026-12-20T00:00:00Z')];
    const { it, calls } = world((_, headers) => (headers['If-None-Match'] ? new Response(null, { status: 304 }) : new Response(greenhouse(list), { headers: { etag: '"2"' } })));
    const read = async (over: Partial<DueBoard>) => {
      const kept = store();
      await discover([due({ seen: ['1', '2'], ...over })], RULES, kept, it);
      return kept.saved.a;
    };
    const edited = { url: 'https://jobs.test/1', posted: '2026-12-16T00:00:00.000Z', edited: '2026-12-25T11:00:00.000Z' };
    expect(await read({})).toMatchObject({ jobs: [], misses: [], dates: [edited], datedAt: edited.edited });
    expect(await read({ datedAt: edited.edited, etag: null })).toMatchObject({ dates: [], datedAt: edited.edited });
    expect(await read({ datedAt: edited.edited, etag: '"2"' })).toBeUndefined();
    // The first time it gets the whole list, with the dates of every post.
    expect((await read({ datedAt: null, etag: '"2"' }))!.dates).toHaveLength(2);
    expect(calls).toHaveLength(4);
  });
  test('a new board only keeps recent jobs I can clearly take', async () => {
    const kept = store();
    const { it } = world(() => new Response(greenhouse([listed(1, 'Tester', 'Coral City'), listed(2, 'Tester', 'Oslo'), listed(3, 'Game Designer', 'Coral City', 'We make games.', 90)])));
    await discover([due({ isNew: true })], RULES, kept, it);
    expect(kept.saved.a).toMatchObject({ isNew: false, seen: ['1', '2', '3'] });
    expect(kept.saved.a!.jobs.map(({ url }) => url)).toEqual(['https://jobs.test/1']);
    expect(kept.saved.a!.misses.map((missed) => [missed.url, missed.reason])).toEqual([['https://jobs.test/2', 'place']]);
  });
  test('the same job in two cities is one, with the city that suits me', async () => {
    const kept = store();
    const { it } = world(() => new Response(greenhouse([listed(1, 'Tester', 'Oslo'), listed(2, 'Tester', 'Coral City')])));
    await discover([due()], RULES, kept, it);
    expect(kept.saved.a!.jobs.map((found) => found.place)).toEqual(['Coral City']);
  });
  test('asks one address once a second at most, and stops in time', async () => {
    const kept = store();
    const { it, calls } = world(() => new Response(greenhouse([])));
    await discover(Array.from({ length: 150 }, (_, at) => due({ id: `b${at}`, slug: `studio${at}` })), RULES, kept, it);
    const gaps = calls.slice(1).map(({ at }, index) => at - calls[index]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1000);
    expect(calls.length).toBeLessThanOrEqual(101);
    // The ones it didn't get to aren't broken, and aren't done.
    expect(kept.failed).toEqual({});
    expect(kept.finished).toHaveLength(calls.length);
  });
  test('a board that fails does not stop the others', async () => {
    const kept = store();
    const { it } = world((url) => (url.includes('sunken') ? new Response('gone', { status: 404 }) : new Response(greenhouse([listed(1, 'Tester', 'Oslo')]))));
    await discover([due({ slug: 'sunken' }), due({ id: 'b' })], RULES, kept, it);
    expect(kept.failed).toEqual({ a: 'It answered 404' });
    expect(kept.saved.b!.jobs).toHaveLength(1);
    expect(kept.finished).toEqual(['a', 'b']);
  });
  test('a job whose page does not answer waits for the next round', async () => {
    const kept = store();
    const board = due({ system: 'smartrecruiters', slug: 'Tidepool' });
    const list = askList(board).url;
    const { it } = world((url) => (url === list ? new Response(JSON.stringify({ totalFound: 1, content: [{ id: '5', name: 'Tester', location: { city: 'Coral City' }, ref: 'https://x.test/5' }] }), { headers: { etag: '"1"' } }) : new Response('busy', { status: 503 })));
    await discover([board], RULES, kept, it);
    expect(kept.saved.a).toMatchObject({ seen: [], etag: null, jobs: [] });
    expect(kept.finished).toEqual([]);
  });
});

describe('the database', () => {
  const OWNER = '00000000-0000-0000-0000-00000000000a';
  const EDITOR = '00000000-0000-0000-0000-00000000000e';
  let db: PGlite;
  let key: string;
  const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;
  const claim = async () => (await runAsService<{ got: { boards: DueBoard[]; rules: Rules } }>(db, 'select public.discover_claim($1) as got', [key]))[0]!.got;
  const save = async (board: string, jobs: object[], is_new = false) =>
    (await runAsService<{ added: number }>(db, 'select public.discover_save($1, $2, $3, $4, $5, $6, $7) as added', [key, board, '"1"', ['1'], is_new, JSON.stringify(jobs), '[]']))[0]!.added;
  const finish = (boards: DueBoard[]) => runAsService(db, 'select public.discover_done($1, $2)', [key, boards.map(({ id }) => id)]);
  const found = (over = {}) => ({ title: 'Tester', url: 'https://jobs.test/1', place: 'Coral City', text: 'We make games.', pay: '', posted: '2026-12-24T00:00:00Z', reach: 'open', why: "It's in Coral City", warnings: [{ text: 'Asks for 3 years of experience', level: 'medium' }], ...over });

  beforeAll(async () => {
    db = await freshDb();
    await db.query(`insert into auth.users (id, email) values ($1, 'a@x.test'), ($2, 'e@x.test')`, [OWNER, EDITOR]);
    await db.query(`insert into public.portfolio_members (user_id, role, email, display_name) values ($1, 'owner', 'a@x.test', 'A'), ($2, 'editor', 'e@x.test', 'E')`, [OWNER, EDITOR]);
    key = (await one<{ decrypted_secret: string }>(`select decrypted_secret from vault.decrypted_secrets where name = 'discover_key'`)).decrypted_secret;
  });
  beforeEach(async () => {
    await db.exec(`truncate public.job_boards, public.jobs cascade; truncate net.calls;
      update public.job_search set rules = '${JSON.stringify(RULES)}', function_url = 'https://project.test/discover', is_on = true;
      update public.job_times set counted_from = now() - interval '3 days' where via = 'studios';
      insert into public.job_boards (system, slug, name) values ('greenhouse', 'tidepool', 'Tidepool'), ('lever', 'driftwood', 'Driftwood');`);
  });

  test('the schedule calls the function only when something is due', async () => {
    const calls = async () => (await one<{ n: number }>('select count(*)::int as n from net.calls')).n;
    await db.exec('select public.discover_start()');
    expect(await one('select url, headers from net.calls')).toMatchObject({ url: 'https://project.test/discover', headers: { 'x-discover-key': key } });
    await claim();
    await db.exec('select public.discover_start()');
    expect(await calls()).toBe(1);
    await db.exec(`update public.job_boards set read_at = null; update public.job_search set is_on = false; select public.discover_start()`);
    expect(await calls()).toBe(1);
    expect((await claim()).boards).toEqual([]);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect((await db.query('select jobname, schedule from cron.job where jobname in (\'discover-jobs\', \'forget-old-runs\') order by jobname')).rows).toEqual([{ jobname: 'discover-jobs', schedule: '*/2 * * * *' }, { jobname: 'forget-old-runs', schedule: '17 4 * * *' }]);
  });
  describe('the jobs that are rejected by themselves', () => {
    const POST = 'We make games about boats and the people who sail them. '.repeat(5);
    const VISA = 'The place or the visa';
    let made = 0;
    const add = async (over: Record<string, unknown> = {}) => {
      const job = { lane: 'board', company: 'Tidepool', title: 'Tester', url: `https://jobs.test/rule-${++made}`, location: 'Oslo', description: POST, reach: 'ask', is_remote: false, blockers: '[]', added_by: null, ...over };
      return (await one<{ id: string }>(`insert into public.jobs (${Object.keys(job).join(', ')}) values (${Object.keys(job).map((_, at) => `$${at + 1}`).join(', ')}) returning id`, Object.values(job))).id;
    };
    const sweep = () => db.exec('select public.discover_start()');
    const why = async (id: string) => {
      const { status, status_note } = await one<{ status: string; status_note: string }>('select status, status_note from public.jobs where id = $1', [id]);
      return status === 'skipped' ? status_note : status;
    };
    const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

    test.each<[string, Record<string, unknown>, string]>([
      ['on-site with no word about a visa', {}, VISA],
      ['on-site, and it mentions a visa', { description: `${POST}Ask us about your visa.` }, 'new'],
      ['on-site, and it mentions a work permit', { description: `${POST}A work permit can take 3 months.` }, 'new'],
      ['on-site, and it helps with the move', { reach: 'helps' }, 'new'],
      ['on-site at home', { reach: 'open' }, 'new'],
      ['remote, but listed in another country', { is_remote: true }, 'new'],
      ['nobody knows if it is remote', { is_remote: null }, 'new'],
      ['with no place', { location: '' }, 'new'],
      ['only the start of the post was read', { description: 'We make games.' }, 'new'],
      ['a source that says it did not have the whole post', { blockers: '[{"text": "The post wasn\'t checked", "level": "low"}]' }, 'new'],
      ['posted over a month ago', { reach: 'open', posted_at: ago(32) }, 'Too old'],
      ['posted less than a month ago', { reach: 'open', posted_at: ago(27) }, 'new'],
      ['with no date, found over a month ago', { reach: 'open', found_at: ago(32) }, 'Too old'],
      ['old and edited since', { reach: 'open', posted_at: ago(32), edited_at: ago(1) }, 'Too old'],
      ['a favorite', { is_favorite: true, posted_at: ago(32) }, 'new'],
      ['added by a person', { added_by: OWNER, posted_at: ago(32) }, 'new'],
    ])('%s', async (_, over, expected) => {
      const id = await add(over);
      await sweep();
      expect(await why(id)).toBe(expected);
    });
    test('says why, by nobody, and a job that is put back stays', async () => {
      const id = await add({ posted_at: ago(32) });
      await sweep();
      expect(await runAs(db, OWNER, 'select rejected_by, status_note from public.job_facts where id = $1', [id])).toEqual([{ rejected_by: null, status_note: VISA }]);
      await runAs(db, OWNER, `select public.job_set_status($1, 'new', 'skipped')`, [id]);
      await sweep();
      expect(await why(id)).toBe('new');
    });
    test('leaves alone what someone works on, or what Claude proposed about it', async () => {
      const [asked, sent, helped, free] = [await add(), await add({ title: 'Writer' }), await add({ title: 'Artist' }), await add({ title: 'Producer' })];
      await db.query(`insert into public.claude_requests (job_id, asked_by, instructions) values ($1, $2, 'Draft it')`, [asked, OWNER]);
      await db.query(`insert into public.job_proposals (what, job_id, seen, data, author) values ('status', $1, 'new', '{"status": "applied"}', $3), ('fit', $2, 'new', '{"fit": 4, "reach": "helps"}', $3)`, [sent, helped, OWNER]);
      await sweep();
      expect(await Promise.all([asked, sent, helped, free].map(why))).toEqual(['new', 'new', 'new', VISA]);
    });
    test('is over before anything is rated', async () => {
      await add();
      await sweep();
      expect(await one('select count(*)::int as n from public.job_unrated()')).toEqual({ n: 0 });
      await expect(runAs(db, OWNER, 'select public.job_reject_by_rule()')).rejects.toThrow('permission denied');
    });
  });
  test('hands out a new board at once, and then once for each run of the day', async () => {
    const { boards } = await claim();
    expect(boards.map(({ name, isNew }) => [name, isNew]).sort()).toEqual([['Driftwood', true], ['Tidepool', true]]);
    await finish(boards);
    expect((await claim()).boards).toEqual([]);
    // Read before the last run there was, and then after it.
    await db.exec(`update public.job_times set counted_from = now() - interval '3 days' where via = 'studios'; update public.job_boards set read_at = public.job_last_run('studios', now()) - interval '1 minute'`);
    expect((await claim()).boards).toHaveLength(2);
    await finish(boards);
    await db.exec(`update public.job_times set counted_from = now() - interval '3 days' where via = 'studios'; update public.job_boards set read_at = public.job_last_run('studios', now())`);
    expect((await claim()).boards).toEqual([]);
  });
  test('takes one that a run did not finish again soon, 3 times at most', async () => {
    const { boards } = await claim();
    const [left, ...others] = boards;
    await finish(others);
    expect((await claim()).boards).toEqual([]);
    const later = () => db.exec(`update public.job_boards set read_at = read_at - interval '11 minutes'`);
    for (let time = 0; time < 3; time++) {
      await later();
      expect((await claim()).boards.map(({ id }) => id)).toEqual([left!.id]);
    }
    await later();
    expect((await claim()).boards).toEqual([]);
    // The next run starts over.
    await db.exec(`update public.job_times set counted_from = now() - interval '3 days' where via = 'studios'; update public.job_boards set read_at = now() - interval '2 days'`);
    expect((await claim()).boards).toHaveLength(2);
    expect(await one('select max(tries) as tries from public.job_boards')).toEqual({ tries: 1 });
    await expect(runAsService(db, `select public.discover_done('wrong', '{}')`)).rejects.toThrow("isn't the key");
    await expect(runAs(db, OWNER, `select public.discover_done($1, '{}')`, [key])).rejects.toThrow('permission denied');
  });
  test('takes as many boards as one run can read, the ones that waited longest first', async () => {
    await db.exec(`truncate public.job_boards cascade;
      insert into public.job_boards (system, slug, name, is_new, read_at) select 'lever', 'old-' || n, 'Old ' || n, false, now() - interval '2 days' - n * interval '1 minute' from generate_series(1, 70) n;
      insert into public.job_boards (system, slug, name) select 'lever', 'new-' || n, 'New ' || n from generate_series(1, 7) n;`);
    const first = (await claim()).boards;
    expect([first.filter(({ isNew }) => isNew).length, first.filter(({ isNew }) => !isNew).length]).toEqual([5, 60]);
    expect(first.some(({ slug }) => slug === 'old-10')).toBe(false);
    expect((await claim()).boards).toHaveLength(12);
  });
  test('only gives work to who has the key', async () => {
    await expect(runAsService(db, `select public.discover_claim('wrong')`)).rejects.toThrow("isn't the key");
    await expect(runAsService(db, 'select public.discover_claim(null)')).rejects.toThrow("isn't the key");
    for (const user of [null, OWNER]) await expect(runAs(db, user, 'select public.discover_claim($1)', [key])).rejects.toThrow('permission denied');
  });
  test('saves a job once, with what it needs to be judged, and no email before it has stars', async () => {
    const [board] = (await claim()).boards;
    expect(await save(board!.id, [found(), found({ url: 'https://jobs.test/2' }), found({ url: 'https://jobs.test/3', title: 'Programmer', reach: 'ask', why: '' })])).toBe(2);
    expect(await save(board!.id, [found()])).toBe(0);
    const { rows } = await db.query('select lane, source, company, title, reach, reach_why, blockers, status, status_note, alert_at is not null as alerts from public.jobs order by url');
    expect(rows).toEqual([
      { lane: 'board', source: 'greenhouse', company: 'Tidepool', title: 'Tester', reach: 'open', reach_why: "It's in Coral City", blockers: [{ text: 'Asks for 3 years of experience', level: 'medium' }], status: 'new', status_note: '', alerts: false },
      { lane: 'board', source: 'greenhouse', company: 'Tidepool', title: 'Programmer', reach: 'ask', reach_why: '', blockers: [{ text: 'Asks for 3 years of experience', level: 'medium' }], status: 'new', status_note: '', alerts: false },
    ]);
    expect(await one('select is_new, etag, seen from public.job_boards where id = $1', [board!.id])).toEqual({ is_new: false, etag: '"1"', seen: ['1'] });
  });
  test.each([
    ['Senior Gameplay Programmer', 'Developer'],
    ['Narrative Tools Engineer', 'Developer'],
    ['Technical Lead', 'Developer'],
    ['Narrative Designer', 'Writer'],
    ['Localization Specialist', 'Writer'],
    ['UX Copywriter', 'Writer'],
    ['Technical Game Designer', 'Designer'],
    ['Level Design Expert / Lead', 'Designer'],
    ['QA Engineer', 'General'],
    ['Business Developer', 'General'],
    ['Community Manager', 'General'],
  ])('lists "%s" under %s', async (title, category) => {
    const [board] = (await claim()).boards;
    await save(board!.id, [found({ title })]);
    expect(await one('select category from public.job_facts')).toEqual({ category });
  });
  test('leaves a job without a category when the one it would get is gone', async () => {
    const [board] = (await claim()).boards;
    await db.exec(`update public.cv_categories set name = 'Coder' where site_role = 'developer'; delete from public.cv_categories where site_role = 'writer'`);
    await save(board!.id, [found({ title: 'Programmer' }), found({ title: 'Writer', url: 'https://jobs.test/2' })]);
    expect((await db.query('select title, category from public.job_facts order by title')).rows).toEqual([{ title: 'Programmer', category: 'Coder' }, { title: 'Writer', category: null }]);
  });
  test('knows a job is remote once any source says so', async () => {
    const [board] = (await claim()).boards;
    const remote = async () => (await one<{ is_remote: boolean | null }>('select is_remote from public.job_facts')).is_remote;
    const next = (n: number, over = {}) => save(board!.id, [found({ url: `https://jobs.test/${n}`, ...over })]);
    await next(1);
    expect(await remote()).toBeNull();
    await next(2, { isRemote: false });
    expect(await remote()).toBe(false);
    await next(3, { isRemote: true });
    await next(4, { isRemote: false });
    await next(5);
    expect(await remote()).toBe(true);
  });
  test('keeps the first day a job was posted and its last edit, whoever says so', async () => {
    const [board] = (await claim()).boards;
    expect(board!.datedAt).toBeNull();
    const dates = () => one(`select to_char(posted_at at time zone 'UTC', 'MM-DD') as posted, to_char(edited_at at time zone 'UTC', 'MM-DD') as edited from public.job_facts`);
    await save(board!.id, [found({ posted: undefined })]);
    expect(await dates()).toEqual({ posted: null, edited: null });
    await save(board!.id, [found({ url: 'https://jobs.test/2', posted: '2026-12-20', edited: '2026-12-22' })]);
    expect(await dates()).toEqual({ posted: '12-20', edited: '12-22' });
    await save(board!.id, [found({ posted: '2026-12-24', edited: '2026-12-21' })]);
    expect(await dates()).toEqual({ posted: '12-20', edited: '12-22' });

    const miss = { title: 'Artist', url: 'https://jobs.test/9', place: 'Oslo', reason: 'title', why: '' };
    const read = (misses: object[], listed: object[]) => runAsService(db, `select public.discover_save($1, $2, null, '{}', false, '[]', $3, $4, '2026-12-25T00:00:00Z')`, [key, board!.id, JSON.stringify(misses), JSON.stringify(listed)]);
    await read([miss], [{ url: 'https://jobs.test/1', posted: '2026-12-19', edited: '2026-12-25' }, { url: miss.url, posted: '2026-12-18', edited: '2026-12-23' }, { url: 'https://jobs.test/unknown', posted: '2026-12-18' }]);
    expect(await dates()).toEqual({ posted: '12-19', edited: '12-25' });
    const { id } = await one<{ id: number }>(`select id from public.job_misses where url = $1 and posted_at = '2026-12-18' and edited_at = '2026-12-23'`, [miss.url]);
    await runAs(db, OWNER, 'select public.job_keep_miss($1)', [id]);
    expect(await one(`select count(*)::int as n from public.jobs where url = $1 and posted_at = '2026-12-18' and edited_at = '2026-12-23'`, [miss.url])).toEqual({ n: 1 });

    // Open panels only hear of dates that changed.
    await db.exec(`delete from realtime.messages; update public.job_boards set read_at = null`);
    expect((await claim()).boards.find(({ id }) => id === board!.id)!.datedAt).toMatch(/^2026-12-25/);
    await read([], [{ url: 'https://jobs.test/1', posted: '2026-12-19', edited: '2026-12-25' }]);
    expect((await db.query(`select 1 from realtime.messages where event = 'jobs'`)).rows).toEqual([]);
  });
  test('a board that fails waits for the next run, says why, and recovers', async () => {
    const { boards } = await claim();
    const [board] = boards;
    for (let time = 0; time < 2; time++) await runAsService(db, 'select public.discover_fail($1, $2, $3)', [key, board!.id, 'It answered 500']);
    await finish(boards);
    await db.exec(`update public.job_boards set read_at = read_at - interval '11 minutes'`);
    expect((await claim()).boards).toEqual([]);
    expect(await one('select failures, last_error from public.job_boards where id = $1', [board!.id])).toEqual({ failures: 2, last_error: 'It answered 500' });
    await save(board!.id, []);
    expect(await one('select failures, last_error from public.job_boards where id = $1', [board!.id])).toEqual({ failures: 0, last_error: null });
  });
  test('an Admin changes the filter, and never over a change they have not seen', async () => {
    const { version } = await one<{ version: number }>('select version from public.job_search');
    const save = (rules: unknown, over = version) => runAs<{ version: number }>(db, OWNER, 'update public.job_search set rules = $1 where version = $2 returning version', [JSON.stringify(rules), over]);
    expect(await save({ ...RULES, years: 7 })).toEqual([{ version: version + 1 }]);
    expect(await save({ ...RULES, years: 9 })).toEqual([]);
    const { fields, ...noFields } = RULES;
    for (const broken of [noFields, { ...RULES, home: null }, { ...RULES, core: [''] }, { ...RULES, core: ['*'] }, { ...RULES, senior: [3] }, { ...RULES, years: '5' }, { ...RULES, years: -1 }, { ...RULES, fields: { games: fields.games } }, { ...RULES, fields: { games: fields.games, ai: fields.ai } }, { ...RULES, fields: { ...fields, ai: { titles: [], not: [] } } }]) {
      await expect(save(broken, version + 1)).rejects.toThrow('check constraint');
    }
    expect((await claim()).rules.years).toBe(7);
  });
  test('open panels hear of changes to the settings, and not of the reading', async () => {
    const heard = async () => (await db.query(`select event from realtime.messages where event = 'search'`)).rows.length;
    await db.exec('delete from realtime.messages');
    const [board] = (await claim()).boards;
    await save(board!.id, []);
    await runAsService(db, 'select public.discover_fail($1, $2, $3)', [key, board!.id, 'It answered 500']);
    expect(await heard()).toBe(0);
    await runAs(db, OWNER, `insert into public.job_boards (system, slug, name, field) values ('ashby', 'coral', 'Coral', 'ai')`);
    await runAs(db, OWNER, `update public.job_boards set is_on = false where slug = 'coral'`);
    await runAs(db, OWNER, 'update public.job_search set is_on = false');
    expect(await heard()).toBe(3);
  });
  test('only the Owner and Admins see the search and the studios', async () => {
    expect(await runAs(db, OWNER, 'select name from public.job_boards order by name')).toEqual([{ name: 'Driftwood' }, { name: 'Tidepool' }]);
    expect(await runAs(db, OWNER, 'select is_on from public.job_search')).toEqual([{ is_on: true }]);
    for (const table of ['job_search', 'job_boards']) {
      expect(await runAs(db, EDITOR, `select * from public.${table}`)).toEqual([]);
      await expect(runAs(db, null, `select * from public.${table}`)).rejects.toThrow('permission denied');
    }
    await expect(runAs(db, OWNER, `update public.job_search set function_url = 'https://elsewhere.test'`)).rejects.toThrow('permission denied');
  });
});

test('says which of the jobs from before are remote, and leaves the unclear ones alone', async () => {
  const JOBS: [title: string, place: string, reach: string | null, why: string, text: string, isRemote: boolean | null][] = [
    ['Says so in its place', 'Remote - Norway', 'open', "It's in Remote - Norway", '', true],
    ['Remote and listed elsewhere', 'Oslo', 'ask', 'Remote, but listed in Oslo', 'A post.', true],
    ['On-site and silent', 'Oslo', 'ask', "On-site in Oslo, and it doesn't say anything about a visa or moving", 'Ask about remote days.', false],
    ['Hires from my country', 'Oslo', 'open', 'We hire candidates from Atlantis.', 'We hire candidates from Atlantis.', true],
    ['Helps with moving', 'Oslo', 'helps', 'We offer relocation support.', 'We offer relocation support.', false],
    ['At home in an office', 'Coral City', 'open', "It's in Coral City", 'We make games.', false],
    ['At home and hybrid', 'Coral City', 'open', "It's in Coral City", 'A hybrid role, with remote days.', false],
    ['At home and remote', 'Coral City', 'open', "It's in Coral City", 'This is a fully remote role.', true],
    ['At home and unclear', 'Coral City', 'open', "It's in Coral City", 'Talk to our remote teams.', null],
    ['Without a post', 'Coral City', null, '', '', null],
  ];
  const old = await freshDb({
    of: '20261230700000_job_remote.sql',
    run: async (before) => {
      for (const [title, place, reach, why, text] of JOBS) await before.query(`insert into public.jobs (lane, source, company, title, location, reach, reach_why, description) values ('board', 'lever', 'Tidepool', $1, $2, $3, $4, $5)`, [title, place, reach, why, text]);
    },
  });
  try {
    const { rows } = await old.query<{ title: string; is_remote: boolean | null }>('select title, is_remote from public.jobs');
    expect(Object.fromEntries(rows.map(({ title, is_remote }) => [title, is_remote]))).toEqual(Object.fromEntries(JOBS.map(([title, , , , , isRemote]) => [title, isRemote])));
  } finally {
    await old.close();
  }
}, 60_000);

test('gives the jobs that were there a category, and leaves the ones that had one', async () => {
  const old = await freshDb({
    of: '20261230800000_job_categories.sql',
    run: async (before) => {
      await before.query(`insert into public.jobs (lane, source, company, title, category_id) values
        ('board', 'lever', 'Tidepool', 'Gameplay Programmer', null),
        ('board', 'lever', 'Tidepool', 'Tools Programmer', (select id from public.cv_categories where name = 'Writer'))`);
    },
  });
  try {
    expect((await old.query('select title, category from public.job_facts order by title')).rows).toEqual([{ title: 'Gameplay Programmer', category: 'Developer' }, { title: 'Tools Programmer', category: 'Writer' }]);
  } finally {
    await old.close();
  }
}, 60_000);

test('gives the obstacles that were only a text a level', async () => {
  const LEVELS = {
    'Asks for 9 years of experience': 'high', 'asks for 3 years, has 2': 'medium', 'Asks for German': 'high', 'German is a plus': 'low', 'No visa sponsorship': 'high', 'On-site in Oslo': 'high',
    'The title is for someone more senior': 'medium', 'Wants Unreal': 'medium', "Only LinkedIn's title and place were checked, not the post": 'low',
  };
  const after = Object.entries(LEVELS).map(([text, level]) => ({ text, level }));
  const old = await freshDb({
    of: '20261230900000_job_obstacles.sql',
    run: async (before) => {
      await before.query(`insert into public.jobs (lane, source, company, title, blockers) values ('board', 'lever', 'Tidepool', 'Tester', $1), ('board', 'lever', 'Tidepool', 'Writer', '{}')`, [Object.keys(LEVELS)]);
      const author = '00000000-0000-4000-8000-0000000000a1';
      await before.query('insert into auth.users (id) values ($1)', [author]);
      await before.query(`insert into public.job_proposals (what, job_id, author, seen, data) select 'fit', id, '${author}', 'new', jsonb_build_object('fit', 3, 'blockers', $1::jsonb) from public.jobs where title = 'Tester'`, [JSON.stringify(Object.keys(LEVELS))]);
    },
  });
  try {
    expect((await old.query('select title, blockers from public.job_facts order by title')).rows).toEqual([{ title: 'Tester', blockers: after }, { title: 'Writer', blockers: [] }]);
    expect((await old.query(`select data -> 'blockers' as blockers from public.job_proposals`)).rows).toEqual([{ blockers: after }]);
    await expect(old.query(`update public.jobs set blockers = '[{"text": "x", "level": "huge"}]'`)).rejects.toThrow(/jobs_blockers_check/);
    await expect(old.query(`update public.jobs set blockers = '["x"]'`)).rejects.toThrow(/jobs_blockers_check/);
  } finally {
    await old.close();
  }
}, 60_000);
