/**
 * The portfolio's pictures and clips, which are the games' files and the shared ones: what there
 * is, and where one that's added goes. No Deno APIs, like server.ts.
 */
import { type Copy, type Games, GAMES, SHARED, slugFrom } from './games.ts';
import { BACKGROUND } from './site.ts';

const MEDIA = /\.(?:webp|mp4)$/;
const isClip = (path: string) => path.endsWith('.mp4');

/** Every picture and clip, by its path among the games'. */
const all = (games: Games) =>
  [...new Set([...games.draft.keys(), ...games.rows.keys()])].filter((path) => path.startsWith(`${GAMES}/`) && MEDIA.test(path) && games.exists(path)).map((path) => path.slice(GAMES.length + 1)).sort();

/** The media in words, a line for each game's. */
export function mediaText(games: Games): string {
  const folders = Map.groupBy(all(games), (item) => /^[a-z0-9-]+/.exec(item)![0]);
  if (!folders.size) return 'There are no pictures or clips yet.';
  return `Every picture and clip, by its path. A page's <Media> takes it as it is here, in image="" for a picture and video="" for a clip. The ones outside of a folder are a game's cover, and the clip over it.\n${[...folders].map(([folder, items]) => `- ${folder}: ${items.map((item) => (games.rows.has(`${GAMES}/${item}`) ? `${item} (not published yet)` : item)).join(', ')}`).join('\n')}`;
}

/** A picture to show: where its bytes are, and what tells this version of it from the ones before. */
export interface Shown {
  path: string;
  text: string;
  file: Pick<Copy, 'from' | 'sha'> | null;
  version: string;
}
const shownAt = (games: Games, path: string, text: string): Shown => {
  const file = games.copy(path, path);
  return { path, text, file: isClip(path) ? null : file, version: file.sha ?? games.rows.get(path)!.version };
};

/** The path of one that's there, from how Claude calls it. */
export function mediaAt(games: Games, id: string): { path: string; item: string } {
  const path = `${GAMES}/${id.replace(/^(?:src\/content\/games\/|\.\/)/, '')}`;
  if (!MEDIA.test(path) || !games.exists(path)) throw new Error(`There's no picture or clip at ${id}. list_items has them.`);
  return { path, item: path.slice(GAMES.length + 1) };
}

/** One of them: what to say about it, and the file to show, unless it's a clip. */
export async function mediaOf(games: Games, id: string): Promise<Shown> {
  const { path, item } = mediaAt(games, id);
  const users = await games.usersOfFile(path);
  return shownAt(games, path, `${item} is a ${isClip(path) ? "clip, which can't be shown here" : 'picture'} in the portfolio's media. ${users.length ? `These games use it: ${users.join(', ')}.` : 'No game uses it.'}`);
}

/** The picture behind the header, the same way. */
export function backgroundOf(games: Games): Shown {
  if (!games.exists(BACKGROUND.path)) throw new Error('The site has no picture behind its header.');
  return shownAt(games, BACKGROUND.path, `This is the picture behind the header of every page${games.rows.has(BACKGROUND.path) ? ', with the change that waits on the Changes page' : ''}. set_header_background changes it.`);
}

/** The folder a new picture goes in, by a game's address or the shared one. */
export function folderOf(slugs: string[], folder: string): string {
  if (folder !== SHARED && !slugs.includes(folder)) throw new Error(`Nothing was added. There's no game with the address "${folder}". For a picture that several games use, the folder is ${SHARED}.`);
  return folder;
}

/** A file's name as the site has them, from however it was called. */
export const nameFrom = (name: string, type: 'webp' | 'mp4') => `${slugFrom(name.replace(/\.[a-z0-9]{2,5}$/i, '')) || (type === 'mp4' ? 'clip' : 'picture')}.${type}`;

/** Whether a file is really an MP4: its first part says so, after its length. */
export const isMp4 = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(4, 8)) === 'ftyp';

export function checkMade(games: Games, item: string): void {
  const path = `${GAMES}/${item}`;
  if (games.exists(path) || games.rows.has(path)) throw new Error(`Nothing was added. There's a file called ${item} already. Give this one another name.`);
}
