/**
 * The portfolio admin panel's server side. The panel calls it with the signed-in person's
 * session, as POST { action, ...arguments }:
 *   content    the files the panel edits, from draft if it exists, else main, and the
 *              schema and stylesheet the draft's last build left on panel-assets
 *   commit     the approved changes as one commit to draft, and the draft pull request:
 *              the first half of publishing (owner only). { paths } commits only those
 *   status     the draft's pull request, checks and changed files
 *   restore    { slug } saves a deleted game back as changes
 *   publish    merges the draft pull request: the second half (owner only, green checks only)
 *   analytics  { since } forwards to the collector's /v1/export (owner and admin)
 *   history    { slug? } the newest commits that changed a game, or any game or setting
 *   version    { sha, slug? } what one commit changed in the panel's files, before and after
 *   pending    { paths } those files on main and on draft: what going live would change
 *   words      { files } the words to avoid that are in them. A commit with a private one is refused
 *
 * It holds the only secrets of the panel (see the README): GITHUB_TOKEN, PORTFOLIO_REPO,
 * COLLECTOR_URL and COLLECTOR_READ_KEY.
 */
import { createClient } from '@supabase/supabase-js';
import { commit, content, history, pending, publish, Refusal, restore, status, version, words } from './actions.ts';
import { GitHub, GitHubError } from './github.ts';
import { ACTION_ROLE, atLeast, isAction, isSlug, ROLES, type Role } from './logic.ts';
import { supabaseStore } from './store.ts';
import type { WordFile } from './words.ts';

// The panel's own origin (egito-admin.github.io), and its dev server. Nothing else may call
// this from a browser.
const ALLOWED_ORIGINS = ['https://egito-admin.github.io', 'http://localhost:5173'];

function env(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing secret ${name}`);
  return value;
}

/** The project's default key of a kind. Supabase passes the new keys as JSON by name. */
function projectKey(kind: 'PUBLISHABLE' | 'SECRET'): string {
  return (JSON.parse(env(`SUPABASE_${kind}_KEYS`)) as Record<string, string>).default;
}

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}

Deno.serve(async (request) => {
  const cors = corsHeaders(request.headers.get('Origin'));
  const reply = (body: unknown, code = 200) => Response.json(body, { status: code, headers: cors });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return reply({ error: 'Use POST.' }, 405);

  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const action = body.action;
    if (!isAction(action)) return reply({ error: 'Unknown action.' }, 400);

    // The caller's own session: PostgREST checks the token, and the role comes from
    // portfolio_members through Row Level Security, never from the request.
    const authorization = request.headers.get('Authorization') ?? '';
    const asUser = createClient(env('SUPABASE_URL'), projectKey('PUBLISHABLE'), {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: role, error } = await asUser.rpc('portfolio_my_role');
    if (error) return reply({ error: 'Sign in again.' }, 401);
    if (!(ROLES as readonly unknown[]).includes(role) || !atLeast(role as Role, ACTION_ROLE[action])) {
      return reply({ error: 'Your role can\'t do that.' }, 403);
    }

    if (action === 'analytics') {
      const since = typeof body.since === 'string' ? body.since : '';
      const response = await fetch(`${env('COLLECTOR_URL').replace(/\/$/, '')}/v1/export?since=${encodeURIComponent(since)}`, {
        headers: { Authorization: `Bearer ${env('COLLECTOR_READ_KEY')}` },
      });
      return new Response(response.body, { status: response.status, headers: { ...cors, 'Content-Type': response.headers.get('Content-Type') ?? 'application/json' } });
    }

    const gh = new GitHub(env('PORTFOLIO_REPO'), env('GITHUB_TOKEN'));
    const admin = createClient(env('SUPABASE_URL'), projectKey('SECRET'), { auth: { persistSession: false, autoRefreshToken: false } });
    const store = supabaseStore(asUser, admin);

    switch (action) {
      case 'content':
        return reply(await content(gh));
      case 'commit': {
        const paths = body.paths;
        if (paths !== undefined && !(Array.isArray(paths) && paths.every((path) => typeof path === 'string'))) return reply({ error: 'paths has to be a list of file paths.' }, 400);
        return reply(await commit(gh, store, paths as string[] | undefined));
      }
      case 'status':
        return reply(await status(gh));
      case 'pending': {
        const paths = body.paths;
        if (!(Array.isArray(paths) && paths.every((path) => typeof path === 'string'))) return reply({ error: 'paths has to be a list of file paths.' }, 400);
        return reply(await pending(gh, paths as string[]));
      }
      case 'words': {
        const files = body.files;
        const isFile = (file: unknown) => {
          const { path, content } = (file ?? {}) as Partial<WordFile>;
          return typeof path === 'string' && (content === null || typeof content === 'string');
        };
        if (!(Array.isArray(files) && files.every(isFile))) return reply({ error: 'files has to be a list of paths with their content.' }, 400);
        return reply(await words(store, files as WordFile[]));
      }
      case 'publish':
        return reply(await publish(gh, store));
      case 'restore':
        if (!isSlug(body.slug)) return reply({ error: 'Restore needs a game slug.' }, 400);
        return reply(await restore(gh, store, body.slug));
      case 'history':
        if (body.slug !== undefined && !isSlug(body.slug)) return reply({ error: 'slug has to be a game slug.' }, 400);
        return reply(await history(gh, body.slug));
      case 'version':
        if (typeof body.sha !== 'string' || !/^[0-9a-f]{40}$/.test(body.sha)) return reply({ error: 'version needs a commit SHA.' }, 400);
        if (body.slug !== undefined && !isSlug(body.slug)) return reply({ error: 'slug has to be a game slug.' }, 400);
        if (body.against !== undefined && body.against !== 'parent' && body.against !== 'head') return reply({ error: "against has to be 'parent' or 'head'." }, 400);
        return reply(await version(gh, body.sha, body.slug, body.against));
    }
  } catch (error) {
    if (error instanceof Refusal) return reply({ error: error.message, details: error.details }, error.status);
    // GitHub's own refusals (a branch that moved on, a merge it won't do) as a conflict.
    if (error instanceof GitHubError && (error.status === 409 || error.status === 422)) return reply({ error: error.message }, 409);
    console.error(error);
    return reply({ error: 'Something went wrong. Try again in a moment.' }, 500);
  }
});
