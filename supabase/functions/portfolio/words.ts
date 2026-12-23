/**
 * The words to avoid, looked for in the files a commit would put on GitHub. The lists are
 * private and the panel's code is public, so members send their text here and get back only
 * the words that are in it, as they wrote them. No Deno APIs, like logic.ts.
 */
import { gameOf, gamePagePath } from './logic.ts';

export interface WordLists {
  /** Names that never go out. */
  never: string[];
  companies: Company[];
}

/** A company with words that are left out of what's said about its games. */
export interface Company {
  name: string;
  /** Other ways a text names it, like its tag. */
  aliases: string[];
  words: string[];
}

/** A file as it would be committed. An upload has only its name to look at. */
export interface WordFile {
  path: string;
  content: string | null;
}

export interface FoundWord {
  path: string;
  /** The company that leaves the word out, which only asks for a look. Null for a private name, which stops the commit. */
  company: string | null;
  /** As the file has it, without the Markdown and the line breaks inside of it. */
  text: string;
  /** True when it's in the file's name, which is public too. */
  inName: boolean;
}

/** What can stand between two words of a name: spaces, a hyphen, Markdown's marks or a line break. */
const BETWEEN = '(?:[\\s*_~\\\\-]|<br\\s*/?>)';

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Finds a word or a phrase, not a part of a longer word. A name counts however it's put
 * together: "Moon Farm" is also "moon-farm", "**Moon** Farm" and "MoonFarm". The panel has
 * the same pattern in src/content/avoid.ts, to show where in the text each word is.
 */
export function wordPattern(word: string): RegExp {
  const parts = word.split(new RegExp(BETWEEN + '+')).filter(Boolean);
  if (!parts.length) return /(?!)/gu;
  // A letter can't go on in more letters, or a digit in more digits, but "moon-farm2" is still the name.
  const edge = (character: string) => (/\p{N}/u.test(character) ? '\\p{N}' : '\\p{L}');
  const inner = parts.map((part) => escape(part).replace(/['\u2019]/g, "['\u2019]")).join(BETWEEN + '*');
  return new RegExp(`(?<!${edge([...parts[0]][0])})${inner}(?!${edge([...parts.at(-1)!].at(-1)!)})`, 'giu');
}

const plain = (text: string) => text.replace(/(?:[\s*~\\]|<br\s*\/?>)+/gi, ' ');

/**
 * The listed words that are in the files, each once per file. Of its forms there, the answer
 * has the longest: looking for "Moon Farm" also finds "MoonFarm", and not the other way around.
 */
export function findWords(files: WordFile[], lists: WordLists): FoundWord[] {
  const never = lists.never.map(wordPattern);
  const companies = lists.companies.map(({ name, aliases, words }) => ({ name, called: [name, ...aliases].map(wordPattern), words: words.map(wordPattern) }));
  return files.flatMap(({ path, content }) => {
    const found: FoundWord[] = [];
    const look = (patterns: RegExp[], company: string | null, text: string, inName: boolean) => {
      for (const pattern of patterns) {
        const forms = (text.match(pattern) ?? []).map(plain);
        if (forms.length) found.push({ path, company, text: forms.reduce((longest, form) => (form.length > longest.length ? form : longest)), inName });
      }
    };
    look(never, null, path, true);
    if (content !== null) {
      look(never, null, content, false);
      const slug = gameOf(path);
      if (slug && path === gamePagePath(slug)) {
        for (const { name, called, words } of companies) if (called.some((pattern) => content.search(pattern) >= 0)) look(words, name, content, false);
      }
    }
    return found;
  });
}
