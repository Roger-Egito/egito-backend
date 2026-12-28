/**
 * What a request says when Claude worked on its text before: what was asked and answered then, and
 * what changed in the text since, so only that is looked at again. No Deno APIs, like server.ts.
 */
import type { OpenRequest } from './requests.ts';
import { quoted } from './texts.ts';

/** A text in its sentences and lines, which are what a change is told in. */
export const partsOf = (text: string) => text.split(/\n|(?<=[.!?]["')\]]*)[ \t]+/).map((part) => part.trim()).filter(Boolean);

/** What one text has and the other doesn't, in order: each sentence that's gone with a -, and each new one with a +. Empty when the words are the same. */
export function changesIn(before: string, after: string): string {
  const [a, b] = [partsOf(before), partsOf(after)];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let [endA, endB] = [a.length, b.length];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) [endA, endB] = [endA - 1, endB - 1];
  const [old, now] = [a.slice(start, endA), b.slice(start, endB)];
  // How many both have in common from each place to the end.
  const same = Array.from({ length: old.length + 1 }, () => new Uint32Array(now.length + 1));
  for (let i = old.length - 1; i >= 0; i--) for (let j = now.length - 1; j >= 0; j--) same[i]![j] = old[i] === now[j] ? same[i + 1]![j + 1]! + 1 : Math.max(same[i + 1]![j]!, same[i]![j + 1]!);
  const lines: string[] = [];
  let [i, j] = [0, 0];
  while (i < old.length || j < now.length) {
    if (i < old.length && j < now.length && old[i] === now[j]) [i, j] = [i + 1, j + 1];
    else if (j >= now.length || (i < old.length && same[i + 1]![j]! >= same[i]![j + 1]!)) lines.push(`- ${old[i++]}`);
    else lines.push(`+ ${now[j++]}`);
  }
  return lines.join('\n');
}

/** `textOf` gives a text as it is now, with what to call it. */
export function followUpText({ earlier, had = [] }: Pick<OpenRequest, 'earlier' | 'had'>, textOf: (kind: string, item: string) => { called: string; content: string } | undefined): string[] {
  const texts = had.flatMap(({ kind, item, content, is_saved, is_reverted }) => {
    const now = textOf(kind, item);
    if (!now) return [];
    const last = is_saved ? 'you last saved it' : 'you last read it';
    if (now.content === content) return [`Nobody changed ${now.called} since ${last}, so there's nothing in it to check again.`];
    const changes = changesIn(content, now.content);
    return [`What changed in ${now.called} since ${last}${is_reverted ? ', which someone reverted' : ''}${changes ? `. A - is what's gone, and a + what's new:\n${changes}` : ': only spaces and line breaks.'}`];
  });
  if (!earlier && !texts.length) return [];
  const who = earlier?.by ? `Claude, for ${earlier.by},` : 'you';
  return [
    ...(earlier ? [`This follows up on an earlier request about the same text. That one is over, so this is only to know what was said. ${earlier.by ?? 'The person'} had asked:\n${quoted(earlier.asked)}\n${earlier.answer ? `And ${who} answered (${earlier.outcome ?? 'done'}):\n${quoted(earlier.answer)}` : `And ${who} never finished it.`}`] : []),
    ...texts,
    ...(texts.length ? ['The rest of it was looked at already. So look only at what changed, and check facts only there, unless they ask for a full review.'] : []),
  ];
}
