/**
 * The portfolio function's GitHub client (supabase/functions/portfolio/github.ts), with a
 * fake fetch: what it sends, and how it reads GitHub's answers.
 */
import { expect, test } from 'vitest';
import { GitHub, GitHubError } from '../supabase/functions/portfolio/github.ts';

function fakeFetch(answers: Record<string, [number, unknown?]>) {
  const calls: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined });
    const key = `${method} ${url.replace('https://api.github.com/repos/roger/portfolio', '')}`;
    const [status, body] = answers[key] ?? [500, { message: `unexpected ${key}` }];
    return new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status });
  }) as typeof fetch;
  return { impl, calls };
}

test('sends the token and API version to the repo it was given', async () => {
  const { impl, calls } = fakeFetch({ 'GET /git/ref/heads/main': [200, { object: { sha: 'abc' } }] });
  expect(await new GitHub('roger/portfolio', 'secret', impl).branchSha('main')).toBe('abc');
  expect(calls[0].url).toBe('https://api.github.com/repos/roger/portfolio/git/ref/heads/main');
  expect(calls[0].headers).toMatchObject({ Authorization: 'Bearer secret', 'X-GitHub-Api-Version': '2022-11-28' });
});

test('a missing branch is null, not an error', async () => {
  const { impl } = fakeFetch({ 'GET /git/ref/heads/draft': [404, { message: 'Not Found' }] });
  expect(await new GitHub('roger/portfolio', 't', impl).branchSha('draft')).toBe(null);
});

test("GitHub's merge answers", async () => {
  for (const [status, result] of [[201, 'merged'], [204, 'up to date'], [409, 'conflict']] as const) {
    const { impl, calls } = fakeFetch({ 'POST /merges': [status, {}] });
    expect(await new GitHub('roger/portfolio', 't', impl).merge('draft', 'main', 'Merge main into draft')).toBe(result);
    expect(calls[0].body).toEqual({ base: 'draft', head: 'main', commit_message: 'Merge main into draft' });
  }
});

test('moving a branch never forces it', async () => {
  const { impl, calls } = fakeFetch({ 'PATCH /git/refs/heads/draft': [200, {}] });
  await new GitHub('roger/portfolio', 't', impl).moveBranch('draft', 'abc');
  expect(calls[0].body).toEqual({ sha: 'abc', force: false });
});

test('the open pull request is looked up by owner:branch', async () => {
  const pull = { number: 7, html_url: 'u', head: { sha: 'h' } };
  const { impl } = fakeFetch({ 'GET /pulls?state=open&head=roger:draft&base=main': [200, [pull]] });
  expect(await new GitHub('roger/portfolio', 't', impl).openPull('draft', 'main')).toEqual(pull);
});

test('merging a pull request pins the head SHA', async () => {
  const { impl, calls } = fakeFetch({ 'PUT /pulls/7/merge': [200, { sha: 'm' }] });
  expect(await new GitHub('roger/portfolio', 't', impl).mergePull(7, 'h', 'Publish draft')).toBe('m');
  expect(calls[0].body).toEqual({ merge_method: 'merge', sha: 'h', commit_title: 'Publish draft' });
});

test('a truncated tree is refused rather than read in part', async () => {
  const { impl } = fakeFetch({
    'GET /git/commits/c': [200, { tree: { sha: 't' }, parents: [] }],
    'GET /git/trees/t?recursive=1': [200, { tree: [], truncated: true }],
  });
  await expect(new GitHub('roger/portfolio', 't', impl).files('c')).rejects.toThrow(/too large/);
});

test('trees list only files', async () => {
  const { impl } = fakeFetch({
    'GET /git/commits/c': [200, { tree: { sha: 't' }, parents: [] }],
    'GET /git/trees/t?recursive=1': [200, { truncated: false, tree: [{ path: 'src', type: 'tree', sha: 's', mode: '040000' }, { path: 'src/a.mdx', type: 'blob', sha: 'a', mode: '100644', size: 3 }] }],
  });
  expect([...(await new GitHub('roger/portfolio', 't', impl).files('c')).keys()]).toEqual(['src/a.mdx']);
});

test('errors carry the status and GitHub\'s message', async () => {
  const { impl } = fakeFetch({ 'POST /git/blobs': [422, { message: 'Invalid' }] });
  const error = await new GitHub('roger/portfolio', 't', impl).createBlob('x').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GitHubError);
  expect((error as GitHubError).status).toBe(422);
  expect((error as GitHubError).message).toMatch(/422 Invalid/);
});
