/**
 * The site's own settings that Claude can edit: its texts, colors, tags and two lists of games. Each
 * is one JSON file the panel edits too, and nothing else of the site's code is reached from here.
 * An edit has to leave a file the site still builds with, so its rules are the ones the site's
 * build and the panel have. No Deno APIs, like server.ts.
 *
 * Which id is which file is also in the database, which is what saves them (claude_site_path).
 */
import { HERO, ORDER, TAGS } from './games.ts';

export interface Setting {
  path: string;
  /** What the panel calls it. */
  label: string;
  /** Where the panel edits it. */
  page: string;
  /** What Claude has to know to edit it. */
  how: string;
}

export const SITE: Record<string, Setting> = {
  info: {
    path: 'src/config/site.json',
    label: 'Site info',
    page: 'site?site',
    how: `The site's texts and links, by field. title and author are my name, skills is the job title under it, slogan is the line in the header, description is what search engines show for the homepage, and bio is what they show about me. about has the About page's columns, and an empty line between paragraphs is \\n\\n. roles has the pages /designer/, /developer/ and /writer/: the name of their filter (label), the page's title and its search result line (description). A role's label can't be a tag's name too, like Game Designer. Change what the fields say. None can be added or taken out, except in specialties and social.`,
  },
  colors: {
    path: 'src/config/theme.json',
    label: 'Colors',
    page: 'site?theme',
    how: 'The colors, each with its group, its label and a help that says where it shows. Only the value changes, to a CSS color like "#151515" or "rgb(0 0 0 / 0.5)". Text has to stay easy to read on what is behind it.',
  },
  tags: {
    path: TAGS,
    label: 'Tags',
    page: 'tags',
    how: "Every tag a game can have, by its id. The label is what the site shows, and changing it is how a tag is renamed. The id never changes. A new tag's id is its name in lowercase. icon is the free Font Awesome name of an icon, or a logo that's in the site already. A tag can only go once no game has it.",
  },
  order: { path: ORDER, label: 'Game order', page: 'games', how: "The games' addresses, in the order the site shows them. It always has every game, once. To move one, take its line out and put it back in the same call." },
  header: { path: HERO, label: 'Hero games', page: 'games?hero', how: "The games whose clips play behind my name in the header, by address. Only a game with a clip made for it can be here, and that's done in the site's repo." },
};

/** The picture behind the header. It's one of the settings too, and not a text (the database's claude_path). */
export const BACKGROUND = { id: 'background', path: 'src/assets/banner.webp', label: 'Header background', page: 'site?banner' };
/** What the panel calls a setting, and where it edits it. */
export const settingOf = (id: string): Pick<Setting, 'label' | 'page'> => (id === BACKGROUND.id ? BACKGROUND : SITE[id]!);

/** The CVs that people download from the site: which file each one is, by its role page or "general". */
export const CVS = 'src/config/cvs.json';
export function cvsOf(text: string | null): Map<string, string> {
  const listed = Object.entries(JSON.parse(text ?? '{}') as Record<string, string>);
  return new Map(listed.flatMap(([role, file]) => (/^\/[A-Za-z0-9_-]+\.pdf$/.test(file) ? [[role, `public${file}`] as const] : [])));
}

/** What the site says about its own content, as its last build left it (/editor-schema.json). Only what's used here. */
export interface Schema {
  categories: { id: string }[];
  tags: { id: string; category: string; locked?: string[] }[];
  reservedTagIds: string[];
  workSections: { id: string; label: string }[];
  roles: { id: string; label: string; tags?: string[] }[];
  limits: { summary: number };
}

/** What an edit is checked against. */
export interface SiteNow {
  schema: Schema | null;
  /** Every game's page, by address. */
  pages: Map<string, string>;
  /** The tags of a page, and the roles it marks as held alone. */
  tagsOf(page: string): { tags: string[]; sole: string[] };
  exists(path: string): boolean;
  /** The games with a clip made for the header. */
  heroReady: string[];
}

export interface Problems {
  /** Keeps it from being saved. */
  stop: string[];
  /** Worth telling the person. */
  look: string[];
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A value the theme can have. It ends up in the site's CSS, so nothing that could end a rule fits. */
const COLOR = /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|[a-z]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([\d\s.,%/a-z-]+\))$/i;

/** The fields one side has and the other doesn't, and the texts that aren't one, by their place. The two lists have rules of their own. */
function shapeProblems(before: Fields, after: Fields, at = ''): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
    const name = at + key;
    if (!(key in after)) return [`${name} can't be taken out.`];
    if (!(key in before)) return [`The site has no field called ${name}.`];
    const [was, is] = [before[key], after[key]];
    if (Array.isArray(was)) return Array.isArray(is) ? [] : [`${name} is a list.`];
    if (isFields(was)) return isFields(is) ? shapeProblems(was, is, `${name}.`) : [`${name} has fields of its own.`];
    return isText(is) || is === was ? [] : [`${name} is a text, and can't be empty.`];
  });
}

function infoProblems(before: Fields, after: Fields): Problems {
  const stop = shapeProblems(before, after);
  const { specialties, social, email, location } = after as { specialties?: unknown[]; social?: unknown[]; email?: unknown; location?: Fields };
  if (Array.isArray(specialties) && !specialties.every(isText)) stop.push('Each of the specialties is a text.');
  const links = Array.isArray(social) ? social : [];
  for (const link of links) {
    if (!isFields(link) || !['icon', 'label', 'url'].every((field) => isText(link[field])) || Object.keys(link).some((field) => !['icon', 'label', 'url', 'tip'].includes(field))) stop.push('Each of the social links has an icon, a label and a url, and can have a tip.');
    else if (!/^(?:https?:\/\/|mailto:)\S+$/.test(link.url as string)) stop.push(`This isn't a link: ${link.url as string}`);
  }
  if (typeof email === 'string' && !/^\S+@\S+\.\S+$/.test(email)) stop.push('email is an email address.');
  if (isText(location?.countryCode) && !/^[A-Z]{2}$/.test(location.countryCode)) stop.push('countryCode is two capital letters, like BR.');
  const icons = (list: unknown) => (Array.isArray(list) ? list.flatMap((link) => (isFields(link) && isText(link.icon) ? [link.icon] : [])) : []);
  const added = icons(social).filter((icon) => !icons(before.social).includes(icon));
  return { stop, look: added.map((icon) => `The icon "${icon}" has to be the name of a free one at fontawesome.com, or the site won't build. Make sure it is.`) };
}

function colorProblems(before: Fields, after: Fields): Problems {
  const values = (file: Fields) => (isFields(file.colors) ? file.colors : {}) as Record<string, Fields>;
  const without = (file: Fields) => ({ ...file, colors: Object.fromEntries(Object.entries(values(file)).map(([name, color]) => [name, isFields(color) ? { ...color, value: null } : color])) });
  if (!same(without(before), without(after))) return { stop: ['Only the value of a color can change.'], look: [] };
  return { stop: Object.entries(values(after)).flatMap(([name, { value }]) => (typeof value === 'string' && COLOR.test(value) ? [] : [`The value of ${name} isn't a color the site can use.`])), look: [] };
}

const TAG_FIELDS = ['category', 'label', 'icon', 'soleLabel', 'note'];
function tagProblems(before: Fields, after: Fields, { schema, pages, tagsOf, exists }: SiteNow): Problems {
  const stop: string[] = [];
  const look: string[] = [];
  const uses = [...pages].map(([slug, page]) => ({ slug, ...tagsOf(page) }));
  const using = (id: string) => uses.filter(({ tags }) => tags.includes(id)).map(({ slug }) => slug);
  const locked = new Map(schema?.tags.map((tag) => [tag.id, tag.locked]));
  const categories = schema?.categories.map(({ id }) => id) ?? Object.values(before).flatMap((tag) => (isFields(tag) && isText(tag.category) ? [tag.category] : []));
  const labels = new Map<string, string>();
  for (const [id, tag] of Object.entries(after)) {
    if (!isFields(tag) || !isText(tag.label) || Object.entries(tag).some(([field, value]) => !TAG_FIELDS.includes(field) || !isText(value))) {
      stop.push(`The tag "${id}" has a category and a label, and can have an icon, a soleLabel and a note. They're all texts.`);
      continue;
    }
    if (!categories.includes(tag.category as string)) stop.push(`The tag "${id}" has a category the site doesn't: ${String(tag.category)}. There are: ${[...new Set(categories)].join(', ')}.`);
    const label = tag.label.trim().toLowerCase();
    if (labels.has(label)) stop.push(`The tags "${labels.get(label)}" and "${id}" have the same label.`);
    labels.set(label, id);
    const was = before[id];
    if (!isFields(was)) {
      if (!/^[a-z0-9]+(?:[ &/.+#-]+[a-z0-9]+)*[+#]*$/.test(id)) stop.push(`"${id}" can't be a tag's id. Write its name in lowercase, without accents.`);
      if (schema?.reservedTagIds.includes(id)) stop.push(`"${id}" is the name of a filter the site has already.`);
    } else if (was.category !== tag.category) {
      const why = locked.get(id);
      if (why?.length) stop.push(`The tag "${id}" has to keep its category. ${why.join(' ')}`);
      const alone = uses.filter(({ sole }) => sole.includes(id)).map(({ slug }) => slug);
      if (tag.category !== 'role' && alone.length) stop.push(`"${id}" has to stay a role, since these games say I did it alone: ${alone.join(', ')}.`);
    }
    if (isText(tag.icon) && (!isFields(was) || was.icon !== tag.icon)) {
      if (!tag.icon.includes('.')) look.push(`The icon "${tag.icon}" has to be the name of a free one at fontawesome.com, or the site won't build. Make sure it is.`);
      else if (!exists(`src/assets/tags/${tag.icon}`)) stop.push(`The site has no logo called ${tag.icon}. A person adds one on the panel's Tags page.`);
    }
  }
  for (const id of Object.keys(before).filter((id) => !(id in after))) {
    const why = locked.get(id);
    const games = using(id);
    if (why?.length) stop.push(`The tag "${id}" can't go. ${why.join(' ')}`);
    if (games.length) stop.push(`These games have the tag "${id}": ${games.join(', ')}. Take it off them first.`);
  }
  return { stop, look };
}

function listProblems(id: string, list: unknown, { pages, heroReady }: SiteNow): Problems {
  const stop: string[] = [];
  if (!Array.isArray(list) || !list.every(isText)) return { stop: ["It has to be a list of the games' addresses."], look: [] };
  stop.push(...new Set(list.filter((slug, index) => list.indexOf(slug) !== index).map((slug) => `${slug} is in it twice.`)));
  stop.push(...list.filter((slug) => !pages.has(slug)).map((slug) => `There's no game called ${slug}.`));
  if (id === 'order') {
    stop.push(...[...pages.keys()].filter((slug) => !list.includes(slug)).map((slug) => `Every game has to be in it, and ${slug} isn't. To take a game off the site, delete it.`));
  } else {
    stop.push(...list.filter((slug) => pages.has(slug) && !heroReady.includes(slug)).map((slug) => `${slug} has no clip made for the header. These have: ${heroReady.join(', ')}.`));
    if (!list.length) stop.push('The header needs at least one game.');
  }
  return { stop, look: [] };
}

/** What's wrong with one of the settings after an edit. What was wrong before isn't the edit's to answer for. */
export function siteProblems(id: string, before: string, after: string, now: SiteNow): Problems {
  const old = problemsOf(id, before, before, now).stop;
  const { stop, look } = problemsOf(id, before, after, now);
  return { stop: stop.filter((problem) => !old.includes(problem)), look };
}

function problemsOf(id: string, before: string, after: string, now: SiteNow): Problems {
  let is: unknown;
  try {
    is = JSON.parse(after);
  } catch (problem) {
    return { stop: [`It isn't JSON anymore: ${(problem as Error).message}. Quotes inside of a text are \\", and a line break is \\n.`], look: [] };
  }
  const was = JSON.parse(before) as unknown;
  if (id === 'order' || id === 'header') return listProblems(id, is, now);
  if (!isFields(was) || !isFields(is)) return { stop: ['It has to stay a list of fields between { and }.'], look: [] };
  return id === 'info' ? infoProblems(was, is) : id === 'colors' ? colorProblems(was, is) : tagProblems(was, is, now);
}
