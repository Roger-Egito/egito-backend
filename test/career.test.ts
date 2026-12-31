/**
 * The career connector, spoken to the way Claude does (MCP over HTTP), with the database's own
 * rules behind it: every call runs as an app connected to someone's account.
 */
import type { PGlite } from '@electric-sql/pglite';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { beforeAll, describe, expect, test } from 'vitest';
import { applyEdits } from '../supabase/functions/career/edits.ts';
import { careerServer, INSTRUCTIONS, type FileComment, type Proposal, type Store } from '../supabase/functions/career/server.ts';
import { type ContextFile, rulesFor, sectionOf, startPaths, TASKS } from '../supabase/functions/career/rules.ts';
import { searchTexts } from '../supabase/functions/career/search.ts';
import { freshDb } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';
const ADMIN = '00000000-0000-0000-0000-00000000000b';
const EDITOR = '00000000-0000-0000-0000-00000000000d';

const START = `# What to read first

## Always
- Rules.md

## Post
- site/POSTS.md

## Job search
- \`Rules.md\` again, which is only sent once
- gone.md
`;

let db: PGlite;

async function as<T>(user: string, sql: string, params: unknown[] = [], app = true) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)`, [user, JSON.stringify({ sub: user, ...(app ? { client_id: 'claude' } : {}) })]);
  await db.exec('set role authenticated');
  try {
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec('reset role');
  }
}

/** What store.ts asks the Data API for, as SQL. The requests from the panel have a test of their own (claude.test.ts). */
const store = (user: string): Pick<Store, 'paths' | 'files' | 'waiting' | 'proposals' | 'propose' | 'withdraw' | 'toLearn' | 'reasons' | 'comments'> => ({
  paths: async () => (await as<{ path: string }>(user, 'select path from public.context_files order by path')).map((row) => row.path),
  files: (paths) => as<ContextFile>(user, 'select path, content, version from public.context_files where $1::text[] is null or path = any($1) order by path', [paths ?? null]),
  waiting: (paths) => as<Proposal>(user, `select * from public.context_proposals where status = 'pending' and path = any($1)`, [paths]),
  proposals: async (limit) => (await as<Proposal & { updated_at: unknown }>(user, 'select * from public.context_proposals order by updated_at desc limit $1', [limit])).map((row) => ({ ...row, updated_at: new Date(row.updated_at as string).toISOString() })),
  propose: async (p) => void (await as(user, 'select public.context_propose($1, $2, $3, $4, $5)', [p.path, p.version, p.content, p.why, p.waitingRevision])),
  withdraw: async (id) => void (await as(user, 'select public.context_withdraw($1)', [id])),
  reasons: async () => (await as<{ r: [] }>(user, 'select public.claude_reasons() as r'))[0]!.r,
  comments: (paths) => as<FileComment>(user, 'select * from public.context_notes where path = any($1) and not done order by created_at', [paths]),
  toLearn: async () => (await as<{ r: [] }>(user, 'select public.claude_to_learn() as r'))[0]!.r,
});

/** One MCP request, as Claude sends it. */
async function mcp(user: string, method: string, params: object) {
  const response = await createMcpHandler(() => careerServer(store(user) as Store)).fetch(
    new Request('https://project.supabase.co/functions/v1/career', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  const text = await response.text();
  return JSON.parse(/^data: (.+)$/m.exec(text)?.[1] ?? text).result;
}
const call = async (user: string, name: string, args: object = {}) => {
  const result = await mcp(user, 'tools/call', { name, arguments: args });
  return { failed: result.isError === true, text: result.content[0].text as string };
};
const approveAll = async () => {
  for (const { id, revision } of await as<{ id: string; revision: number }>(OWNER, `select id, revision from public.context_proposals where status = 'pending'`)) {
    for (const step of ['approve', 'go_live', 'publish']) await as(OWNER, `select public.context_${step}($1, $2)`, [id, revision], false);
  }
};

beforeAll(async () => {
  db = await freshDb();
  for (const [id, role] of [[OWNER, 'owner'], [ADMIN, 'admin'], [EDITOR, 'editor']]) {
    await db.query('insert into auth.users (id) values ($1)', [id]);
    await db.query('insert into public.portfolio_members (user_id, role) values ($1, $2)', [id, role]);
  }
  for (const [path, content] of [['START.md', START], ['Rules.md', 'Be honest.'], ['site/POSTS.md', 'Keep it short.'], ['projects/game.md', 'Made in 2024.\nMade with Unity.']]) {
    await call(OWNER, 'propose_file', { path, version: 0, content, why: 'First upload' });
  }
  await approveAll();
});

describe('what Claude knows before anyone asks', () => {
  test('the instructions arrive with the connection, whole', async () => {
    const result = await mcp(ADMIN, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    expect(result.instructions).toBe(INSTRUCTIONS);
    expect(INSTRUCTIONS.length).toBeLessThan(2048);
  });

  test('every tool says whether it only reads', async () => {
    const { tools } = await mcp(ADMIN, 'tools/list', {});
    const reads = Object.fromEntries(tools.map((tool: { name: string; annotations: { readOnlyHint: boolean } }) => [tool.name, tool.annotations.readOnlyHint]));
    expect(reads).toEqual({ list_items: true, read_item: true, create_item: false, duplicate_item: false, rename_item: false, edit_details: false, delete_item: false, answer_comment: false, finish_request: false, start_request: false, open_request: false, open_attachment: true, save_edit: false, start: true, read_files: true, search: true, list_proposals: true, propose_edit: false, propose_file: false, withdraw_proposal: false, list_jobs: true, unrated_jobs: true, rate_jobs: false, open_application: true, save_messages: false, open_job: false, save_fit: false, past_answers: true, save_answers: false, set_header_background: false, put_cv_on_site: false, find_jobs: true, add_job: false, edit_job: false, change_job_status: false, compare_drafts: true, finish_lessons: false });
  });
});

describe('reading', () => {
  test("start gives the task's files and the list of all of them", async () => {
    const { text } = await call(ADMIN, 'start', { task: 'post' });
    expect(text).toContain('===== Rules.md (version 1) =====\nBe honest.');
    expect(text).toContain('Keep it short.');
    expect(text).not.toContain('Made in 2024');
    // What came whole isn't named again.
    expect(text).toMatch(/The other files[^\n]*=====\n- in no folder: START\.md\n- projects\/: game\.md\n\n/);
    // What has nothing to do with the task isn't there.
    expect(text).not.toContain('`rate_jobs`');
    expect((await call(ADMIN, 'start', { task: 'job search' })).text).not.toContain('Pictures and clips');
  });

  test('start says what can be changed and how to go on, by task', async () => {
    const next = async (task: string) => (await call(ADMIN, 'start', { task })).text.split('===== What to do next =====\n')[1]!;
    for (const task of ['post', 'cv']) expect(await next(task)).toMatch(/`read_files`[^]*`open_request`[^]*`start_request`[^]*`list_items`[^]*`save_edit`[^]*`finish_request`/);
    expect(await next('job search')).toMatch(/`list_jobs` has the ones the person picked, then `open_job`/);
    expect(await next('site')).toMatch(/the kind "site"[^]*the kind "media"[^]*only once a person publishes it/);
    expect(await next('other')).toContain('call `start` again');
    // Every tool it names is there.
    const { tools } = await mcp(ADMIN, 'tools/list', {});
    const names = [...tools.map((tool: { name: string }) => tool.name)];
    for (const task of TASKS) {
      const { text } = await call(ADMIN, 'start', { task });
      expect(text).toContain("You can't approve or publish anything. People do that on the panel's Changes page");
      for (const [, name] of text.split('===== What you can change =====')[1]!.matchAll(/`(\w+)`/g)) expect(names).toContain(name);
    }
  });

  test("start works for a task START.md doesn't have yet", async () => {
    const { failed, text } = await call(ADMIN, 'start', { task: 'site' });
    expect(failed).toBe(false);
    expect(text).toContain('Be honest.');
    expect(startPaths(`${START}\n## Site\n\n- site/POSTS.md\n`, 'site')).toEqual(['Rules.md', 'site/POSTS.md']);
  });

  test("start says when START.md lists a file that isn't there", async () => {
    expect((await call(ADMIN, 'start', { task: 'job search' })).text).toContain("lists files that don't exist: gone.md");
  });

  test('START.md is read by heading, each path once', () => {
    expect(startPaths(START, 'post')).toEqual(['Rules.md', 'site/POSTS.md']);
    expect(startPaths(START, 'job search')).toEqual(['Rules.md', 'gone.md']);
    expect(startPaths(START.replaceAll('\n', '\r\n'), 'other')).toEqual(['Rules.md']);
  });

  test('START.md can list one section of a file, which a reply reads alone', async () => {
    const rules = '# Rules\n\nAll of them.\n\n## Answers\n\nBe short.\n\n### Long ones\n\nTwo lines.\n\n## Letters\n\nOne page.\n';
    expect(sectionOf(rules, 'answers')).toBe('## Answers\n\nBe short.\n\n### Long ones\n\nTwo lines.');
    expect(sectionOf(rules, 'Letters')).toBe('## Letters\n\nOne page.');
    expect(sectionOf(rules, 'Gone')).toBeNull();

    const start = '## Editing an answer\n- `a/RULES.md#Answers`\n- a/VOICE.md\n\n## Editing a letter\n- a/VOICE.md\n- `a/VOICE.md#Tone`\n- `a/RULES.md#Letters`\n';
    const all: Record<string, string> = { 'START.md': start, 'a/RULES.md': rules, 'a/VOICE.md': 'Plain.' };
    const files = { files: async (paths?: string[]) => (paths ?? Object.keys(all)).flatMap((path) => (path in all ? [{ path, content: all[path]!, version: 1 }] : [])) };
    const text = (await rulesFor(files, ['answer', 'letter'])).join('\n');
    for (const part of ['Be short.', 'One page.', 'Plain.']) expect(text.split(part)).toHaveLength(2);
    expect(text).not.toContain('All of them.');
    expect(text).not.toContain('call `start`');
    // Nothing for a page, so the rules come from start.
    expect((await rulesFor(files, ['post'])).join()).toContain('call `start` with the task "post"');
    all['a/RULES.md'] = '# Rules\n';
    expect((await rulesFor(files, ['answer'])).join()).toMatch(/aren't there: a\/RULES\.md#Answers[^]*`start` with the task "job search"/);
  });

  test('read_files says which paths are missing, and search finds lines', async () => {
    const { text } = await call(ADMIN, 'read_files', { paths: ['projects/game.md', 'nope.md'] });
    expect(text).toContain('Made with Unity.');
    expect(text).toContain('No such file: nope.md');
    expect((await call(ADMIN, 'search', { query: 'unity made', only: ['context'] })).text).toMatch(/^===== Career context, opened with read_files =====\nprojects\/game\.md:2: Made with Unity\.\n\nSearched: the career context\. Not searched, since you didn't ask: the CVs/);
    expect(searchTexts([{ label: 'a.md', content: 'x' }], 'a.md x')).toEqual(['a.md:1: x']);
  });

  test("someone who isn't an Admin gets no file and no hint of one", async () => {
    expect((await call(EDITOR, 'start', { task: 'cv' })).text).toMatch(/no files for this account/);
    expect((await call(EDITOR, 'read_files', { paths: ['Rules.md'] })).text).toMatch(/^No such file/);
    expect((await call(EDITOR, 'search', { query: 'honest', only: ['context'] })).text).toMatch(/^No line/);
    expect(await call(EDITOR, 'propose_file', { path: 'x.md', version: 0, content: 'x', why: 'Because' })).toMatchObject({ failed: true, text: expect.stringContaining('Only an Admin') });
  });
});

describe('proposing', () => {
  test('an edit waits for the Owner, builds up, and then is the file', async () => {
    const edit = (user: string, waiting_revision: number, old_text: string, new_text: string) =>
      call(user, 'propose_edit', { path: 'projects/game.md', version: 1, waiting_revision, edits: [{ old_text, new_text }], why: `${old_text} was wrong` });
    expect((await edit(ADMIN, 0, '2024', '2025')).text).toMatch(/until Roger publishes/);
    const { text } = await call(OWNER, 'read_files', { paths: ['projects/game.md'] });
    expect(text).toContain('(version 1) =====\nMade in 2024.');
    expect(text).toContain('waiting_revision 1): 2024 was wrong');

    expect(await edit(OWNER, 0, 'Unity', 'Godot')).toMatchObject({ failed: true, text: expect.stringContaining('Read the file again') });
    expect((await edit(OWNER, 1, 'Unity', 'Godot')).failed).toBe(false);
    await approveAll();
    expect((await call(ADMIN, 'read_files', { paths: ['projects/game.md'] })).text).toBe('===== projects/game.md (version 2) =====\nMade in 2025.\nMade with Godot.');
  });

  test("an edit that doesn't match one place proposes nothing", async () => {
    const edits = [{ old_text: 'Made', new_text: 'Built' }];
    expect(await call(ADMIN, 'propose_edit', { path: 'projects/game.md', version: 2, edits, why: 'Because' })).toMatchObject({ failed: true, text: expect.stringContaining('2 times') });
    expect(() => applyEdits('a b', [{ old_text: 'c', new_text: 'd' }])).toThrow(/isn't in the text/);
    expect(applyEdits('a b', [{ old_text: 'a', new_text: '$& c' }, { old_text: 'c', new_text: 'd' }])).toBe('$& d b');
  });

  test('a proposal sent back says so, with the note, until it is edited', async () => {
    await call(ADMIN, 'propose_file', { path: 'sent.md', version: 0, content: 'x', why: 'A new file' });
    const [{ id }] = await as<{ id: string }>(OWNER, `select id from public.context_proposals where path = 'sent.md'`);
    await as(OWNER, `select public.context_send_back($1, 1, 'Shorter')`, [id], false);
    const said = 'Roger sent this back to be changed: Shorter';
    expect((await call(ADMIN, 'read_files', { paths: ['sent.md'] })).text).toContain(said);
    expect((await call(ADMIN, 'list_proposals')).text).toContain(said);
    await call(ADMIN, 'propose_file', { path: 'sent.md', version: 0, waiting_revision: 1, content: 'y', why: 'Shorter now' });
    expect((await call(ADMIN, 'read_files', { paths: ['sent.md'] })).text).not.toContain('sent this back');
    await call(ADMIN, 'withdraw_proposal', { id });
  });

  test('a declined proposal comes back with the answer, and a waiting one can be withdrawn', async () => {
    await call(ADMIN, 'propose_file', { path: 'new.md', version: 0, content: 'x', why: 'A new file' });
    expect((await call(ADMIN, 'read_files', { paths: ['new.md'] })).text).toContain('(not published yet)');
    const [{ id }] = await as<{ id: string }>(OWNER, `select id from public.context_proposals where path = 'new.md'`);
    await as(OWNER, `select public.context_decline($1, 1, 'Not needed')`, [id], false);
    expect((await call(ADMIN, 'list_proposals')).text).toMatch(/^declined \| new\.md .+\n {2}A new file\n {2}Roger: Not needed/);

    await call(ADMIN, 'propose_file', { path: 'Rules.md', version: 1, content: null, why: 'Not used' });
    const [waiting] = await as<{ id: string }>(OWNER, `select id from public.context_proposals where status = 'pending'`);
    expect(await call(ADMIN, 'withdraw_proposal', { id: waiting.id })).toEqual({ failed: false, text: 'Withdrawn.' });
  });
});
