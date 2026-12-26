/**
 * The files behind a game: its page's fields, its address, and what making, copying or deleting
 * one does to them. A game is its page, its cover, maybe a clip and a folder of pictures, and a
 * place in the two lists of games. The cover is the picture its page names in `img`, which can be
 * any of the games' or the shared ones. No Deno APIs, like server.ts.
 *
 * The panel does the same for people: src/content/duplicate.ts and src/ui/GamesPage.tsx there.
 */
export const GAMES = 'src/content/games';
export const ORDER = `${GAMES}/order.json`;
export const HERO = `${GAMES}/hero.json`;
export const TAGS = 'src/config/tags.json';
export const pageOf = (slug: string) => `${GAMES}/${slug}.mdx`;
/** Where the cover of a game that's made goes. The one a game has is what its page says (coverOf). */
export const ownCoverOf = (slug: string) => `${GAMES}/${slug}.webp`;
/** A picture's path in the repo, from how Claude or a page can say it. */
export const pictureAt = (path: string) => `${GAMES}/${path.replace(/^(src\/content\/games\/|\.\/)/, '')}`;
/** What `img` says for a picture, relative to the page. */
export const imgOf = (picture: string) => `./${picture.slice(GAMES.length + 1)}`;
const clipOf = (slug: string) => `${GAMES}/${slug}.mp4`;
/** The folder of pictures any game can use, which isn't a game. */
export const SHARED = 'shared';

/** A saved change to one of the files, as portfolio_changes has it. */
export interface Row {
  path: string;
  kind: 'text' | 'file' | 'delete';
  content: string | null;
  version: string;
  base_sha: string | null;
}
/** What to save instead. A null kind takes the row away. */
export interface NewRow {
  path: string;
  kind: Row['kind'] | null;
  content: string | null;
  base_sha: string | null;
}
/** A picture or clip to copy, from the bucket when it's a saved change and from the draft when it isn't. */
export interface Copy {
  from: string;
  to: string;
  sha: string | null;
}

/** The files now: the draft's, by blob SHA, with the saved changes over them. */
export class Games {
  readonly draft: Map<string, string>;
  readonly rows: Map<string, Row>;
  private readonly read: (sha: string) => Promise<string>;

  constructor(draft: Map<string, string>, rows: Row[], read: (sha: string) => Promise<string>) {
    this.draft = draft;
    this.rows = new Map(rows.map((row) => [row.path, row]));
    this.read = read;
  }

  exists(path: string): boolean {
    const row = this.rows.get(path);
    return row ? row.kind !== 'delete' : this.draft.has(path);
  }

  async text(path: string): Promise<string | null> {
    const row = this.rows.get(path);
    if (row) return row.content;
    const sha = this.draft.get(path);
    return sha === undefined ? null : this.read(sha);
  }

  /** Every game's address, in the order the site lists them. */
  async slugs(): Promise<string[]> {
    const all = [...new Set([...this.draft.keys(), ...this.rows.keys()])].flatMap((path) => /^src\/content\/games\/([a-z0-9-]+)\.mdx$/.exec(path)?.[1] ?? []).filter((slug) => this.exists(pageOf(slug)));
    const order = await this.list(ORDER);
    return [...order.filter((slug) => all.includes(slug)), ...all.filter((slug) => !order.includes(slug)).sort()];
  }

  async list(path: string): Promise<string[]> {
    try {
      const list = JSON.parse((await this.text(path)) ?? '[]') as unknown;
      return Array.isArray(list) ? list.filter((slug): slug is string => typeof slug === 'string') : [];
    } catch {
      throw new Error(`Nothing was saved, because ${path} isn't a list the panel can read.`);
    }
  }

  /** The paths of one game's files. */
  filesOf(slug: string): string[] {
    return [...new Set([...this.draft.keys(), ...this.rows.keys()])].filter((path) => this.exists(path) && (path.startsWith(`${GAMES}/${slug}.`) || path.startsWith(`${GAMES}/${slug}/`)));
  }

  /** The other games whose pages name a picture or clip of this one, on the draft or in a saved change. */
  async usersOf(slug: string): Promise<string[]> {
    const names = new RegExp(`(?<![a-z0-9_-])${slug}(?:/[a-z0-9_-]+)?\\.(?:webp|mp4)`);
    const uses = async (other: string) => {
      const sha = this.draft.get(pageOf(other));
      return names.test((await this.text(pageOf(other))) ?? '') || (this.rows.has(pageOf(other)) && sha !== undefined && names.test(await this.read(sha)));
    };
    const others = (await this.slugs()).filter((other) => other !== slug);
    const used = await Promise.all(others.map(uses));
    return others.filter((_, index) => used[index]);
  }

  /**
   * The games that need a picture or a clip, by the same rule as the panel's Media page: the pages as they're
   * saved, another game's page on the draft until its change is published, and the clip that plays over a
   * game's cover, which only has its name.
   */
  async usersOfFile(path: string): Promise<string[]> {
    const item = path.slice(GAMES.length + 1);
    const names = new RegExp(`(?<![a-z0-9_-]|[a-z0-9_-]/)${item.replaceAll('.', '\\.')}`);
    const slugs = [...new Set([...this.draft.keys(), ...this.rows.keys()])].flatMap((page) => /^src\/content\/games\/([a-z0-9-]+)\.mdx$/.exec(page)?.[1] ?? []);
    const uses = async (slug: string) => {
      if (this.exists(pageOf(slug)) && (path === clipOf(slug) || names.test((await this.text(pageOf(slug))) ?? ''))) return true;
      const sha = this.draft.get(pageOf(slug));
      return sha !== undefined && this.rows.has(pageOf(slug)) && !item.startsWith(`${slug}/`) && !item.startsWith(`${slug}.`) && names.test(await this.read(sha));
    };
    const used = await Promise.all(slugs.map(uses));
    return slugs.filter((_, index) => used[index]).sort();
  }

  copy(from: string, to: string): Copy {
    const row = this.rows.get(from);
    return { from, to, sha: row ? null : (this.draft.get(from) ?? null) };
  }

  /** A list of games as a row, if it changes. */
  private async listRow(path: string, change: (list: string[]) => string[]): Promise<NewRow[]> {
    const list = await this.list(path);
    const next = change(list);
    if (next.join() === list.join()) return [];
    return [{ path, kind: 'text', content: `${JSON.stringify(next, null, 2)}\n`, base_sha: this.rows.get(path)?.base_sha ?? this.draft.get(path) ?? null }];
  }

  /** The rows that make a game, first in the order like one a person makes. */
  async making(slug: string, page: string, files: string[]): Promise<NewRow[]> {
    return [
      { path: pageOf(slug), kind: 'text', content: page, base_sha: null },
      ...files.map((path): NewRow => ({ path, kind: 'file', content: null, base_sha: null })),
      ...(await this.listRow(ORDER, (list) => [slug, ...list.filter((other) => other !== slug)])),
    ];
  }

  /** The rows that delete a game. Files that were never committed just lose theirs. */
  async deleting(slug: string): Promise<NewRow[]> {
    const without = (list: string[]) => list.filter((other) => other !== slug);
    return [
      ...this.filesOf(slug).map((path): NewRow => (this.draft.has(path) ? { path, kind: 'delete', content: null, base_sha: this.draft.get(path)! } : { path, kind: null, content: null, base_sha: null })),
      ...(await this.listRow(ORDER, without)),
      ...(await this.listRow(HERO, without)),
    ];
  }

  /** What each row's path had when this was read, for the database to compare. */
  versions(rows: NewRow[]): Record<string, string | null> {
    return Object.fromEntries(rows.map(({ path }) => [path, this.rows.get(path)?.version ?? null]));
  }

  /** The lists of games as they are, to put one back in its place. */
  async lists(): Promise<Record<string, string>> {
    return { [ORDER]: (await this.text(ORDER)) ?? '[]\n', [HERO]: (await this.text(HERO)) ?? '[]\n' };
  }

  /** Says why a new game can't have this address. */
  checkNew(slug: string): void {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new Error(`Nothing was made. "${slug}" can't be an address. Use lowercase words joined by dashes.`);
    if (slug === SHARED || this.draft.has(pageOf(slug)) || this.rows.has(pageOf(slug))) throw new Error(`Nothing was made. The address "${slug}" is taken already.`);
  }
}

export const slugFrom = (title: string) => title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ── a page's fields ──────────────────────────────────────────────────────────────────

export type Value = string | number | boolean | string[] | null;

const WORDS = ['img', 'alt', 'video', 'game', 'gameDescription', 'team', 'blurb', 'summary', 'roles', 'description', 'urlSteam', 'urlItchIo', 'urlGooglePlay', 'madeBy', 'highlight'];
const DATES = ['startDate', 'endDate'];
const LISTS = ['tags', 'sole'];
const SWITCHES = ['teamFromCredits'];
export const FIELDS = [...WORDS, ...DATES, ...LISTS, ...SWITCHES];

/** What's wrong with the fields of a page someone wants to set. `tags` are the ones the site has. */
export function wrongFields(details: Record<string, Value>, tags: string[]): string[] {
  return Object.entries(details).flatMap(([field, value]) => {
    if (field === 'title') return ['The title changes with rename_item.'];
    if (!FIELDS.includes(field)) return [`"${field}" isn't a detail of a game. There are: ${FIELDS.join(', ')}.`];
    if (value === null) return field === 'img' ? ['A game always has a cover, so img can only change to another picture.'] : [];
    if (LISTS.includes(field)) {
      if (!Array.isArray(value)) return [`${field} is a list.`];
      const unknown = value.filter((tag) => !tags.includes(tag));
      return unknown.length ? [`The site has no tag called ${unknown.map((tag) => `"${tag}"`).join(', ')}. People add tags on the panel's Tags page. There are: ${tags.join(', ')}.`] : [];
    }
    if (SWITCHES.includes(field)) return typeof value === 'boolean' ? [] : [`${field} is true or false.`];
    if (typeof value === 'string' || (DATES.includes(field) && typeof value === 'number')) return field === 'highlight' && !/^#[0-9a-f]{6}$/i.test(String(value)) ? ['highlight is a color like "#75cdff".'] : [];
    return [`${field} is a text.`];
  });
}

const plain = (item: string) => /^[a-z][a-z0-9 &/.+-]*$/i.test(item) && !/^(yes|no|true|false|null|on|off|y|n)$/i.test(item);
const yaml = (value: Exclude<Value, null>) => (Array.isArray(value) ? `[${value.map((item) => (plain(item) ? item : JSON.stringify(item))).join(', ')}]` : JSON.stringify(value));

/** A page with one field set, or taken out with null. Nothing else in it changes. */
export function withField(page: string, field: string, value: Value): string {
  const [, open, fields, rest] = /^(---\n)([\s\S]*?\n)(---\n[\s\S]*)$/.exec(page) ?? [];
  if (fields === undefined) throw new Error('Nothing was saved. The page has to start with its fields, between two lines of ---.');
  const line = value === null ? '' : `${field}: ${yaml(value)}\n`;
  // A value can go on over the next lines, which start with a space or close its list.
  const old = new RegExp(`^${field}:.*\\n(?:[ \\t\\]}].*\\n|\\n(?=[ \\t]))*`, 'm');
  return open + (old.test(fields) ? fields.replace(old, () => line) : fields + line) + rest;
}

/** Everything a field of a page has after its name, over all of its lines. Empty when it isn't there. */
export function fieldText(page: string, field: string): string {
  const fields = /^---\n([\s\S]*?\n)---\n/.exec(page)?.[1] ?? '';
  return new RegExp(`^${field}:(.*\\n(?:[ \\t\\]}-].*\\n|\\n(?=[ \\t]))*)`, 'm').exec(fields)?.[1] ?? '';
}

/** What a field of a page says, when it's a text on one line. */
export function fieldOf(page: string, field: string): string {
  const value = new RegExp(`^${field}:[ \\t]*(.*?)[ \\t]*$`, 'm').exec(/^---\n([\s\S]*?\n)---\n/.exec(page)?.[1] ?? '')?.[1] ?? '';
  try {
    return value.startsWith('"') ? (JSON.parse(value) as string) : value;
  } catch {
    return value;
  }
}

export const titleOf = (page: string, slug: string) => fieldOf(page, 'title') || slug;

/** The picture a page names as its cover, or null when it names none the games can have. */
export function coverOf(page: string): string | null {
  const img = fieldOf(page, 'img');
  return /^\.\/(?:[a-z0-9-]+\/)?[a-z0-9_-]+\.webp$/.test(img) ? pictureAt(img) : null;
}

/** A new game's page, the way the panel starts one. */
export const newPage = (title: string, slug: string, writeUp: string) => `---\ntitle: ${JSON.stringify(title)}\nimg: ${imgOf(ownCoverOf(slug))}\ntags: []\n---\n\n${writeUp.trim()}\n`;

/** A page under a new title and address, and the pictures and clips to copy so the two games stay apart. */
export function copyOf(games: Games, page: string, title: string, from: string, slug: string): { page: string; copies: Copy[] } {
  const own = /(<Media\b[^>]*?\s(?:image|video)=")([^"/]+)\/([^"]*)(?=")/g;
  const used = [...page.matchAll(own)].filter((match) => match[2] === from).map((match) => match[3]!);
  const copies = [...new Set(used)].map((file) => games.copy(`${GAMES}/${from}/${file}`, `${GAMES}/${slug}/${file}`));
  const cover = coverOf(page);
  if (cover === null || !games.exists(cover)) throw new Error(`Nothing was copied. The cover of "${from}" isn't a picture in the portfolio's media. Give it one with edit_details first, as img.`);
  copies.push(games.copy(cover, ownCoverOf(slug)));
  if (games.exists(clipOf(from))) copies.push(games.copy(clipOf(from), clipOf(slug)));
  return {
    page: withField(withField(page, 'title', title), 'img', imgOf(ownCoverOf(slug))).replace(own, (whole, start: string, folder: string, file: string) => (folder === from ? `${start}${slug}/${file}` : whole)),
    copies: copies.filter(({ from }) => games.exists(from)),
  };
}
