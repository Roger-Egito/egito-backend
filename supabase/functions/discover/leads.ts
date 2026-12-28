/**
 * Finds the board of a studio from the link of one of its jobs, so its next jobs come straight from there
 * (`job_leads`). A board only counts when it answers and has jobs. No Deno APIs, like run.ts.
 */
import { askList, type Board, boardIn, isBoard } from './boards.ts';
import { isReadable } from './posts.ts';
import type { World } from './run.ts';
import { HEADERS } from './sites.ts';

export interface Leads {
  /** The boards that are on the list, and the ones that were taken off it: "lever tidepool eu". */
  known: string[];
  leads: { id: string; url: string }[];
}
/** What came of a job's link. With nothing else in it, there's no board to follow. */
export interface FoundBoard {
  id: string;
  /** The site had a problem, so it's worth trying again. */
  isLater?: boolean;
  board?: Board;
}

/** Between two requests to a site. */
const PACE = 1000;
const TIMEOUT = 20_000;
/** Workable's short links don't say which studio it is, but lead to one that does. */
const SHORT = /^https:\/\/apply\.workable\.com\/j\//;

export async function findBoards({ known, leads }: Leads, world: World, until: number): Promise<FoundBoard[]> {
  const done: FoundBoard[] = [];
  const seen = new Set(known);
  /** When each site was asked last, or will be. */
  const asked = new Map<string, number>();
  const get = async (url: string, init?: RequestInit) => {
    const { host } = new URL(url);
    const at = Math.max(world.now(), (asked.get(host) ?? -Infinity) + PACE);
    asked.set(host, at);
    await world.wait(Math.max(0, at - world.now()));
    return world.fetch(url, { ...init, headers: { ...HEADERS, ...init?.headers }, signal: AbortSignal.timeout(TIMEOUT) });
  };

  async function find({ id, url }: Leads['leads'][number]): Promise<FoundBoard> {
    if (!isReadable(url)) return { id };
    let link = url;
    if (SHORT.test(url)) {
      const answer = await get(url);
      await answer.body?.cancel();
      link = answer.url || url;
    }
    const board = boardIn(link);
    if (!board) return { id };
    const name = `${board.system} ${board.slug.toLowerCase()} ${board.region}`;
    if (seen.has(name)) return { id };
    seen.add(name);
    const { url: address, init } = askList(board);
    const answer = await get(address, init);
    const body = await answer.text();
    if (!answer.ok) return answer.status >= 500 || answer.status === 429 ? { id, isLater: true } : { id };
    return isBoard(board, body) ? { id, board } : { id };
  }

  for (const lead of leads) {
    if (world.now() > until) break;
    done.push(await find(lead).catch((): FoundBoard => ({ id: lead.id, isLater: true })));
  }
  return done;
}
