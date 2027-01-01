/**
 * What an edit has to pass before Claude's text is saved, and the edit in the shape the open
 * CV editors take it. No Deno APIs, like server.ts.
 *
 * Only what an edit adds counts. A problem that was there before is a person's to fix, and
 * never stops an edit somewhere else. The panel has the same rules, for what people type:
 * src/content/body.ts for a page's tags and src/cv/checks.ts for a CV.
 */
import { z } from 'zod';
import { wordPattern, type WordLists } from '../portfolio/words.ts';
import { emailProblems } from './email.ts';

export interface Edit {
  old_text: string;
  new_text: string;
  /** How many places it's in, to change all of them. One when it's left out. */
  expected_count?: number;
}

/** Said by the tools that edit a text. */
export const expected_count = z.int().min(1).optional().describe('Only to change every place old_text is in: how many there are. With another count, nothing is saved');
export const edit = z.object({ old_text: z.string().min(1).describe('Exact text that is there once, no longer than it has to be'), new_text: z.string(), expected_count });

export type Kind = 'cv' | 'layout' | 'post' | 'site';
/** What a text is to the checks. A cover letter, an email and a direct message are a "cv" everywhere else, and a letter has a page of its own or is only text. */
export type Form = Kind | 'letter' | 'text' | 'email' | 'dm';
/** The ones that are plain words, with no code in them. */
const isWords = (kind: Form) => kind === 'text' || kind === 'email' || kind === 'dm';
export const formOf = ({ kind, purpose, text_only }: { kind: Kind; purpose?: string | null; text_only?: boolean }): Form => (purpose === 'email' || purpose === 'dm' ? purpose : text_only ? 'text' : kind === 'cv' && purpose === 'letter' ? 'letter' : kind);

const lines = (text: string) => text.replace(/\r\n?/g, '\n');

/** A text with each edit applied in order. Refuses text that isn't there once, or as many times as the edit says. `outcome` ends the refusal. */
export function applyEdits(text: string, edits: Edit[], outcome = 'Nothing was proposed.'): string {
  return edits.reduce((now, { old_text, new_text, expected_count }, index) => {
    const parts = now.split(old_text);
    const count = parts.length - 1;
    if (count !== (expected_count ?? 1)) {
      const found = count === 0 ? "isn't in the text" : count === 1 ? 'is in the text once' : `is in the text ${count} times`;
      const rule = expected_count === undefined ? `It has to match exactly one place${count > 1 ? `, unless expected_count says ${count} to change all of them` : ''}.` : `expected_count says ${expected_count}.`;
      throw new Error(`Edit ${index + 1}: its old_text ${found}. ${rule} ${outcome}`);
    }
    return parts.join(new_text);
  }, text);
}

/** The same edits for a CV: the new text, and one CodeMirror change set for each (cv_push in the CVs migration). */
export function changeSets(text: string, edits: Edit[], outcome: string): { body: string; updates: unknown[] } {
  const updates: unknown[] = [];
  let body = text;
  for (const [index, edit] of edits.entries()) {
    const [old_text, new_text] = [lines(edit.old_text), lines(edit.new_text)];
    let next: string;
    try {
      next = applyEdits(body, [{ ...edit, old_text, new_text }], outcome);
    } catch (problem) {
      throw new Error((problem as Error).message.replace('Edit 1:', `Edit ${index + 1}:`));
    }
    // An edit that takes text out has no lines to put in. What stays is what's between the places.
    const replaced = [old_text.length, ...(new_text ? new_text.split('\n') : [])];
    updates.push(body.split(old_text).flatMap((stays, place) => [...(place ? [replaced] : []), ...(stays ? [stays.length] : [])]));
    body = next;
  }
  return { body, updates };
}

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
/** The items of `after` that `before` doesn't have as many of. */
const added = (before: string[], after: string[]) => {
  const left = [...before];
  return after.filter((item) => {
    const at = left.indexOf(item);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
};

/** Every place of the words in a text, as the text has them. */
const found = (text: string, words: string[]) => words.flatMap((word) => (text.match(wordPattern(word)) ?? []).map((form) => form.replace(/\s+/g, ' ')));

/** The parts of a text that are about a company: a CV's projects and jobs that name it, a letter's paragraphs and bullets, or a whole page that does. */
function aboutCompany(kind: Form, text: string, called: string[]): string {
  const names = called.map(wordPattern);
  const parts = kind === 'post' ? [text] : kind === 'letter' || isWords(kind) || kind === 'site' ? text.split('\n') : text.split(/^(?=#(?:project|job)\(|=+ )/m).filter((part) => /^#(project|job)\(/.test(part));
  return parts.filter((part) => names.some((name) => part.search(name) >= 0)).join('\n');
}

/** The words to avoid that a whole text has, private ones and those of the companies it names. */
export function wordsIn(kind: Form, text: string, lists: WordLists): string[] {
  const all = [...found(text, lists.never), ...lists.companies.flatMap(({ name, aliases, words }) => found(aboutCompany(kind, text, [name, ...aliases]), words))];
  return [...new Set(all.map((word) => `"${word}"`))];
}

/** What a page's tags have wrong: each on its own line, closed, and never inside of the wrong one. */
export function tagProblems(text: string): string[] {
  const problems: string[] = [];
  const open: string[] = [];
  const all = text.split('\n').map((line) => line.trim());
  all.forEach((line, index) => {
    if (!/<\/?(Work|Media)\b/.test(line)) return;
    const [, closes, tag] = /^<(\/?)(Work|Media)\b/.exec(line) ?? [];
    if (!tag || !line.endsWith('>') || count(line, /<\/?(?:Work|Media)\b/g) > 1) return problems.push(`Keep each tag whole, on a line of its own: ${line}`);
    if (closes) {
      if (open.pop() !== tag) problems.push(`${line} doesn't close the tag that's open there.`);
      if (all[index - 1] && !/^<(Work|Media)\b/.test(all[index - 1]!)) problems.push(`Leave an empty line before ${line}`);
      return;
    }
    if (tag === 'Work' ? open.length > 0 : open.includes('Media')) problems.push(`This can't go inside of another ${open.at(-1)}: ${line}`);
    if (tag === 'Work' && !/\ssection="[^"]+"/.test(line)) problems.push(`A Work tag says its section: ${line}`);
    if (tag === 'Media' && !/\s(image|video)="[^"]+"/.test(line)) problems.push(`A Media tag says its image or video: ${line}`);
    if (line.endsWith('/>')) return;
    open.push(tag);
    if (all[index + 1] && !/^<\/(Work|Media)>$/.test(all[index + 1]!)) problems.push(`Leave an empty line after ${line}`);
  });
  return [...problems, ...open.map((tag) => `A ${tag} tag never closes.`)];
}

/** What a page's fields, the lines between the ---, have wrong. Only the ones on one line, which all of the texts are. */
export function fieldProblems(text: string): string[] {
  const fields = /^---\n([\s\S]*?\n)---\n/.exec(text)?.[1];
  if (fields === undefined) return ['The page has to start with its fields, between two lines of ---.'];
  const names: string[] = [];
  return fields.split('\n').flatMap((line) => {
    const [, name, value] = /^([A-Za-z]\w*):(?:\s+(.*?))?\s*$/.exec(line) ?? [];
    if (!name) return /^\S/.test(line) && !/^[#\]}-]/.test(line) ? [`This isn't a field: ${line}`] : [];
    if (names.includes(name)) return [`The field ${name} is there twice.`];
    names.push(name);
    if (!value || /^[[{|>#']/.test(value)) return [];
    if (value.startsWith('"') ? !/^"(?:[^"\\]|\\.)*"(\s+#.*)?$/.test(value) : /: |\s#|:$|^[&*!%@`]/.test(value)) return [`Put the text of ${name} between double quotes, and write quotes inside of it as \\".`];
    return [];
  });
}

/** The brackets a CV's code leaves open or closes twice, which stop its page from being drawn. */
export function openBrackets(text: string): string {
  const code = text.replace(/\\[\s\S]|"(?:[^"\\\n]|\\.)*"|(?<!:)\/\/.*$/gm, '');
  const pairs = ['()', '[]', '{}'];
  const open: string[] = [];
  for (const [mark] of code.matchAll(/[()[\]{}]/g)) {
    if (open.length && pairs.includes(open.at(-1)! + mark)) open.pop();
    else open.push(mark);
  }
  return open.join('');
}

const dashesIn = (kind: Form, text: string) => count(text, kind === 'post' || kind === 'site' ? /[\u2013\u2014]|(?<=\s)--(?=\s)/g : /[\u2013\u2014]|(?<!-)---?(?!-)/g);

/** What a text still has wrong that an edit didn't add, for the person to know of. It never stops a save. */
export function olderProblems(kind: Form, before: string, after: string, lists: WordLists): string[] {
  const words = wordsIn(kind, before, lists).filter((word) => wordsIn(kind, after, lists).includes(word));
  return [...(words.length ? [`Words to avoid: ${words.join(', ')}.`] : []), ...(dashesIn(kind, before) && dashesIn(kind, after) ? ['A long dash.'] : [])];
}

/**
 * What's wrong with an edit. A problem in `stop` keeps it from being saved. One in `look` is
 * worth telling the person, who can have a reason for it. Whether the site builds with a page or a
 * setting is up to pages.ts and site.ts.
 */
export function checkEdit(kind: Form, before: string, after: string, lists: WordLists): { stop: string[]; look: string[] } {
  const stop: string[] = [];
  const look: string[] = [];
  for (const word of new Set(added(found(before, lists.never), found(after, lists.never)))) stop.push(`"${word}" has to stay private. Leave it out, and don't hint at it.`);
  if (dashesIn(kind, after) > dashesIn(kind, before)) stop.push('It adds a long dash. Rewrite the sentence without one.');
  if (kind === 'email' && (!before || !emailProblems(before).length)) stop.push(...emailProblems(after));
  if (kind !== 'post' && kind !== 'site' && !isWords(kind) && openBrackets(after) && !openBrackets(before)) stop.push(`A bracket doesn't pair up in the code: ${openBrackets(after)}`);

  for (const { name, aliases, words } of lists.companies) {
    const [was, is] = [before, after].map((text) => found(aboutCompany(kind, text, [name, ...aliases]), words));
    for (const word of new Set(added(was!, is!))) look.push(`The rules for ${name} leave "${word}" out. Say it another way, unless the person asked for that word.`);
  }
  return { stop, look };
}
