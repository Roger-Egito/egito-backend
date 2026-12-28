/**
 * Whether what a job's CV, letter or answer says about my work is anywhere in what's known about
 * it: the numbers, the links and the names of games and jobs. It's a net for invented facts, and
 * only a reason to look, since a sentence can say a true thing in another way or be about the
 * company. No Deno APIs, like server.ts.
 */

const WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const COMMON = new Set(['about', 'after', 'also', 'been', 'both', 'each', 'from', 'have', 'into', 'more', 'most', 'other', 'over', 'since', 'than', 'that', 'their', 'them', 'then', 'there', 'they', 'this', 'what', 'when', 'where', 'which', 'while', 'with', 'would', 'your']);

const LINK = /(?:https?:\/\/|www\.)[^\s"'()[\]<>]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/** 2D, 5e and 2d10 aren't amounts. */
const NUMBER = new RegExp(`(?<![\\w.,#-])(?:[$€£]\\s?)?(\\d+(?:[.,]\\d+)*)(?![\\w]|[.,]\\d)|\\b(${WORDS.join('|')})\\b`, 'gi');

/** The words of a text without the code around them. */
const plain = (text: string) =>
  text
    .replace(/^#(?:import|let|set|show)\b.*$/gm, '')
    .replace(/\b\d+(?:\.\d+)?(?:pt|em|cm|mm|in|fr)\b/g, '')
    .replace(/\\(?=[#$@_*])/g, '');
const linkOf = (link: string) => link.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/.,:]+$/, '');
const numbersOf = (line: string) => [...line.replace(LINK, ' ').matchAll(NUMBER)].map(([, digits, word]) => (digits ? digits.replace(/,/g, '') : String(WORDS.indexOf(word!.toLowerCase()) + 2)));
/** The words that say what a line is about, cut so "game" and "games" are the same. */
const topics = (line: string) => new Set((line.toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter((word) => !COMMON.has(word)).map((word) => word.slice(0, 4)));

/** What a text claims that no source has, in words for whoever wrote it. */
export function unsourced(text: string, sources: string[]): string[] {
  const words = plain(text);
  const known = sources.map(plain).join('\n');
  const lower = known.toLowerCase().replace(/[*_`]/g, '');
  const found: string[] = [];

  const links = [...(words.match(LINK) ?? []), ...[...words.matchAll(/\bsite\("([^"]+)"\)/g)].map((match) => match[1]!)];
  for (const link of new Set(links)) if (!lower.includes(linkOf(link).replace(/_/g, ''))) found.push(`the link ${link}`);
  for (const [, name] of words.matchAll(/#(?:project|job|game)\(\s*"([^"]+)"/g)) if (!lower.includes(name!.toLowerCase().replace(/[*_`]/g, ''))) found.push(`the name "${name}"`);

  // A number counts as known when a source says it about something that's in the same sentence.
  const about = new Map<string, Set<string>[]>();
  for (const line of known.split('\n')) for (const number of numbersOf(line)) about.set(number, [...(about.get(number) ?? []), topics(line)]);
  for (const sentence of words.split(/\n|(?<=[.!?])\s+/)) {
    const said = topics(sentence);
    for (const number of new Set(numbersOf(sentence))) {
      if (about.get(number)?.some((source) => [...said].some((topic) => source.has(topic)))) continue;
      const short = sentence.trim();
      found.push(`the number ${number} in "${short.length > 120 ? `${short.slice(0, 120)}…` : short}"`);
    }
  }
  return [...new Set(found)];
}

const NOWHERE = 'Not in the main CVs or the career context, as far as a search can tell: ';
const shippedIn = (text: string) => text.match(/\bshipped\b/gi)?.length ?? 0;

/** What to look at in a job's text after a save: what the save added, and apart from it what the text said before. */
export function factNotes(before: string, text: string, sources: string[]): { added: string[]; older: string[] } {
  // What the text said already is no news, so it counts as a source here.
  const added = unsourced(text, [...sources, before]);
  const older = unsourced(text, sources).filter((claim) => !added.includes(claim));
  const isShipped = shippedIn(text) > shippedIn(before);
  return {
    added: [
      ...(added.length ? [`${NOWHERE}${added.join(', ')}. If it's about Roger, find it with \`search\` or take it out. If it's about the company, the job post has to say it.`] : []),
      ...(isShipped ? ['It says "shipped". That\'s only for what the public can get today.'] : []),
    ],
    older: [...(older.length ? [`${NOWHERE}${older.join(', ')}.`] : []), ...(!isShipped && shippedIn(text) ? ['It says "shipped", which is only for what the public can get today.'] : [])],
  };
}
