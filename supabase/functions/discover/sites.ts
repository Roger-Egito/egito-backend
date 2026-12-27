/**
 * Job sites with a public feed of their newest jobs, read every hour or twice a day. A site says what it had last time,
 * so only a job that's new is looked at, and its page is only opened when its title is one to look for.
 * All of them are about games. No Deno APIs, like run.ts. What each one allows was read on 2026-12-27:
 * https://remotegamejobs.com/robots.txt closes its links to apply (/goto/) and nothing else.
 * https://www.workwithindies.com/terms forbids crawling, but its owner agreed on 2026-12-27 to a page being opened
 * once when its title matches, at least a second apart. Its jobs keep its link, since I said I'd apply through it.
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
  /** Jobs in the panel whose page is still to be read, by address. */
  again?: string[];
}
interface Site {
  name: string;
  feed: string;
  /** Each job of the feed, or null for one that doesn't look like the others. */
  read(item: string): Omit<CompanyJob, 'id'> | null;
  /** What a job's own page adds, or null when the job is gone. */
  open(page: string): Partial<CompanyJob> | null;
}

/** Between two pages. Work With Indies was promised at least a second. */
const MINPACE = 1000;
const MAXPACE = 4000;

function getRandomPace(min: number, max: number): number {
  const minCeiled = Math.ceil(min);
  const maxFloored = Math.floor(max);
  return Math.floor(Math.random() * (maxFloored - minCeiled + 1)) + minCeiled;
}

const TIMEOUT = 20_000;
/** The most pages to open in a run. The rest wait for the next one. */
const PAGES = 15;
/** Jobs from before the first read are only looked at when they're newer than this. */
const OLD = 45 * 24 * 60 * 60 * 1000;
/** A job for anyone can list every country there is, and there are about 250. */
const EVERYWHERE = 150;
/** Says what it is, so a site's owner can find it in their logs and let it in, or not. */
export const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};


/** Short names of regions, which the filter only knows in full. */
const REGIONS: Record<string, string> = { NA: 'North America', SA: 'South America', LATAM: 'Latin America', EU: 'Europe' };
const spelled = (place: string) => place.replace(/\b(NA|SA|LATAM|EU)\b/g, (name) => REGIONS[name]!);
/** A region or a time zone instead of a city or a country, which only a remote job has. */
const isWide = (place: string) => /\b(anywhere|remote|worldwide|time ?zones?|CES?T|GMT|UTC)\b|±/i.test(place) || /^(?:(?:NA|SA|LATAM|EU|EMEA|APAC|(?:North |South |Latin )?Americas?|Europe|Asia|Africa|Oceania|[ECMP][SD]?T|or|and)\b[\s,/&]*)+$/.test(place);
/** `discover_posts` takes it off again once the post is read. */
const UNREAD: Obstacle = { text: "Only the short text of the site's feed was checked, not the post", level: 'low' };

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
      return company && title && place ? { company, title, url: inTag('link', item), place: spelled(place), posted: date(inTag('pubDate', item)), text: plain(inTag('description', item)) } : null;
    },
    // Its JSON-LD isn't used: it can be broken, and it turns a time zone into the studio's own country.
    open(page) {
      const [, text] = /<div class="job-description w-richtext">([\s\S]*?)<div class="company-divider-box/.exec(page) ?? [];
      const tag = (name: string) => plain(new RegExp(`<div class="tags ${name}\\b[^>]*>([^<]*)<`).exec(page)?.[1] ?? '');
      const where = tag('remote');
      if (!text || !where) throw new Error("A job's page doesn't look like before");
      return { remote: where === 'Remote', pay: tag('salary') || undefined, text: plain(text) };
    },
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
  // From before I followed it, only what I can clearly take.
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
  const isDone = () => isRefused || opened >= PAGES || world.now() > until;
  /** A job's page, or null when it's gone. */
  const pageOf = async (url: string) => {
    opened++;
    await world.wait(getRandomPace(MINPACE, MAXPACE));
    const { code, isGood, text } = await get(url);
    if ([404, 410].includes(code)) return null;
    if (isGood) return text;
    // Asking for the others right after a refusal would only insist.
    isRefused = [401, 403, 429].includes(code);
    throw new Error(`answered ${code} for a job's page`);
  };
  const unread = new Set<string>();
  /** A job whose page didn't open waits for the next time, but when the site refuses, what its feed says is kept. */
  const leave = (job: CompanyJob) => {
    if (!isRefused || !job.text) return void waiting.add(job.id);
    unread.add(job.id);
    found.push({ ...job, remote: isWide(job.place) || undefined });
  };
  for (const job of fresh) {
    if (isBefore(job) && Date.parse(job.posted!) < world.now() - OLD) continue;
    if (titleMiss(job.title, due.rules.fields[due.fields[job.company.trim().toLowerCase()] ?? 'games']!)) {
      found.push(job);
      continue;
    }
    if (isDone()) {
      leave(job);
      continue;
    }
    try {
      const page = await pageOf(job.url);
      const more = page === null ? null : site.open(page);
      if (more) found.push({ ...job, ...more, seenAt: job.url });
    } catch (error) {
      problem = `${site.name}: ${(error as Error).message}`;
      leave(job);
    }
  }

  const posts: NonNullable<ServiceRead['posts']> = [];
  for (const url of due.again ?? []) {
    if (isDone()) break;
    try {
      const page = await pageOf(url);
      // Each one is only read once, so one that can't be made out is done with too.
      posts.push({ url });
      if (page !== null) Object.assign(posts.at(-1)!, site.open(page));
    } catch (error) {
      problem = `${site.name}: ${(error as Error).message}`;
    }
  }

  const sorted: Sorted = { jobs: [], misses: [] };
  for (const job of found) {
    const isUnread = unread.has(job.id);
    const { jobs, misses } = sortJobs([job], due, isUnread ? [UNREAD] : []);
    sorted.misses.push(...misses);
    for (const one of jobs) {
      if (isUnread && !one.isRemote) Object.assign(one, { isRemote: undefined }, one.reach === 'ask' ? { why: `Listed in ${one.place}, and the feed doesn't say if it's remote` } : {});
      if (!isBefore(job) || one.reach !== 'ask') sorted.jobs.push(one);
      else sorted.misses.push({ company: one.company, title: one.title, url: job.id, place: one.place, posted: one.posted, edited: one.edited, reason: 'place', why: one.why });
    }
  }
  return { ...sorted, used: fresh.length - waiting.size, searched: { first }, pending: [], problem, note: null, seen: listed.map(({ id }) => id).filter((id) => !waiting.has(id)), posts, unread: sorted.jobs.map(({ url }) => url).filter((url) => unread.has(url)) };
}
