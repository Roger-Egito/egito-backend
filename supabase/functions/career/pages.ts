/**
 * Whether the site can build a game's page: its fields, the tags it names, its sections and
 * pictures, and its write-up as real MDX. The same rules as the panel's editor and the site's own
 * build, checked before a save, so a broken page never gets as far as the build. No Deno APIs,
 * like server.ts.
 *
 * MDX is code: what's in braces, an import or any other tag would run when the site is built. So a
 * page only has text, links, pictures and the site's own two tags. The page is only read here and
 * never run.
 */
import { fieldProblems, tagProblems } from './edits.ts';
import { fieldOf, fieldText, GAMES } from './games.ts';
import type { Schema } from './site.ts';

export interface PageNow {
  schema: Schema | null;
  /** The site's tags, by id. */
  tags: Record<string, { category?: string }>;
  exists(path: string): boolean;
}

/** The texts of a list, on one line, over several, or one on each. */
export function listOf(page: string, field: string): string[] {
  const text = fieldText(page, field).trim();
  if (!text.startsWith('[')) return [...text.matchAll(/^\s*-\s+(.+?)\s*$/gm)].map(([, item]) => item!.replace(/^(["'])(.*)\1$/, '$2'));
  return [...text.slice(1).matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s,\]"'][^,\]\n]*)/g)].map(([, double, single, bare]) => double ?? single ?? bare!.trim());
}
export const tagsOf = (page: string) => ({ tags: listOf(page, 'tags'), sole: listOf(page, 'sole') });

const SIDES = ['left', 'right', 'center'];
const LINKS = ['urlSteam', 'urlItchIo', 'urlGooglePlay', 'video'];
/** Fields the site writes out as HTML, for their line breaks. */
const WITH_BREAKS = ['title', 'description', 'gameDescription'];

function valueProblems(page: string, { schema, tags: known }: PageNow): string[] {
  const { tags, sole } = tagsOf(page);
  const summary = fieldOf(page, 'summary');
  const highlight = fieldOf(page, 'highlight');
  const unknown = tags.filter((tag) => !(tag in known));
  return [
    ...(fieldOf(page, 'title').trim() ? [] : ['The page needs a title.']),
    ...(unknown.length ? [`The site has no tag called ${unknown.map((tag) => `"${tag}"`).join(', ')}.`] : []),
    ...sole.flatMap((tag) => (!tags.includes(tag) ? [`"${tag}" is in sole and not in tags.`] : tag in known && known[tag]!.category !== undefined && known[tag]!.category !== 'role' ? [`"${tag}" is in sole and isn't a role.`] : [])),
    ...(schema && summary.length > schema.limits.summary ? [`summary has ${summary.length} characters, and the most is ${schema.limits.summary}.`] : []),
    ...(highlight && !/^#[0-9a-f]{6}$/i.test(highlight) ? ['highlight is a color like "#75cdff".'] : []),
    ...WITH_BREAKS.filter((field) => fieldText(page, field).replace(/<br\s*\/?>/gi, '').includes('<')).map((field) => `The only tag ${field} can have is <br>.`),
    ...LINKS.filter((field) => fieldText(page, field).trim() && !/https?:\/\//.test(fieldText(page, field))).map((field) => `${field} has to be a link.`),
  ];
}

/** A tag's attributes, however their texts are quoted. */
const valuesOf = (tag: string) => new Map([...tag.matchAll(/([A-Za-z]+)=(?:"([^"]*)"|'([^']*)'|\{"((?:[^"\\]|\\.)*)"\})/g)].map(([, name, double, single, braced]) => [name!, double ?? single ?? braced!]));

/** What the tags of a write-up say: their attributes, and the files they show. */
function attributeProblems(body: string, { schema, exists }: PageNow): string[] {
  return body.split('\n').flatMap((raw) => {
    const line = raw.trim();
    const tag = /^<(Work|Media)\b/.exec(line)?.[1];
    if (!tag) return [];
    const values = valuesOf(line);
    if (tag === 'Work') {
      const section = values.get('section');
      return section !== undefined && schema && !schema.workSections.some(({ id }) => id === section) ? [`There's no section called "${section}". There are: ${schema.workSections.map(({ id }) => id).join(', ')}.`] : [];
    }
    const path = values.get('image') ?? values.get('video');
    const side = values.get('side');
    return [
      ...(values.has('image') && values.has('video') ? [`A Media tag has an image or a video, not both: ${line}`] : []),
      ...(path !== undefined && !exists(`${GAMES}/${path}`) ? [`There's no file at ${path}. list_items with the kind "media" has the ones there are.`] : []),
      ...(side !== undefined && !SIDES.includes(side) ? [`side is left, right or center, not "${side}".`] : []),
    ];
  });
}

interface Node {
  type: string;
  name?: string | null;
  value?: unknown;
  url?: string;
  children?: Node[];
  attributes?: { type: string; name?: string; value?: unknown }[];
}
const TAGS = ['Work', 'Media', 'br'];

/** What in a write-up is code, which the build would run. */
function codeIn(tree: Node): string[] {
  const found: string[] = [];
  const walk = (node: Node) => {
    if (node.type === 'mdxjsEsm') found.push('A page has no import or export.');
    if (/^mdx(?:Flow|Text)Expression$/.test(node.type) && !/^\s*(?:\/\*[\s\S]*\*\/\s*)?$/.test(String(node.value))) found.push(`A page has no code, and this between braces would run as code: {${String(node.value)}}. For a brace as text, write \\{.`);
    if (/^mdxJsx(?:Flow|Text)Element$/.test(node.type)) {
      if (!TAGS.includes(node.name ?? '')) found.push(`The only tags a page has are <Work>, <Media> and <br />, not <${node.name ?? ''}>.`);
      for (const { type, name, value } of node.attributes ?? []) {
        const code = typeof value === 'object' && value !== null ? String((value as { value?: unknown }).value) : null;
        if (type !== 'mdxJsxAttribute' || (code !== null && !/^\s*"(?:[^"\\]|\\.)*"\s*$/.test(code))) found.push(`${name ?? 'What a tag says'} has to be a text between quotes.`);
      }
    }
    if (node.url !== undefined && /^\s*(?:javascript|data|vbscript):/i.test(node.url)) found.push(`This isn't a link a page can have: ${node.url}`);
    node.children?.forEach(walk);
  };
  walk(tree);
  return found;
}

/** Whether the write-up is MDX the site can build, and has no code. */
async function mdxProblems(page: string): Promise<{ broken: string | null; code: string[] }> {
  // The fields are lines too, so a place in the text is the one read_item shows.
  const body = page.replace(/^---\n[\s\S]*?\n---(?=\n)/, (fields) => fields.replace(/[^\n]/g, ''));
  let code: string[] = [];
  // Only once there's a page to check, so no other tool waits for it to load.
  const { compile } = await import('@mdx-js/mdx');
  try {
    await compile(body, { remarkPlugins: [() => (tree: unknown) => void (code = codeIn(tree as Node))] });
  } catch (problem) {
    const { reason, line } = problem as { reason?: string; line?: number };
    return { broken: `The write-up isn't MDX the site can build${line ? `. Line ${line}` : ''}: ${reason ?? (problem as Error).message}`, code };
  }
  return { broken: null, code };
}

const bodyOf = (page: string) => /^---\n[\s\S]*?\n---\n([\s\S]*)$/.exec(page)?.[1] ?? page;

/** What an edit adds, counting how many times each thing was there. */
const added = (before: string[], after: string[]) => {
  const left = [...before];
  return [...new Set(after.filter((item) => {
    const at = left.indexOf(item);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  }))];
};

export interface PageCheck {
  /** What the edit breaks, which keeps it from being saved. */
  stop: string[];
  /** What the page still needs before the site can build it, whoever left it that way. */
  left: string[];
}

/** What's wrong with a page after an edit. An empty `before` is for a new one. */
export async function checkPage(before: string, after: string, now: PageNow): Promise<PageCheck> {
  const all = (page: string) => (page ? [...fieldProblems(page), ...tagProblems(page), ...valueProblems(page, now), ...attributeProblems(bodyOf(page), now)] : []);
  const [was, is] = [all(before), all(after)];
  const mdx = await mdxProblems(after);
  const old = before && (mdx.broken || mdx.code.length) ? await mdxProblems(before) : { broken: null, code: [] };
  // A tag that never closes is said in the panel's own words, and MDX would only say it again.
  const broken = mdx.broken !== null && old.broken === null ? [mdx.broken] : [];
  const stop = added(was, is);
  const sections = [...after.matchAll(/^\s*<Work\b.*>/gm)].map(([tag]) => valuesOf(tag).get('section'));
  const { tags } = tagsOf(after);
  return {
    stop: [...(stop.length ? stop : broken), ...added(old.code, mdx.code)],
    left: [
      ...is.filter((problem) => !stop.includes(problem)),
      ...(mdx.broken !== null && old.broken !== null ? [mdx.broken] : []),
      ...(now.schema?.roles ?? []).filter(({ id, tags: puts }) => puts?.some((tag) => tags.includes(tag)) && !sections.includes(id)).map(({ id }) => `Its tags put it on /${id}/, so it needs a <Work section="${id}"> section.`),
      ...[...bodyOf(after).matchAll(/^\s*<Media\b.*>/gm)].filter(([tag]) => !valuesOf(tag).get('alt')?.trim()).map(([tag]) => `This picture needs an alt, for people who use screen readers: ${tag.trim()}`),
    ],
  };
}
