/** Asks something of the script in our Google account (alert-mail/Code.js). No Deno APIs, like run.ts. */
import type { World } from './run.ts';

export interface Script {
  url: string;
  key: string;
}

const TIMEOUT = 30_000;

/** Throws with what went wrong, in words for the panel. */
export async function askScript<T extends object>({ url, key }: Script, what: object, world: Pick<World, 'fetch'>): Promise<T> {
  // A script answers with a redirect to its result, which fetch follows.
  const answer = await world.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, ...what }), signal: AbortSignal.timeout(TIMEOUT) });
  const text = await answer.text();
  let said: T & { error?: string };
  try {
    said = JSON.parse(text);
  } catch {
    // Google's own page, like the one to sign in.
    throw new Error(`The script didn't run (${answer.status}). It has to be deployed as a web app that runs as you, with access for anyone`);
  }
  if (said.error) throw new Error(said.error);
  return said;
}
