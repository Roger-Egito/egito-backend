/**
 * Which of the career files come with what. START.md says so, by task for `start` and by kind of
 * text for a reply, so changing what Claude reads takes a proposal and not a deploy. Each heading
 * is a task, and each bullet under it a path, or one section of a file as `path.md#Its heading`.
 * No Deno APIs, like server.ts.
 */
import type { Done } from './requests.ts';

export interface ContextFile {
  path: string;
  content: string;
  version: number;
}
/** Where the files come from. The ones that don't exist are left out. */
export interface Files {
  files(paths?: string[]): Promise<ContextFile[]>;
}

export const START_FILE = 'START.md';
export const TASKS = ['post', 'cv', 'site', 'job search', 'other'] as const;
export type Task = (typeof TASKS)[number];

/** The headings of START.md for changing one text, and the task for `start` that has all of its rules. */
const EDITING = {
  answer: ['editing an answer', 'job search'],
  cv: ['editing a cv', 'cv'],
  letter: ['editing a letter', 'cv'],
  email: ['editing an email', 'job search'],
  dm: ['editing a direct message', 'job search'],
  post: ['editing a page', 'post'],
  site: ['editing the site', 'site'],
} as const satisfies Record<string, readonly [string, Task]>;
export type Editing = keyof typeof EDITING;
export const editingOf = ({ kind, purpose }: Pick<Done, 'kind' | 'purpose'>): Editing => (kind === 'answer' || kind === 'post' ? kind : kind === 'cv' || kind === 'layout' ? (purpose && purpose !== 'cv' ? purpose : 'cv') : 'site');

interface Source {
  path: string;
  /** Null for the whole file. */
  section: string | null;
}

/** What START.md lists under some headings, once each. A whole file takes its sections in. */
export function listedUnder(startFile: string, headings: readonly string[]): Source[] {
  const lists = new Map<string, Source[]>();
  let heading = '';
  for (const line of startFile.split(/\r?\n/)) {
    const title = /^#+\s+(.+?)\s*$/.exec(line)?.[1];
    if (title) heading = title.toLowerCase();
    const [, path, section] = /^[-*]\s+`?([^`\s]+?\.md)(?:#([^`]+))?/.exec(line) ?? [];
    if (path) lists.set(heading, [...(lists.get(heading) ?? []), { path, section: section?.trim() ?? null }]);
  }
  const all = headings.flatMap((name) => lists.get(name) ?? []);
  return all.filter(({ path, section }, index) => all.findIndex((other) => other.path === path && other.section === section) === index && (section === null || !all.some((other) => other.path === path && other.section === null)));
}

/** The paths START.md lists for a task, the ones for every task first. */
export const startPaths = (startFile: string, task: Task) => [...new Set(listedUnder(startFile, ['always', task]).map(({ path }) => path))];

/** One section of a Markdown file with its heading, up to the next heading of its level, or null. */
export function sectionOf(content: string, name: string): string | null {
  const lines = content.split(/\r?\n/);
  const level = (line: string) => /^(#+)\s/.exec(line)?.[1]!.length ?? null;
  const from = lines.findIndex((line) => level(line) !== null && line.replace(/^#+\s+/, '').trim().toLowerCase() === name.toLowerCase());
  if (from < 0) return null;
  const rest = lines.slice(from + 1).findIndex((line) => (level(line) ?? Infinity) <= level(lines[from]!)!);
  return lines.slice(from, rest < 0 ? undefined : from + 1 + rest).join('\n').trim();
}

/**
 * Only the rules for changing these kinds of text. When START.md has no list for one, or lists something
 * that isn't there, it says to call `start`, so no rule goes missing without anyone hearing of it.
 */
export async function rulesFor(store: Files, kinds: Editing[]): Promise<string[]> {
  if (!kinds.length) return [];
  const [start] = await store.files([START_FILE]);
  const without = kinds.filter((kind) => !start || !listedUnder(start.content, [EDITING[kind][0]]).length);
  const sources = start ? listedUnder(start.content, kinds.map((kind) => EDITING[kind][0])) : [];
  const files = new Map((sources.length ? await store.files([...new Set(sources.map(({ path }) => path))]) : []).map((file) => [file.path, file.content]));
  const gone: string[] = [];
  const texts = sources.flatMap(({ path, section }) => {
    const file = files.get(path);
    const text = file === undefined ? null : section === null ? file.trim() : sectionOf(file, section);
    if (text !== null) return [`----- ${path}${section === null ? '' : ', one section'} -----\n${text}`];
    gone.push(section === null ? path : `${path}#${section}`);
    return [];
  });
  const tasks = [...new Set((gone.length ? kinds : without).map((kind) => EDITING[kind][1]))];
  return [
    ...(texts.length ? [`===== The rules for this =====\n${texts.join('\n\n')}`] : []),
    ...(gone.length ? [`${START_FILE} lists rules that aren't there: ${gone.join(', ')}. Tell Roger.`] : []),
    ...(tasks.length ? [`Not all of the rules are here. If you haven't yet in this conversation, call \`start\` with the task ${tasks.map((task) => `"${task}"`).join(' and ')} before you write.`] : []),
  ];
}
