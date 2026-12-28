/**
 * One round of reading job boards: every system side by side, one request a second to each address.
 * A board says what it had last time, so one that didn't change costs next to nothing. No Deno APIs:
 * index.ts gives it the database and the network.
 */
import { askDetail, askList, type Ask, type Board, type Listed, readDetail, readList, textOf } from './boards.ts';
import { judge, type Miss, titleMiss, type Rules, type Verdict } from './filter.ts';

export interface DueBoard extends Board {
  id: string;
  name: string;
  field: string;
  /** Not all of its jobs from before were looked at yet. */
  isNew: boolean;
  etag: string | null;
  seen: string[];
  failures: number;
  /** The last edit among its posts that was saved, or null when none of their dates were yet. */
  datedAt: string | null;
}
export interface FoundJob extends Pick<Listed, 'title' | 'url' | 'place' | 'posted' | 'edited' | 'pay'>, Pick<Verdict, 'reach' | 'why' | 'isRemote' | 'warnings'> {
  text: string;
}
/** One that didn't pass the filter. It's kept without its text, to see whether the filter is too strict. */
export interface MissedJob extends Pick<Listed, 'title' | 'url' | 'place' | 'posted' | 'edited'>, Miss {}
export interface Read {
  etag: string | null;
  seen: string[];
  isNew: boolean;
  jobs: FoundJob[];
  misses: MissedJob[];
  /** When posts from before were posted and edited, for the ones that say something new. */
  dates: Pick<Listed, 'url' | 'posted' | 'edited'>[];
  datedAt: string | null;
}
export interface Store {
  save(board: string, read: Read): Promise<number>;
  fail(board: string, problem: string): Promise<void>;
  /** The ones that were read to their end. The others are due again soon. */
  done(boards: string[]): Promise<void>;
}
export interface World {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Milliseconds, and a way to wait for some. */
  now(): number;
  wait(ms: number): Promise<void>;
}

/** Apart, for each address. */
const PACE = 1000;
/** Starts no request after this long. A free function stops at 150 seconds. */
const TIME = 100_000;
const TIMEOUT = 30_000;
/** Looking at a job takes a millisecond or two, and a function gets 2 seconds of that. */
const MOST_JOBS = 100;
/** On a board's first read, jobs posted longer ago than this aren't looked at. */
const OLD = 45 * 24 * 60 * 60 * 1000;
const RANK: Record<Verdict['reach'], number> = { open: 0, helps: 1, ask: 2 };

class Late extends Error {}
class Answered extends Error {
  code: number;
  constructor(code: number) {
    super(`It answered ${code}`);
    this.code = code;
  }
}

export async function discover(boards: DueBoard[], rules: Rules, store: Store, world: World) {
  const start = world.now();
  let left = MOST_JOBS;
  let [added, failed] = [0, 0];
  const done: string[] = [];

  async function readHost(queue: DueBoard[]) {
    let last = -Infinity;
    const get = async ({ url, init }: Ask, etag: string | null = null) => {
      await world.wait(Math.max(0, last + PACE - world.now()));
      if (world.now() - start > TIME) throw new Late();
      last = world.now();
      return world.fetch(url, { ...init, headers: { ...init?.headers, ...(etag ? { 'If-None-Match': etag } : {}) }, signal: AbortSignal.timeout(TIMEOUT) });
    };
    const body = async (answer: Response) => {
      const text = await answer.text();
      if (!answer.ok) throw new Answered(answer.status);
      return text;
    };

    /** Whether there's nothing left to look at in it. */
    async function readBoard(board: DueBoard): Promise<boolean> {
      const answer = await get(askList(board), board.isNew || !board.datedAt ? null : board.etag);
      if (answer.status === 304) {
        await answer.body?.cancel();
        if (board.failures) await store.save(board.id, { etag: board.etag, seen: board.seen, isNew: false, jobs: [], misses: [], dates: [], datedAt: board.datedAt });
        return true;
      }
      const etag = answer.headers.get('etag');
      let page = readList(board, await body(answer));
      const listed = [...page.jobs];
      while (page.next !== undefined) {
        const from = page.next;
        page = readList(board, await body(await get(askList(board, from))), from);
        listed.push(...page.jobs);
      }

      const seen = new Set(board.seen);
      const ids = new Set(listed.map(({ id }) => id));
      const fresh = listed.filter(({ id }) => !seen.has(id));
      const { datedAt } = board;
      const isNews = (edited?: string) => !datedAt || (!!edited && Date.parse(edited) > Date.parse(datedAt));
      const dates = listed.filter(({ posted, edited }) => (posted || edited) && isNews(edited)).map(({ url, posted, edited }) => ({ url, posted, edited }));
      if (datedAt && !dates.length && !fresh.length && !board.isNew && ids.size === seen.size && etag === board.etag && !board.failures) return true;

      const waiting = new Set<string>();
      const found = new Map<string, FoundJob>();
      const misses: MissedJob[] = [];
      const miss = ({ title, url, place, posted, edited }: Listed, { reason, why }: Miss) => void misses.push({ title, url, place, posted, edited, reason, why });
      for (const job of fresh) {
        if (board.isNew && job.posted && Date.parse(job.posted) < world.now() - OLD) continue;
        const wrong = titleMiss(job.title, rules.fields[board.field]!);
        if (wrong) {
          miss(job, wrong);
          continue;
        }
        if (left <= 0) {
          waiting.add(job.id);
          continue;
        }
        left--;
        const detail = askDetail(board, job);
        if (detail) {
          try {
            Object.assign(job, readDetail(board, await body(await get(detail))));
          } catch (problem) {
            // One that's gone already is done with. The others wait for the next round.
            if (!(problem instanceof Answered && [404, 410].includes(problem.code))) waiting.add(job.id);
            continue;
          }
        }
        const text = textOf(job);
        const verdict = judge({ ...job, text }, board.field, rules);
        // From before I followed it, only what I can clearly take.
        if ('reason' in verdict || (board.isNew && verdict.reach === 'ask')) {
          miss(job, 'reason' in verdict ? verdict : { reason: 'place', why: verdict.why });
          continue;
        }
        const { reach, why, isRemote, warnings } = verdict;
        // The same job in several cities is one, with the city that's best for me.
        const key = job.title.trim().toLowerCase();
        const other = found.get(key);
        if (!other || RANK[reach] < RANK[other.reach]) found.set(key, { title: job.title, url: job.url, place: job.place, posted: job.posted, edited: job.edited, pay: job.pay, text, reach, why, isRemote, warnings });
      }
      const lastEdit = Math.max(...[...listed.map(({ edited }) => edited), datedAt].flatMap((moment) => (moment ? Date.parse(moment) : [])));
      // With some left to look at, the next round has to get the whole list again.
      added += await store.save(board.id, { etag: waiting.size ? null : etag, seen: [...ids].filter((id) => !waiting.has(id)), isNew: board.isNew && waiting.size > 0, jobs: [...found.values()], misses, dates, datedAt: new Date(Number.isFinite(lastEdit) ? lastEdit : world.now()).toISOString() });
      return !waiting.size;
    }

    for (const board of queue) {
      try {
        if (await readBoard(board)) done.push(board.id);
      } catch (problem) {
        // Out of time isn't the board's fault. Without being done, it's due again soon.
        if (problem instanceof Late) return;
        failed++;
        await store.fail(board.id, problem instanceof Error ? problem.message : String(problem));
        done.push(board.id);
      }
    }
  }

  await Promise.all([...Map.groupBy(boards, (board) => new URL(askList(board).url).host).values()].map(readHost));
  if (done.length) await store.done(done);
  return { boards: boards.length, added, failed, seconds: Math.round((world.now() - start) / 1000) };
}
