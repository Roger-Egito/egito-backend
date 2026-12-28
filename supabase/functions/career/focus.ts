/**
 * A request as Claude reads it when it's about one answer to a job's form, or when the person wrote back
 * about some of its texts: their words, what was done, those texts as they are now and the rules for them. Everything else is only named, with
 * how to open it, so a small change doesn't load a whole application again.
 */
import { followUpText } from './followUp.ts';
import { answerText, isJob, type JobAnswer } from './jobs.ts';
import type { Done, Item, OpenRequest } from './requests.ts';
import { editingOf, type Files, rulesFor } from './rules.ts';
import { ENDING, filesText, holdsText, itemText, listed, nounOf, OPINION, pdfsText, proposedText, quoted, SAVING } from './texts.ts';
import { voiceText } from './voice.ts';

/** What `open_request` gives on top of that, when it's asked for. */
export const MORE = ['post', 'conversation', 'answers', 'form', 'library', 'applications', 'all'] as const;
export type More = (typeof MORE)[number];

/** The person's words since Claude's last answer, and that answer. */
export function lastWords(talk: OpenRequest['talk']): { asked: string[]; answer: OpenRequest['talk'][number] | null } {
  const at = talk.findLastIndex(({ outcome }) => outcome !== null);
  return { asked: talk.slice(at + 1).map(({ body }) => body), answer: talk[at] ?? null };
}

/** An edit of something says nothing more when it was made or edited here before. */
const onceEach = (done: Done[]) => done.filter((one, at) => one.action !== 'edit' || one.reverted_at !== null || !done.slice(0, at).some(({ item, action, reverted_at }) => item === one.item && reverted_at === null && (action === 'create' || action === 'edit')));

const CHANGED = "Someone changed this after you did, so it isn't yours anymore. Start from it as it is here, keep what they wrote, and never put an older text of yours back.";

export async function focusText(request: string, open: OpenRequest & { about: NonNullable<OpenRequest['about']> }, items: Item[], store: Files): Promise<string> {
  const { about, talk, done, left, holds, files, proposed, pdfs } = open;
  const { asked, answer } = lastWords(talk);
  const isOne = !!open.answer_id;
  const job = isJob(open) ? open : null;
  const isChanged = (id: string) => about.some(({ item, is_changed }) => item === id && is_changed);
  const answers: JobAnswer[] = job?.answers.filter(({ id }) => about.some(({ kind, item }) => kind === 'answer' && item === id)) ?? [];
  const kinds = [...new Set([...items.map(({ kind, purpose }) => editingOf({ kind, purpose })), ...(answers.length ? (['answer'] as const) : [])])];
  const others = {
    documents: [...(job?.documents ?? []), ...(job ? [] : [...new Map(done.filter(({ kind, action }) => kind !== 'answer' && kind !== 'media' && kind !== 'pdf' && action !== 'delete').map((one) => [one.item, { kind: one.kind, id: one.item, name: one.name, purpose: one.purpose }])).values()])].filter(({ id }) => !items.some((item) => item.id === id)),
    answers: job?.answers.filter(({ id }) => !answers.some((one) => one.id === id)) ?? [],
  };
  const tools = [...(answers.length ? ['`save_answers`'] : []), ...(items.length || !answers.length ? ['`save_edit`'] : [])].join(' and ');
  return [
    `This is ${job ? `about the application for ${job.job.title} at ${job.job.company}` : 'a request from the admin panel'}. Its id is ${request}, which every tool here takes. ${isOne ? 'It\'s about one answer to its form, and can only save that one. ' : ''}${asked.length ? 'You worked on it before, and the person wrote back. ' : ''}This is all you need for that, so don't load the rest unless their words call for it.`,
    `${asked.length ? 'What they say now' : 'What they ask for'}:\n${quoted(asked.length ? asked.join('\n\n') : open.instructions)}`,
    ...(answer ? [`What you had answered them (${answer.outcome}):\n${quoted(answer.body)}`] : []),
    ...followUpText(open, (_, id) => {
      const [text, one] = [items.find((item) => item.id === id), answers.find((item) => item.id === id)];
      return text && text.content !== null ? { called: `${nounOf(text)} "${text.name}"`, content: text.content } : one && { called: `the answer to "${one.question}"`, content: one.answer };
    }),
    ...voiceText(open),
    ...(done.length ? [`What was done for this request so far, which stays:\n${listed(onceEach(done))}`] : []),
    ...(left ? [`What was left to do at the last save:\n${quoted(left)}`] : []),
    ...holdsText(holds),
    ...(proposed.length ? [proposedText(proposed)] : []),
    ...pdfsText(pdfs),
    `Do only that, with ${tools}. ${OPINION} Change only the words that it takes, and leave the rest of the text as it is. Never add a fact, a number or a name that isn't in these texts, in the person's words or in the career files: \`search\` finds one there, and if it's nowhere, ask. ${SAVING} ${ENDING}`,
    ...(await rulesFor(store, kinds)),
    ...items.map((item) => `===== ${nounOf(item).replace(/^t/, 'T')} "${item.name}" =====\n${[...(isChanged(item.id) ? [CHANGED] : []), itemText(item, { withLayout: false })].join('\n\n')}`),
    ...(answers.length ? [`===== ${answers.length === 1 ? 'The answer' : 'The answers'} =====\n${answers.map((one) => [...(isChanged(one.id) ? [CHANGED] : []), answerText(one)].join('\n')).join('\n')}`] : []),
    ...(files.length ? [filesText(job || open.kind === null || open.kind === 'job' ? 'cv' : open.kind, files)] : []),
    [
      'What else there is, to open only if their words need it:',
      ...others.documents.map((item) => `- ${nounOf(item)} "${item.name}": \`read_item\` with the kind "${item.kind}" and the id ${item.id}`),
      ...(others.answers.length ? [`- the other answers, to ${others.answers.map(({ question }) => `"${question.length > 60 ? `${question.slice(0, 60)}…` : question}"`).join(', ')}: \`open_request\` with more: ["answers"]`] : []),
      ...(items.some(({ layout }) => layout) ? ['- its layout: `read_item` shows a CV or a letter with it'] : []),
      ...(asked.length ? ['- the first request and the whole conversation: `open_request` with more: ["conversation"]'] : []),
      ...(job ? ['- the job post: `open_request` with more: ["post"]', "- the form's own questions: more: [\"form\"]", '- the main CVs, letters and layouts: more: ["library"]', '- earlier applications: more: ["applications"]'] : []),
      ...(isOne ? [] : ['- all of it at once: more: ["all"]']),
      '- a career file: `search` finds a fact, and `read_files` opens the file',
    ].join('\n'),
  ].join('\n\n');
}
