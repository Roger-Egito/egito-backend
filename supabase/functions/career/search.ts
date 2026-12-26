/**
 * Searching everything the connector can read: the career context, the CVs and letters, the
 * layouts, the games' pages and the site's own texts. What couldn't be read is said, since a
 * search that quietly left something out reads as if it had nothing. No Deno APIs, like server.ts.
 */
export const WHERE = ['context', 'cv', 'layout', 'post', 'site'] as const;
export type Where = (typeof WHERE)[number];

/** A text to look in. `label` is how each of its lines starts, with the id that opens it. */
export interface Searched {
  in: Where;
  label: string;
  content: string;
}

export const NAMES: Record<Where, string> = {
  context: 'Career context, opened with read_files',
  cv: 'CVs and cover letters, opened with read_item and the kind "cv"',
  layout: 'Layouts, opened with read_item and the kind "layout"',
  post: 'Games\' pages, opened with read_item and the kind "post"',
  site: 'The site\'s own texts and settings, opened with read_item and the kind "site"',
};
const SHORT: Record<Where, string> = { context: 'the career context', cv: 'the CVs and letters', layout: 'the layouts', post: "the games' pages", site: "the site's own texts" };

/**
 * Every line with all the words, as "label:line: text". The label counts as part of the line, as
 * long as the line has one of them too. A label with all of them is said once, by itself.
 */
export function searchTexts(texts: Pick<Searched, 'label' | 'content'>[], query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return texts.flatMap(({ label, content }) => {
    const name = label.toLowerCase();
    const lines = content.split(/\r?\n/).flatMap((line, index) => {
      const lower = line.toLowerCase();
      return words.some((word) => lower.includes(word)) && words.every((word) => lower.includes(word) || name.includes(word)) ? [`${label}:${index + 1}: ${line.trim().slice(0, 300)}`] : [];
    });
    return words.length && words.every((word) => name.includes(word)) ? [label, ...lines] : lines;
  });
}

/** How many lines an answer has at most, shared between the kinds that have any. */
const MOST = 60;

/** The answer to a search. `missed` says why a kind couldn't be read. */
export function found(texts: Searched[], query: string, looked: readonly Where[], missed: Partial<Record<Where, string>>): string {
  const groups = looked.map((where) => ({ where, lines: searchTexts(texts.filter((text) => text.in === where), query) })).filter(({ lines }) => lines.length);
  const each = Math.floor(MOST / Math.max(1, groups.length));
  const read = looked.filter((where) => !(where in missed));
  const listed = (list: readonly Where[]) => list.map((where) => SHORT[where]).join(', ');
  return [
    ...groups.map(({ where, lines }) => `===== ${NAMES[where]} =====\n${lines.slice(0, each).join('\n')}${lines.length > each ? `\n${lines.length - each} more lines here. Add a word, or search only in "${where}".` : ''}`),
    ...(groups.length ? [] : ['No line has all of those words.']),
    `Searched: ${listed(read) || 'nothing'}.${WHERE.some((where) => !looked.includes(where)) ? ` Not searched, since you didn't ask: ${listed(WHERE.filter((where) => !looked.includes(where)))}.` : ''} Not searched: pictures, clips, PDFs and jobs.`,
    ...Object.entries(missed).map(([where, why]) => `Couldn't read ${SHORT[where as Where]}, so it may be there too: ${why}`),
  ].join('\n\n');
}
