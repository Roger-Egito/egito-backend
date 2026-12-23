/**
 * Wander Data for Wander's Editor. The Editor calls it with the signed-in admin's session,
 * as POST { action, ...arguments }:
 *   connect  { code, redirectUri } keeps the Google access the person just agreed to
 *   values   { tabs } every cell of those tabs
 *   sheets   the tabs, their sizes and Tables
 *   write    { requests } one batch of changes
 *
 * It exists so the Editor stays connected without the browser ever holding a Google token:
 * a token for the Sheets API opens every spreadsheet its owner has, and this function only
 * opens Wander Data. Its one secret is WANDER_GOOGLE_CLIENT_SECRET (see the README).
 */
import { createClient } from '@supabase/supabase-js';
import { type Connections, Refusal, WanderSheets } from './sheets.ts';

// Wander's own origin, and its dev server. Nothing else may call this from a browser.
const ALLOWED_ORIGINS = ['https://egito-rpg.github.io', 'http://localhost:5173'];

/** Both public, and the same as in Wander's app/src/config.ts. */
const CLIENT_ID = '668394338828-rb8t3rhctgm48m63ns8g5i5i63b8u03v.apps.googleusercontent.com';
const SPREADSHEET_ID = '11udxO7nqDL_G4JkQbxD33g8QMR9KgMxPk_6XaCGBqvM';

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
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-retry-count',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}

const TABLE = 'wander_sheets_connections';
const admin = createClient(env('SUPABASE_URL'), projectKey('SECRET'), { auth: { persistSession: false, autoRefreshToken: false } });

function done(error: { message: string } | null) {
  if (error) throw new Error(`${TABLE}: ${error.message}`);
}

const connections: Connections = {
  async get(userId) {
    const { data, error } = await admin.from(TABLE).select('refresh_token').eq('user_id', userId).maybeSingle();
    done(error);
    return (data as { refresh_token: string } | null)?.refresh_token ?? null;
  },
  async save(userId, refreshToken) {
    done((await admin.from(TABLE).upsert({ user_id: userId, refresh_token: refreshToken, connected_at: new Date().toISOString() })).error);
  },
  async forget(userId, refreshToken) {
    done((await admin.from(TABLE).delete().eq('user_id', userId).eq('refresh_token', refreshToken)).error);
  },
};

// Kept between calls while the function is warm, with its access tokens.
const wander = new WanderSheets({ clientId: CLIENT_ID, clientSecret: env('WANDER_GOOGLE_CLIENT_SECRET'), spreadsheetId: SPREADSHEET_ID }, connections);

const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string');
const isObjects = (value: unknown): value is Record<string, unknown>[] => Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'object' && v !== null);

Deno.serve(async (request) => {
  const cors = corsHeaders(request.headers.get('Origin'));
  const reply = (body: unknown, code = 200) => Response.json(body, { status: code, headers: cors });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return reply({ error: 'Use POST.' }, 405);

  try {
    // The caller's own session: PostgREST checks the token, and Row Level Security only
    // shows a person their own profile. Who they are never comes from the request.
    const asUser = createClient(env('SUPABASE_URL'), projectKey('PUBLISHABLE'), {
      global: { headers: { Authorization: request.headers.get('Authorization') ?? '' } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await asUser.from('profiles').select('id, is_admin').single();
    if (error) return reply({ error: 'Sign in again.' }, 401);
    const profile = data as { id: string; is_admin: boolean };
    if (!profile.is_admin) return reply({ error: 'Only admins can use the Editor.' }, 403);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    switch (body.action) {
      case 'connect':
        if (typeof body.code !== 'string' || typeof body.redirectUri !== 'string') return reply({ error: 'connect needs code and redirectUri.' }, 400);
        await wander.connect(profile.id, body.code, body.redirectUri);
        return reply({});
      case 'values':
        if (!isTexts(body.tabs)) return reply({ error: 'values needs a list of tabs.' }, 400);
        return reply(await wander.values(profile.id, body.tabs));
      case 'sheets':
        return reply(await wander.sheets(profile.id));
      case 'write':
        if (!isObjects(body.requests)) return reply({ error: 'write needs a list of requests.' }, 400);
        await wander.write(profile.id, body.requests);
        return reply({});
      default:
        return reply({ error: 'Unknown action.' }, 400);
    }
  } catch (error) {
    if (error instanceof Refusal) return reply({ error: error.message, code: error.code }, error.status);
    console.error(error);
    return reply({ error: 'Something went wrong. Try again in a moment.' }, 500);
  }
});
