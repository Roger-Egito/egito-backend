/**
 * Games Jobs Index (https://gamesjobsindex.com), one file with every open job at the studios it follows,
 * rebuilt each morning. Its owner agreed to one read a day at a random time, which the database picks
 * (`*_job_index.sql`), so nothing here asks for the file twice. No Deno APIs, like run.ts.
 */
import { date } from './boards.ts';
import type { World } from './run.ts';
import type { ServiceRead } from './services.ts';
import { isReadable } from './posts.ts';
import { type DueSite, HEADERS } from './sites.ts';
import { type CompanyJob, type Sorted, sortJobs } from './sort.ts';

export const GAMES_INDEX = { via: 'gamesjobsindex', name: 'Games Jobs Index', file: 'https://gamesjobsindex.com/jobs.json' };
/** It's 12 MB, 3 on the way here. */
const TIMEOUT = 40_000;

/** A job as the file has it, with only what's used here. */
interface Indexed {
  id: string;
  source_url: string;
  company: string;
  title: string;
  location: string | null;
  /** Two letters. */
  country: string | null;
  remote: boolean;
  workplace: 'remote' | 'hybrid' | 'onsite' | null;
  posted_at: string | null;
  /** When the Index found it. */
  first_seen: string;
  /** The start of the post, up to 200 letters. */
  description_snippet: string | null;
  salary_text?: string | null;
  /** The one record that says who owns the file and isn't a job. */
  _canary?: true;
}

const names = new Intl.DisplayNames('en', { type: 'region' });
const countries = new Map<string, string>();
function countryOf(code: string): string {
  if (!countries.has(code)) countries.set(code, /^[A-Z]{2}$/.test(code) ? names.of(code)! : '');
  return countries.get(code)!;
}
function placeOf({ location, country }: Indexed): string {
  const place = location?.trim() ?? '';
  const name = country ? countryOf(country) : '';
  return name && !place.toLowerCase().includes(name.toLowerCase()) ? [place, name].filter(Boolean).join(', ') : place;
}
const isJob = (one: Indexed) => !!one?.id && !!one.company && !!one.title && /^https?:\/\//.test(one.source_url);

/** Looks at the jobs that the Index added since the last read, or at all of them the first time. */
export async function readIndex(due: Pick<DueSite, 'searched' | 'rules' | 'fields'>, world: Pick<World, 'fetch' | 'now'>): Promise<ServiceRead> {
  const none = (why: string): ServiceRead => ({ jobs: [], misses: [], used: 0, searched: {}, pending: [], problem: why, note: null });
  let records: Indexed[];
  try {
    const answer = await world.fetch(GAMES_INDEX.file, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT) });
    if (!answer.ok) return none(`${GAMES_INDEX.name} answered ${answer.status}`);
    records = ((await answer.json()) as { records: Indexed[] }).records.filter((one) => !one?._canary);
  } catch (error) {
    return none(`${GAMES_INDEX.name} couldn't be read: ${(error as Error).message}`);
  }
  const listed = records.flatMap((one) => {
    const seen = isJob(one) && date(one.first_seen);
    return seen ? [{ one, seen }] : [];
  });
  if (!listed.length) return none(`${GAMES_INDEX.name}'s file doesn't look like before, so none of its jobs could be read`);

  // From before I followed it, only what I can clearly take.
  const first = due.searched.first ?? new Date(world.now()).toISOString();
  const { until } = due.searched;
  const sharing = new Map<string, number>();
  for (const { one: { source_url: url } } of listed) sharing.set(url, (sharing.get(url) ?? 0) + 1);
  /** Some studios have all their jobs on one page. The end tells them apart and still opens that page. */
  const urlOf = ({ id, source_url: url }: Indexed) => (sharing.get(url)! > 1 ? `${url}${url.includes('#') ? '&' : '#'}${encodeURIComponent(id)}` : url);

  const sorted: Sorted = { jobs: [], misses: [] };
  // Until 2026-12-28 the ones with no date of their own were saved without any.
  const dates = until && !due.searched.dated ? listed.map(({ one, seen }) => ({ url: urlOf(one), posted: date(one.posted_at) ?? seen })) : [];
  let [used, last] = [0, until ?? ''];
  for (const { one, seen } of listed) {
    if (seen > last) last = seen;
    if (until && seen <= until) continue;
    used++;
    const job: CompanyJob = {
      id: one.id,
      url: urlOf(one),
      company: one.company,
      title: one.title,
      kind: 'games',
      place: placeOf(one),
      remote: one.remote || undefined,
      // One with no date was posted by the day the Index found it.
      posted: date(one.posted_at) ?? seen,
      pay: one.salary_text ?? undefined,
      text: one.description_snippet ?? '',
    };
    const isBefore = !until || (!!job.posted && job.posted < first);
    const { jobs, misses } = sortJobs([job], due, [{ text: job.text ? 'Only the start of the post was checked' : "The post wasn't checked", level: 'low' }]);
    sorted.misses.push(...misses);
    for (const found of jobs) {
      const isRemote = found.isRemote || (one.workplace ? false : undefined);
      // The filter thinks it saw the whole post.
      const why = found.reach !== 'ask' || isRemote ? found.why : `${isRemote === false ? 'On-site' : 'Listed'} in ${job.place || 'a place it doesn\'t say'}, and the whole post wasn't checked`;
      if (!isBefore || found.reach !== 'ask') sorted.jobs.push({ ...found, isRemote, why, isShort: isReadable(job.url), isOld: isBefore });
      else sorted.misses.push({ company: job.company, title: job.title, url: job.url, place: job.place, posted: job.posted, edited: job.edited, reason: 'place', why });
    }
  }
  const broken = records.length - listed.length;
  return { ...sorted, used, searched: { first, until: last, dated: last }, dates, pending: [], problem: broken ? `${broken} of the ${records.length} jobs in ${GAMES_INDEX.name}'s file couldn't be read` : null, note: null };
}
