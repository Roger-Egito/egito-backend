/**
 * Services that collect job posts from many sites and hand them over for a price, which here is only
 * what they give for free. Each one gets the same searches, so they can be compared. No Deno APIs,
 * like run.ts. Their formats come from their docs, read on 2026-12-26:
 * https://theirstack.com/en/docs/api-reference/jobs/search_jobs_v1
 * https://apify.com/fantastic-jobs/advanced-linkedin-job-search-api
 */
import type { Rules } from './filter.ts';
import type { World } from './run.ts';
import { type CompanyJob, type Sorted, sortJobs } from './sort.ts';

export interface DueService {
  via: string;
  key: string;
  /** The jobs it may give in a month, and what it gave this month and today. */
  limit: number;
  usedMonth: number;
  usedToday: number;
  /** When each search was last read. */
  searched: Record<string, string>;
  rules: Rules;
  fields: Record<string, string>;
}
export interface ServiceRead extends Sorted {
  used: number;
  searched: Record<string, string>;
  problem: string | null;
}

interface Search {
  /** Every job of games companies, or only the titles to look for at any company. */
  what: 'games' | 'titles';
  where: 'remote' | 'home';
  since: Date;
  most: number;
  rules: Rules;
  home: { code: string; name: string };
}
interface Service {
  name: string;
  /** The fewest and the most jobs to ask for at once. */
  least: number;
  most: number;
  ask(search: Search, key: string): { url: string; init: RequestInit };
  // deno-lint-ignore no-explicit-any
  read(body: any): CompanyJob[];
}

const DAY = 24 * 60 * 60 * 1000;
const TIMEOUT = 50_000;
const GAMES = 'Computer Games';
/** The same, as LinkedIn numbers it, and mobile games. */
const GAMES_CODES = [109, 3131];

const post = (url: string, key: string, body: object) => ({ url, init: { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) } });
/** The words of the filter in the way each one takes them. One that ends in * can go on. */
const pattern = (word: string) => `\\b${word.replace(/\*$/, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&')}${word.endsWith('*') ? '' : '\\b'}`;
const prefix = (word: string) => word.replace(/\*$/, ':*');
const wordsOf = ({ what, rules }: Search) => (what === 'games' ? { titles: rules.fields.games!.titles, not: rules.fields.games!.not } : { titles: rules.fields.other!.titles, not: rules.fields.other!.not });
/** Some words only when there are any, since an empty list can mean something else. */
const some = (name: string, words: string[]) => (words.length ? { [name]: words } : {});

export const SERVICES: Record<string, Service> = {
  theirstack: {
    name: 'TheirStack',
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
        posted: job.date_posted ?? undefined,
        pay: job.salary_string ?? undefined,
        text: job.description ?? '',
        kind: GAMES_CODES.includes(job.company_object?.industry_id) ? 'games' : undefined,
      })),
  },
  fantastic: {
    name: 'Fantastic Jobs',
    least: 10,
    most: 100,
    ask(search, key) {
      const { titles, not } = wordsOf(search);
      // The cap is what these jobs cost, and the start. It can't charge more, whatever it finds.
      const cap = (0.01 + search.most * 0.005).toFixed(3);
      return post(`https://api.apify.com/v2/acts/fantastic-jobs~advanced-linkedin-job-search-api/run-sync-get-dataset-items?maxTotalChargeUsd=${cap}`, key, {
        timeRange: '24h',
        limit: search.most,
        descriptionType: 'text',
        ...(search.what === 'games' ? { industryFilter: [GAMES] } : {}),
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
          url: job.url.split('?')[0],
          place: (job.locations_normalized ?? []).join('; '),
          remote: job.location_type === 'TELECOMMUTE' || /^Remote/.test(job.ai_work_arrangement ?? ''),
          posted: job.date_posted ?? undefined,
          pay: low ? `${low}${high ? ` to ${high}` : ''} ${job.ai_salary_currency ?? ''} ${job.ai_salary_unit_text ? `per ${job.ai_salary_unit_text.toLowerCase()}` : ''}`.replace(/\s+/g, ' ').trim() : undefined,
          text: job.description_text ?? '',
          kind: job.org_linkedin_industry === GAMES ? 'games' : undefined,
        };
      }),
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

/** What's left of today, so the month's jobs last the month. */
export function leftToday({ limit, usedMonth, usedToday }: Pick<DueService, 'limit' | 'usedMonth' | 'usedToday'>, now: Date): number {
  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate() - now.getUTCDate() + 1;
  return Math.max(0, Math.min(limit - usedMonth, Math.ceil((limit - usedMonth + usedToday) / days) - usedToday));
}

function problemOf(service: Service, status: number, text: string): string {
  if (status === 401 || status === 403) return `${service.name} doesn't take the key`;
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

/** Searches while today has jobs left, starting with another search each day. Starts none after `until`. */
export async function readService(due: DueService, world: Pick<World, 'fetch' | 'now'>, until: number): Promise<ServiceRead> {
  const service = SERVICES[due.via]!;
  const home = countryOf(due.rules.home);
  const now = new Date(world.now());
  const searched: Record<string, string> = {};
  const found = new Map<string, CompanyJob>();
  let used = 0;
  const end = (problem: string | null): ServiceRead => ({ ...sortJobs([...found.values()], due), used, searched, problem });
  if (!home) return end("None of the words for where I live is a country's name in English");

  const all = (['games', 'titles'] as const).flatMap((what) => (['remote', 'home'] as const).map((where) => ({ what, where })));
  const first = Math.floor(now.getTime() / DAY) % all.length;
  const turns = [...all.slice(first), ...all.slice(0, first)];
  for (const [turn, { what, where }] of turns.entries()) {
    const left = leftToday({ ...due, usedMonth: due.usedMonth + used, usedToday: due.usedToday + used }, now);
    if (left < service.least || world.now() > until) break;
    const most = Math.min(service.most, Math.max(service.least, Math.floor(left / (turns.length - turn))));
    const name = `${what} ${where}`;
    // Never further back than a week, or a long pause would spend it all on old jobs.
    const since = new Date(Math.max(Date.parse(due.searched[name] ?? '') || now.getTime() - DAY, now.getTime() - 7 * DAY));
    try {
      const { url, init } = service.ask({ what, where, since, most, rules: due.rules, home }, due.key);
      const answer = await world.fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
      const text = await answer.text();
      if (!answer.ok) return end(problemOf(service, answer.status, text));
      const jobs = service.read(JSON.parse(text));
      used += jobs.length;
      searched[name] = now.toISOString();
      for (const job of jobs) if (job.title && job.company && job.url) found.set(job.id, job);
    } catch (problem) {
      return end(`${service.name} didn't answer as expected: ${(problem as Error).message}`);
    }
  }
  return end(null);
}
