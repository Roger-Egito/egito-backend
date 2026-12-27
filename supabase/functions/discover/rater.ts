/**
 * Starts the Claude task that rates the new jobs, by its API trigger. It only starts it: the task reads the
 * jobs and saves the stars through the career connector. No Deno APIs, like run.ts.
 * https://platform.claude.com/docs/en/api/claude-code/routines-fire
 */
import type { World } from './run.ts';

export interface Rater {
  url: string;
  token: string;
}

const TIMEOUT = 20_000;

/** Throws with what went wrong, in words for the panel. */
export async function startRating({ url, token }: Rater, world: Pick<World, 'fetch'>): Promise<void> {
  const answer = await world.fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(TIMEOUT) });
  if (answer.ok) return;
  const said = (await answer.json().catch(() => null)) as { error?: { message?: string } } | null;
  throw new Error(said?.error?.message ?? `Claude answered ${answer.status}`);
}
