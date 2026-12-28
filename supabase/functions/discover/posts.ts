/**
 * Reads the whole post of a job whose source only had the start of it, from the job's own link: the hiring
 * system's public data, or what the studio's page has for search engines. Any source can send one here
 * (`isShort`), and it waits in the database (`job_unread`) until it's read. No Deno APIs, like run.ts.
 */
import { askOne, type Listed, textOf } from './boards.ts';
import type { Obstacle, Rules } from './filter.ts';
import type { World } from './run.ts';
import { HEADERS } from './sites.ts';
import { type CompanyJob, type ShortJob, type Sorted, sortJobs } from './sort.ts';

/** Sites that don't want to be read, or that only agreed to be read another way. */
const CLOSED = /(^|\.)(linkedin\.com|reddit\.com|workwithindies\.com|gamesjobsindex\.com|indeed\.com|google\.com|forms\.gle)$/;
/** Between two requests to a site. */
const PACE = 1000;
const TIMEOUT = 20_000;

/** Whether a link is worth opening for the post. One with a # is a place in a page that has other jobs too. */
export function isReadable(link: string): boolean {
  if (!link.startsWith('https://') || !URL.canParse(link)) return false;
  const { hostname, hash } = new URL(link);
  return /\.[a-z]{2,}$/.test(hostname) && !hash && !CLOSED.test(hostname);
}

/** Whether a site's robots.txt lets anyone open an address. The longest rule that fits wins. */
export function isAllowed(robots: string, link: string): boolean {
  const { pathname, search } = new URL(link);
  let [isMine, isNaming] = [false, false];
  let best = { length: -1, isAllowed: true };
  for (const line of robots.split(/\r?\n/)) {
    const [, name, value] = /^\s*([a-z-]+)\s*:\s*([^#]*?)\s*(?:#.*)?$/i.exec(line) ?? [];
    const rule = name?.toLowerCase();
    if (rule === 'user-agent') {
      isMine = (isNaming && isMine) || value === '*' || value!.toLowerCase() === 'job-reader';
      isNaming = true;
    } else if (rule === 'allow' || rule === 'disallow') {
      isNaming = false;
      if (!isMine || !value) continue;
      const fits = new RegExp(`^${value.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\$(?!$)/g, '\\$')}`).test(pathname + search);
      if (fits && (value.length > best.length || (value.length === best.length && rule === 'allow'))) best = { length: value.length, isAllowed: rule === 'allow' };
    }
  }
  return best.isAllowed;
}

export interface Unread {
  id: number;
  url: string;
  /** As its source had it. */
  job: CompanyJob & ShortJob;
}
export interface Unreads {
  rules: Rules;
  fields: Record<string, string>;
  jobs: Unread[];
}
/** What came of one. With nothing else in it, there's no more to read than what its source had. */
export interface ReadPost {
  id: number;
  /** The site had a problem, so it's worth trying again. */
  isLater?: boolean;
  isGone?: boolean;
  /** Whole, and through the filter again. */
  job?: Sorted['jobs'][number];
  miss?: Sorted['misses'][number];
  post?: Pick<Listed, 'text' | 'pay' | 'remote' | 'posted' | 'edited'> & { reach?: string; why?: string; warnings: Obstacle[] };
}

export async function readPosts({ rules, fields, jobs }: Unreads, world: World, until: number): Promise<ReadPost[]> {
  const [open, others] = [jobs.filter(({ url }) => isReadable(url)), jobs.filter(({ url }) => !isReadable(url))];
  const done: ReadPost[] = others.map(({ id }) => ({ id }));

  async function readHost(queue: Unread[]) {
    let last = -Infinity;
    const get = async (url: string) => {
      await world.wait(Math.max(0, last + PACE - world.now()));
      last = world.now();
      return world.fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT) });
    };
    let robots: string | undefined;

    async function readOne({ id, url, job }: Unread): Promise<ReadPost> {
      let ask = askOne(url);
      if (ask.isPage) {
        if (robots === undefined) {
          const answer = await get(new URL('/robots.txt', url).href);
          if (answer.status >= 500 || answer.status === 429) return { id, isLater: true };
          robots = answer.ok ? await answer.text() : '';
        }
        if (!isAllowed(robots, url)) return { id };
      }
      let answer = await get(ask.url);
      // A short link can lead to a system's own.
      const next = answer.ok && ask.isPage && answer.url && isReadable(answer.url) ? askOne(answer.url) : ask;
      if (!next.isPage && ask.isPage) {
        await answer.body?.cancel();
        ask = next;
        answer = await get(ask.url);
      }
      if (!answer.ok) {
        await answer.body?.cancel();
        if (answer.status === 404 || answer.status === 410) return { id, isGone: true };
        return answer.status >= 500 || answer.status === 429 ? { id, isLater: true } : { id };
      }
      const read = ask.read(await answer.text(), job.title);
      const text = textOf({ ...job, text: undefined, ...read });
      // Some pages only have the start as well.
      if (text.length <= (job.text ?? '').length) return { id };
      const whole: CompanyJob = { ...job, text, posted: read.posted ?? job.posted, edited: read.edited ?? job.edited, pay: job.pay || read.pay, remote: job.remote || read.remote };
      const { jobs: [kept], misses: [left] } = sortJobs([whole], { rules, fields });
      const { pay, remote, posted, edited } = whole;
      if (!kept) return { id, miss: left, post: { text, pay, remote, posted, edited, warnings: [{ text: left!.why, level: 'high' }] } };
      const { reach, why, warnings } = kept;
      const post = { text, pay, remote, posted, edited, reach, why, warnings };
      return job.isOld && reach === 'ask' ? { id, miss: { company: job.company, title: job.title, url: job.url, place: job.place, posted, edited, reason: 'place', why }, post } : { id, job: kept, post };
    }

    for (const one of queue) {
      if (world.now() > until) return;
      done.push(await readOne(one).catch((): ReadPost => ({ id: one.id, isLater: true })));
    }
  }

  await Promise.all([...Map.groupBy(open, ({ url }) => new URL(url).host).values()].map(readHost));
  return done;
}
