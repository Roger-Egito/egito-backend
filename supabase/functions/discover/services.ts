/**
 * Services that collect job posts from many sites and hand them over for a price, which here is only
 * what they give for free. TheirStack gets every search. The ones on Apify share its credit: two only get
 * the games companies, and one gets the posts of subreddits where people hire (reddit.ts). No Deno APIs,
 * like run.ts. Their formats come from their docs, read on 2026-12-26 and 2026-12-27:
 * https://theirstack.com/en/docs/api-reference/jobs/search_jobs_v1
 * https://apify.com/fantastic-jobs/advanced-linkedin-job-search-api
 * https://apify.com/bebity/linkedin-jobs-scraper
 * https://apify.com/automation-lab/reddit-scraper
 * https://docs.apify.com/api/v2
 */
import { date } from './boards.ts';
import type { Rules } from './filter.ts';
import { jobsOf, SUBREDDITS } from './reddit.ts';
import type { World } from './run.ts';
import { type CompanyJob, type Sorted, sortJobs } from './sort.ts';

/** A search that was started and has to be collected. */
interface Pending {
  name: string;
  run: string;
  at: string;
}
export interface DueService {
  via: string;
  key: string;
  /** The jobs it may give in a month, and what it gave this month and today. */
  limit: number;
  usedMonth: number;
  usedToday: number;
  /** The day it is in Brazil, like 2026-12-26. The database counts by the same one. */
  today: string;
  /** When each search was last read. */
  searched: Record<string, string>;
  pending: Pending[];
  rules: Rules;
  fields: Record<string, string>;
}
export interface ServiceRead extends Sorted {
  used: number;
  searched: Record<string, string>;
  pending: Pending[];
  problem: string | null;
  /** Why it looked for nothing, for whoever asked for the search. */
  note: string | null;
  /** What a site's feed has now, only for sites (sites.ts). */
  seen?: string[];
  /** The posts of jobs that are in the panel already (`again` in sites.ts). One without a text is gone. */
  posts?: (Pick<CompanyJob, 'url'> & Partial<CompanyJob>)[];
  /** Jobs that were found, but whose page was refused. It's asked for again the next time. */
  unread?: string[];
  /** When jobs from before were posted, for the ones that were saved without it. */
  dates?: Pick<CompanyJob, 'url' | 'posted'>[];
}

interface Search {
  /** Every job of games companies, only the titles to look for at any company, or what people posted. */
  what: 'games' | 'titles' | 'posts';
  where: 'remote' | 'home';
  since: Date;
  now: Date;
  most: number;
  rules: Rules;
  home: { code: string; name: string };
}
interface Service {
  name: string;
  finds: Search['what'][];
  /** Whether a search takes too long to wait for, so it's collected in a later run. */
  isSlow?: boolean;
  /** The fewest and the most jobs to ask for at once. */
  least: number;
  most: number;
  ask(search: Search, key: string): { url: string; init: RequestInit };
  // deno-lint-ignore no-explicit-any
  read(body: any): CompanyJob[];
}

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const TIMEOUT = 50_000;
const APIFY = 'https://api.apify.com/v2';
/**
 * LinkedIn's industries for games companies. A company's is in the language of its own country, so they're
 * in all of them, from https://huggingface.co/datasets/fantastic-jobs/linkedin-industry-list.
 */
const GAMES = [
  ...['Computer Games', 'Mobile Gaming Apps'],
  ...['Jogos para computador', 'Aplicativos de jogos para celular'],
  ...['Videojuegos', 'Aplicaciones de juegos para dispositivos móviles'],
  ...['Jeux vidéo', 'Applications mobiles de jeux'],
  ...['Computerspiele', 'Gaming-Apps für Mobilgeräte'],
  ...['Videogiochi', 'App di gioco per piattaforme mobili'],
  ...['Computerspellen', 'Mobiele gaming-apps'],
  ...['Datorspel', 'Spelappar för mobila enheter'],
  ...['Computerspil', 'Spilapps til mobiltelefoner'],
  ...['Dataspill', 'Mobilspillapper'],
  ...['Gry komputerowe', 'Aplikacje mobilne dla graczy'],
  ...['Počítačové hry', 'Mobilní herní aplikace'],
  ...['Jocuri de computer', 'Aplicații de jocuri pentru mobil'],
  ...['Bilgisayar Oyunları', 'Mobil Oyun Uygulamaları'],
  ...['Компьютерные игры', 'Игровые приложения для мобильных устройств'],
  ...['Комп’ютерні ігри', 'Мобільні ігрові програми'],
  ...['コンピューターゲーム', 'モバイルゲームアプリ'],
  ...['컴퓨터 게임', '모바일게임 앱'],
  ...['电脑游戏', '手机游戏应用', '電腦遊戲'],
  ...['ألعاب الكمبيوتر', 'تطبيقات ألعاب الجوال'],
  ...['เกมคอมพิวเตอร์', 'แอพเกมมือถือ'],
  ...['Game Komputer', 'Aplikasi Game Seluler'],
  ...['Permainan Komputer'],
  ...['Mga Computer Game', 'Mga Mobile Gaming App'],
];
/** The same, as LinkedIn numbers them. */
const GAMES_CODES = [109, 3131];

const post = (url: string, key: string, body: object) => ({ url, init: { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) } });
/** The words of the filter in the way each one takes them. One that ends in * can go on. */
const pattern = (word: string) => `\\b${word.replace(/\*$/, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&')}${word.endsWith('*') ? '' : '\\b'}`;
const prefix = (word: string) => word.replace(/\*$/, ':*');
const wordsOf = ({ what, rules }: Search) => (what === 'games' ? { titles: rules.fields.games!.titles, not: rules.fields.games!.not } : { titles: rules.fields.other!.titles, not: rules.fields.other!.not });
/** The kind of company, from the industries LinkedIn gives it. */
const kindOf = (...industries: (string | null | undefined)[]) => (industries.some((names) => GAMES.some((name) => names?.includes(name))) ? 'games' : undefined);
/** The one address of a LinkedIn job, which has many. */
const linkedInJob = (url: string) => {
  const id = /\/jobs\/view\/(?:[^/?#]*-)?(\d+)/.exec(url)?.[1];
  return id ? `https://www.linkedin.com/jobs/view/${id}` : url;
};
const person = (name?: string | null, url?: string | null, role?: string | null) => (name && url ? [{ name, url: url.replace(/^https?:\/\/[a-z]+\.linkedin\.com/, 'https://www.linkedin.com').split('?')[0]!, role: role ?? '' }] : []);
/** Some words only when there are any, since an empty list can mean something else. */
const some = (name: string, words: string[]) => (words.length ? { [name]: words } : {});

export const SERVICES: Record<string, Service> = {
  theirstack: {
    name: 'TheirStack',
    finds: ['games', 'titles'],
    least: 1,
    most: 25,
    ask(search, key) {
      const { titles, not } = wordsOf(search);
      return post('https://api.theirstack.com/v1/jobs/search', key, {
        discovered_at_gte: search.since.toISOString().slice(0, 19),
        limit: search.most,
        ...(search.what === 'games' ? { industry_id_or: GAMES_CODES } : {}),
        ...(search.where === 'home' ? { job_country_code_or: [search.home.code] } : { workplace_types_or: ['remote'] }),
        ...some('job_title_pattern_or', titles.map(pattern)),
        ...some('job_title_pattern_not', not.map(pattern)),
      });
    },
    read: ({ data }) =>
      // deno-lint-ignore no-explicit-any
      data.map((job: any): CompanyJob => ({
        id: String(job.id),
        title: job.job_title,
        company: job.company_object?.name ?? job.company,
        url: job.final_url ?? job.url,
        seenAt: job.source_url ?? job.url,
        // deno-lint-ignore no-explicit-any
        place: (job.locations ?? []).map((place: any) => place.display_name).filter(Boolean).join('; ') || (job.location ?? ''),
        remote: job.remote ?? false,
        posted: date(job.date_posted),
        pay: job.salary_string ?? undefined,
        text: job.description ?? '',
        kind: GAMES_CODES.includes(job.company_object?.industry_id) ? 'games' : undefined,
        // deno-lint-ignore no-explicit-any
        people: (job.hiring_team ?? []).flatMap((one: any) => person(one.full_name, one.linkedin_url, one.role)),
      })),
  },
  fantastic: {
    name: 'Fantastic Jobs',
    finds: ['games'],
    least: 10,
    most: 100,
    ask(search, key) {
      const { titles, not } = wordsOf(search);
      // The cap is what these jobs cost, and the start. It can't charge more, whatever it finds.
      const cap = (0.01 + search.most * 0.005).toFixed(3);
      return post(`${APIFY}/acts/fantastic-jobs~advanced-linkedin-job-search-api/run-sync-get-dataset-items?maxTotalChargeUsd=${cap}`, key, {
        // It only knows a day or a week, and the reads aren't exactly a day apart. A few jobs only have a day,
        // so it's from the start of that one, and the ones that were found before aren't added again.
        ...(search.now.getTime() - search.since.getTime() > DAY ? { timeRange: '7d', datePostedAfter: search.since.toISOString().slice(0, 10) } : { timeRange: '24h' }),
        limit: search.most,
        descriptionType: 'text',
        ...(search.what === 'games' ? { industryFilter: GAMES } : {}),
        ...(search.where === 'home' ? { locationSearch: [search.home.name] } : { aiWorkArrangementFilter: ['Remote OK', 'Remote Solely'] }),
        ...some('titleSearch', titles.map(prefix)),
        ...some('titleExclusionSearch', not.map(prefix)),
      });
    },
    read: (jobs) =>
      // deno-lint-ignore no-explicit-any
      jobs.map((job: any): CompanyJob => {
        const [low, high] = [job.ai_salary_min_value ?? job.ai_salary_value, job.ai_salary_max_value];
        return {
          id: String(job.id),
          title: job.title,
          company: job.organization,
          url: linkedInJob(job.url),
          place: (job.locations_normalized ?? []).join('; '),
          remote: job.location_type === 'TELECOMMUTE' || /^Remote/.test(job.ai_work_arrangement ?? ''),
          posted: date(job.date_posted),
          pay: low ? `${low}${high ? ` to ${high}` : ''} ${job.ai_salary_currency ?? ''} ${job.ai_salary_unit_text ? `per ${job.ai_salary_unit_text.toLowerCase()}` : ''}`.replace(/\s+/g, ' ').trim() : undefined,
          text: job.description_text ?? '',
          kind: kindOf(job.org_linkedin_industry),
          people: person(job.recruiter_name, job.recruiter_url, job.recruiter_title),
        };
      }),
  },
  bebity: {
    name: 'LinkedIn Jobs Scraper',
    finds: ['games'],
    isSlow: true,
    least: 1,
    most: 200,
    ask(search, key) {
      const cap = (0.005 + search.most * 0.0015).toFixed(4);
      return post(`${APIFY}/acts/bebity~linkedin-jobs-scraper/runs?maxTotalChargeUsd=${cap}&timeout=900`, key, {
        industry: GAMES_CODES.map(String),
        // It only knows a day or a week, and a day later is never exactly a day later.
        publishedAt: search.now.getTime() - search.since.getTime() < DAY + HOUR ? 'r86400' : 'r604800',
        rows: search.most,
        ...(search.where === 'home' ? { locations: [search.home.name] } : { workTypes: ['2'] }),
      });
    },
    read: (jobs) =>
      // deno-lint-ignore no-explicit-any
      jobs.map((job: any): CompanyJob => {
        const seenAt = linkedInJob(job.jobUrl);
        return {
          id: String(job.id),
          title: job.title,
          company: job.companyName,
          url: /^https?:/.test(job.applyUrl ?? '') && !/linkedin\.com\//.test(job.applyUrl) ? job.applyUrl : seenAt,
          seenAt,
          place: job.location ?? '',
          remote: job.workType === 'Remote',
          posted: date(job.publishedAt),
          pay: job.salary ?? undefined,
          text: job.description ?? '',
          // The search is by industry, but LinkedIn changes what its search takes.
          kind: kindOf(job.companyIndustries, job.sector),
          people: person(job.posterFullName, job.posterProfileUrl, job.posterHeadline),
        };
      }),
  },
  reddit: {
    name: 'Reddit',
    finds: ['posts'],
    isSlow: true,
    least: SUBREDDITS.length,
    most: 100,
    ask(search, key) {
      // Its price list and its page don't agree on what a post costs. This is the higher one, rounded up.
      const cap = (0.003 + search.most * 0.0012).toFixed(4);
      return post(`${APIFY}/acts/automation-lab~reddit-scraper/runs?maxTotalChargeUsd=${cap}&timeout=600`, key, {
        urls: SUBREDDITS.map((name) => `https://www.reddit.com/r/${name}/`),
        sort: 'new',
        postedAfter: search.since.toISOString(),
        maxPostsPerSource: Math.floor(search.most / SUBREDDITS.length),
        includeComments: false,
      });
    },
    read: jobsOf,
  },
};

/** The country among the ways to say where I live. */
export function countryOf(home: string[]): Search['home'] | null {
  const words = new Set(home.map((word) => word.toLowerCase()));
  const names = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  for (const code of letters.flatMap((first) => letters.map((second) => first + second))) {
    const name = names.of(code);
    if (name && words.has(name.toLowerCase())) return { code, name };
  }
  return null;
}

/**
 * What's left of today, so the month's jobs last the month. A day can use what earlier ones left, up
 * to twice its share, since a service's own month can start on another day than ours.
 */
export function leftToday({ limit, usedMonth, usedToday, today }: Pick<DueService, 'limit' | 'usedMonth' | 'usedToday' | 'today'>): number {
  const [year, month, day] = today.split('-').map(Number) as [number, number, number];
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const share = Math.min(Math.ceil((limit - usedMonth + usedToday) / (days - day + 1)), 2 * Math.ceil(limit / days));
  return Math.max(0, Math.min(limit - usedMonth, share - usedToday));
}

/** What's wrong with a search for games companies that gave others, since a site can stop taking the filter. */
function strayed(jobs: CompanyJob[]): string | null {
  const games = jobs.filter(({ kind }) => kind === 'games').length;
  return jobs.length >= 10 && games < jobs.length / 2 ? `Only ${games} of the ${jobs.length} jobs in a search for games companies were at one` : null;
}

function problemOf(service: Service, status: number, text: string): string {
  if (status === 401) return `${service.name} doesn't take the key`;
  if (status === 402) return `${service.name} has no free jobs left until its next month`;
  let said = '';
  try {
    const { error } = JSON.parse(text);
    said = error?.message ?? error?.description ?? error?.title ?? '';
  } catch {
    // Not an answer of its own.
  }
  return `${service.name} answered ${status}${said ? `: ${said}` : ''}`;
}

/** Gets what the started searches found. One that's still going is left for the next run. */
async function collect(service: Service, { pending, key }: DueService, world: Pick<World, 'fetch' | 'now'>) {
  const got = { jobs: [] as CompanyJob[], used: 0, searched: {} as Record<string, string>, pending: [] as Pending[], problem: null as string | null };
  const ask = async (path: string) => {
    const answer = await world.fetch(`${APIFY}/${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT) });
    const text = await answer.text();
    if (!answer.ok) throw new Error(problemOf(service, answer.status, text));
    return JSON.parse(text);
  };
  for (const search of pending) {
    const isOld = world.now() - Date.parse(search.at) > HOUR;
    try {
      const { data: run } = await ask(`actor-runs/${search.run}`);
      if (['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING'].includes(run.status)) {
        if (isOld) got.problem = `${service.name} didn't finish a search in an hour`;
        else got.pending.push(search);
        continue;
      }
      // One that failed halfway still charged for what it had found.
      const found = await ask(`datasets/${run.defaultDatasetId}/items?format=json&clean=true`);
      got.used += found.length;
      const jobs = service.read(found);
      got.jobs.push(...jobs);
      if (run.status === 'SUCCEEDED') got.searched[search.name] = search.at;
      got.problem = strayed(jobs) ?? got.problem;
      if (run.status !== 'SUCCEEDED') got.problem = `${service.name}'s search ended with ${run.status}`;
    } catch (problem) {
      got.problem = (problem as Error).message;
      if (!isOld) got.pending.push(search);
    }
  }
  return got;
}

/** Searches while today has jobs left, starting with another search each day. Starts none after `until`. */
export async function readService(due: DueService, world: Pick<World, 'fetch' | 'now'>, until: number): Promise<ServiceRead> {
  const service = SERVICES[due.via]!;
  const home = countryOf(due.rules.home);
  const now = new Date(world.now());
  const searched: Record<string, string> = {};
  const found = new Map<string, CompanyJob>();
  const keep = (jobs: CompanyJob[]) => jobs.forEach((job) => job.title && job.company && job.url && found.set(job.id, job));
  let used = 0;
  const pending: Pending[] = [];
  let note: string | null = null;
  const end = (problem: string | null): ServiceRead => ({ ...sortJobs([...found.values()], due), used, searched, pending, problem, note });
  if (due.pending.length) {
    const got = await collect(service, due, world);
    keep(got.jobs);
    used = got.used;
    Object.assign(searched, got.searched);
    pending.push(...got.pending);
    return end(got.problem);
  }
  if (!home) return end("None of the words for where I live is a country's name in English");

  // Posts don't say where, so there's one search for all of them.
  const all = service.finds.flatMap((what) => (what === 'posts' ? (['remote'] as const) : (['remote', 'home'] as const)).map((where) => ({ what, where })));
  const first = Math.floor(Date.parse(due.today) / DAY) % all.length;
  const turns = [...all.slice(first), ...all.slice(0, first)];
  // What the ones that were only started may still give.
  let started = 0;
  let stray: string | null = null;
  for (const [turn, { what, where }] of turns.entries()) {
    const left = leftToday({ ...due, usedMonth: due.usedMonth + used, usedToday: due.usedToday + used }) - started;
    if (left < service.least && turn === 0) note = due.limit - due.usedMonth < service.least ? "This month's jobs are used up" : "Today's share is used up, and starts again at midnight";
    if (left < service.least || world.now() > until) break;
    const most = Math.min(service.most, Math.max(service.least, Math.floor(left / (turns.length - turn))));
    const name = what === 'posts' ? what : `${what} ${where}`;
    // Never further back than a week, or a long pause would spend it all on old jobs.
    const since = new Date(Math.max(Date.parse(due.searched[name] ?? '') || now.getTime() - DAY, now.getTime() - 7 * DAY));
    try {
      const { url, init } = service.ask({ what, where, since, now, most, rules: due.rules, home }, due.key);
      const answer = await world.fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
      const text = await answer.text();
      if (!answer.ok) return end(problemOf(service, answer.status, text));
      if (service.isSlow) {
        pending.push({ name, run: JSON.parse(text).data.id, at: now.toISOString() });
        started += most;
        continue;
      }
      const jobs = service.read(JSON.parse(text));
      used += jobs.length;
      searched[name] = now.toISOString();
      keep(jobs);
      if (what === 'games') stray ??= strayed(jobs);
    } catch (problem) {
      return end(`${service.name} didn't answer as expected: ${(problem as Error).message}`);
    }
  }
  return end(stray);
}
