/**
 * Job sites with a public feed of their newest jobs, read every hour. A site says what it had last time,
 * so only a job that's new is looked at, and its page is only opened when its title is one to look for.
 * All of them are about games. No Deno APIs, like run.ts. What each one allows was read on 2026-12-27:
 * https://remotegamejobs.com/robots.txt closes its links to apply (/goto/) and nothing else.
 * https://www.workwithindies.com/terms forbids crawling its pages, so only the feed it links is read.
 * https://gamejobs.co/faq says to use its feeds, and its robots.txt leaves the jobs' pages open.
 */
import { date, inTag, plain, postedText, postingIn } from './boards.ts';
import { type Obstacle, titleMiss } from './filter.ts';
import type { World } from './run.ts';
import type { DueService, ServiceRead } from './services.ts';
import { type CompanyJob, type Sorted, sortJobs } from './sort.ts';

export interface DueSite extends Pick<DueService, 'via' | 'searched' | 'rules' | 'fields'> {
  /** The jobs its feed had last time that were looked at. */
  seen: string[];
}
interface Site {
  name: string;
  feed: string;
  /** Each job of the feed, or null for one that doesn't look like the others. */
  read(item: string): Omit<CompanyJob, 'id'> | null;
  /** What a job's own page adds, or null when the job is gone. Without this no page is ever opened. */
  open?(page: string): Partial<CompanyJob> | null;
  warned?: Obstacle[];
  /** Its places don't tell a remote job from one on site, unless `remote` says so. */
  isVague?: boolean;
}

const PACE = 1000;
const TIMEOUT = 20_000;
/** The most pages to open in a run. The rest wait for the next one. */
const PAGES = 25;
/** Jobs from before the first read are only looked at when they're newer than this. */
const OLD = 45 * 24 * 60 * 60 * 1000;
/** A job for anyone can list every country there is, and there are about 250. */
const EVERYWHERE = 150;
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; job-reader/1.0)' };

/** Short names of regions, which the filter only knows in full. */
const REGIONS: Record<string, string> = { NA: 'North America', SA: 'South America', LATAM: 'Latin America', EU: 'Europe' };
const spelled = (place: string) => place.replace(/\b(NA|SA|LATAM|EU)\b/g, (name) => REGIONS[name]!);
/** A region or a time zone instead of a city or a country, which only a remote job has. */
const isWide = (place: string) => /\b(anywhere|remote|worldwide|time ?zones?|CES?T|GMT|UTC)\b|±/i.test(place) || /^(?:(?:NA|SA|LATAM|EU|EMEA|APAC|(?:North |South |Latin )?Americas?|Europe|Asia|Africa|Oceania|[ECMP][SD]?T|or|and)\b[\s,/&]*)+$/.test(place);

export const SITES: Record<string, Site> = {
  remotegamejobs: {
    name: 'Remote Game Jobs',
    feed: 'https://remotegamejobs.com/feed.rss',
    read(item) {
      const [, company, title] = /^(.+?) is hiring (.+?)(?: \(Remote Job\))?$/.exec(inTag('title', item)) ?? [];
      return company && title ? { company, title, url: inTag('link', item), place: '', remote: true, posted: date(inTag('pubDate', item)) } : null;
    },
    open(page) {
      const job = postingIn(page);
      if (!job) return null;
      const { minValue, maxValue, value, unitText } = job.baseSalary?.value ?? {};
      const pay = [minValue ?? value, maxValue].filter(Boolean).join(' to ');
      const countries = [job.applicantLocationRequirements ?? []].flat().map(({ name }) => name).filter(Boolean);
      return {
        place: countries.length > EVERYWHERE ? 'Anywhere' : countries.join(', '),
        pay: pay ? `${pay} ${job.baseSalary.currency ?? ''}${unitText ? ` per ${unitText.toLowerCase()}` : ''}` : undefined,
        text: postedText(page),
      };
    },
  },
  workwithindies: {
    name: 'Work With Indies',
    feed: 'https://www.workwithindies.com/careers/rss.xml',
    read(item) {
      const [, company, title, place] = /^(.+?) is hiring (?:an? )?\s*(.+) to work from (.+)$/.exec(inTag('title', item)) ?? [];
      return company && title && place ? { company, title, url: inTag('link', item), place: spelled(place), remote: isWide(place) || undefined, posted: date(inTag('pubDate', item)), text: plain(inTag('description', item)) } : null;
    },
    warned: [{ text: "Only the short text of the site's feed was checked, not the post", level: 'low' }],
    isVague: true,
  },
  gamejobs: {
    name: 'GameJobs.co',
    feed: 'https://gamejobs.co/?format=atom',
    read(item) {
      const [, title, company] = /^(.+) at (.+?)$/.exec(inTag('title', item)) ?? [];
      return company && title ? { company, title, url: inTag('id', item), place: '', posted: date(inTag('updated', item)) } : null;
    },
    open(page) {
      const [, head, text] = /<h1\b([\s\S]*?)<div class="job-description">([\s\S]*?)(?:<div data-nosnippet|<\/article>)/.exec(page) ?? [];
      if (!head || !text) throw new Error("A job's page doesn't look like before");
      if (page.includes('This job might no longer be available')) return null;
      const place = [...head.matchAll(/<a\b[^>]*class="w"[^>]*>([\s\S]*?)<\/a>/g)].map(([, name]) => plain(name!)).join('; ');
      // Where the studio has it, which is how it's known when another source finds it too.
      const apply = [...head.matchAll(/<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>\s*Apply\s*</g)][0]?.[1];
      return { place, remote: /\bremote\b/i.test(place) || undefined, text: plain(text), ...(apply ? { url: plain(apply) } : {}) };
    },
  },
};

/** Looks at the jobs of a site that are new since the last time. Opens no page after `until`. */
export async function readSite(due: DueSite, world: World, until: number): Promise<ServiceRead> {
  const site = SITES[due.via]!;
  const now = new Date(world.now()).toISOString();
  // From before I followed it, only what I can clearly take, and never as an alert.
  const first = due.searched.first ?? now;
  const isBefore = ({ posted }: Pick<CompanyJob, 'posted'>) => !!posted && Date.parse(posted) < Date.parse(first);
  let problem: string | null = null;
  const get = async (url: string) => {
    const answer = await world.fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT) });
    return { code: answer.status, isGood: answer.ok, text: await answer.text() };
  };
  const none = (why: string): ServiceRead => ({ jobs: [], misses: [], used: 0, searched: {}, pending: [], problem: why, note: null });

  let items: string[];
  try {
    const { code, isGood, text } = await get(site.feed);
    if (!isGood) return none(`${site.name} answered ${code}`);
    items = [...text.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/g)].map(([, , item]) => item!);
  } catch (error) {
    return none(`${site.name} didn't answer: ${(error as Error).message}`);
  }
  const read = items.map((item) => site.read(item));
  const listed = read.flatMap((job): CompanyJob[] => (job && /^https?:\/\//.test(job.url) ? [{ ...job, id: job.url, kind: 'games' }] : []));
  if (!listed.length) return none(`${site.name}'s feed doesn't look like before, so none of its jobs could be read`);
  if (listed.length < items.length) problem = `${items.length - listed.length} of the ${items.length} jobs in ${site.name}'s feed couldn't be read`;

  const seen = new Set(due.seen);
  const fresh = listed.filter(({ id }) => !seen.has(id));
  const waiting = new Set<string>();
  const found: CompanyJob[] = [];
  let [opened, isRefused] = [0, false];
  for (const job of fresh) {
    if (isBefore(job) && Date.parse(job.posted!) < world.now() - OLD) continue;
    if (!site.open || titleMiss(job.title, due.rules.fields[due.fields[job.company.trim().toLowerCase()] ?? 'games']!)) {
      found.push(job);
      continue;
    }
    if (isRefused || opened >= PAGES || world.now() > until) {
      waiting.add(job.id);
      continue;
    }
    opened++;
    try {
      await world.wait(PACE);
      const { code, isGood, text } = await get(job.url);
      if ([404, 410].includes(code)) continue;
      if (!isGood) {
        // Asking for the others right after a refusal would only insist.
        isRefused = [401, 403, 429].includes(code);
        throw new Error(`answered ${code} for a job's page`);
      }
      const more = site.open(text);
      if (more) found.push({ ...job, ...more, seenAt: job.url });
    } catch (error) {
      problem = `${site.name}: ${(error as Error).message}`;
      waiting.add(job.id);
    }
  }

  const sorted: Sorted = { jobs: [], misses: [] };
  for (const job of found) {
    const { jobs, misses } = sortJobs([job], due, site.warned);
    sorted.misses.push(...misses);
    for (const one of jobs) {
      if (site.isVague && !one.isRemote) Object.assign(one, { isRemote: undefined }, one.reach === 'ask' ? { why: `Listed in ${one.place}, and the feed doesn't say if it's remote` } : {});
      if (!isBefore(job)) sorted.jobs.push(one);
      else if (one.reach !== 'ask') sorted.jobs.push({ ...one, alert: false });
      else sorted.misses.push({ company: one.company, title: one.title, url: job.id, place: one.place, posted: one.posted, edited: one.edited, reason: 'place', why: one.why });
    }
  }
  return { ...sorted, used: fresh.length - waiting.size, searched: { first }, pending: [], problem, note: null, seen: listed.map(({ id }) => id).filter((id) => !waiting.has(id)) };
}
