/** Reading a form's questions for Claude. Every studio and question here is made up. */
import { afterEach, expect, test, vi } from 'vitest';
import { greenhouseJob, questionText, readForm } from '../supabase/functions/career/form.ts';

afterEach(() => vi.unstubAllGlobals());

const board = { system: 'greenhouse', slug: 'tidepool' };
test.each<[string, Parameters<typeof greenhouseJob>[0], ReturnType<typeof greenhouseJob>]>([
  ["Greenhouse's own page", { url: 'https://job-boards.greenhouse.io/tidepool/jobs/123?gh_src=x' }, { slug: 'tidepool', id: '123' }],
  ['a form shown inside another page', { url: 'https://boards.greenhouse.io/embed/job_app?for=tidepool&token=123' }, { slug: 'tidepool', id: '123' }],
  ["the studio's site, with its board known", { url: 'https://tidepool.test/jobs/1?gh_jid=123', board }, { slug: 'tidepool', id: '123' }],
  ["the studio's site, with nothing else known", { url: 'https://tidepool.test/jobs/1?gh_jid=123' }, null],
  ['a studio on another system', { url: 'https://tidepool.test/jobs/1?gh_jid=123', board: { system: 'lever', slug: 'tidepool' } }, null],
  ['an id that is no number', { url: 'https://tidepool.test/jobs/1?gh_jid=../x', board }, null],
  ['a board with no job', { url: 'https://job-boards.greenhouse.io/tidepool' }, null],
  ['no link at all', { url: null, board }, null],
])('finds the job in %s', (_, job, place) => {
  expect(greenhouseJob(job)).toEqual(place);
});

const field = (label: string, name: string, type: string, more: object = {}) => ({ label, description: null, required: false, fields: [{ name, type, values: [] }], ...more });
const job = { url: 'https://tidepool.test/jobs/1?gh_jid=123', board };

test('gives what the form asks in its order, without what the person has ready to copy', async () => {
  const fetched = vi.fn(async (_url: string) =>
    Response.json({
      questions: [
        field('First Name', 'first_name', 'input_text', { required: true }),
        { label: 'Resume/CV', description: null, required: true, fields: [{ name: 'resume', type: 'input_file' }, { name: 'resume_text', type: 'textarea' }] },
        field('Why us? ', 'question_1', 'textarea', { required: true, description: '<p>A few&nbsp;words.</p>' }),
        { label: 'Can you work here?', description: null, required: true, fields: [{ name: 'question_2', type: 'multi_value_single_select', values: [{ label: 'Yes' }, { label: 'No' }] }] },
        field('Where from', 'question_3', 'input_hidden'),
        field('Your sample', 'question_4', 'input_file'),
      ],
    }),
  );
  vi.stubGlobal('fetch', fetched);
  const form = (await readForm(job))!;
  expect(fetched.mock.calls[0]![0]).toBe('https://boards-api.greenhouse.io/v1/boards/tidepool/jobs/123?questions=true');
  expect(form.map(questionText)).toEqual(['- Why us?\n  (required, a longer text)\n  A few words.', '- Can you work here?\n  (required, one of "Yes", "No")', '- Your sample\n  (optional, a file, which the person attaches)']);
});

test('a long list of options is cut short', () => {
  const options = Array.from({ length: 60 }, (_, index) => `Land ${index}`);
  expect(questionText({ question: 'Country', about: '', is_required: false, type: 'one', options })).toMatch(/"Land 39", "and 20 more"\)$/);
});

test.each<[string, () => Promise<Response>]>([
  ['refuses', async () => new Response('', { status: 404 })],
  ['breaks', async () => Promise.reject(new Error('offline'))],
  ['says something else', async () => Response.json({})],
])('drafts go on without the form when Greenhouse %s', async (_, answer) => {
  vi.stubGlobal('fetch', answer);
  expect(await readForm(job)).toBeNull();
});
