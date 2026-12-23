/**
 * The wander-sheets function's work against a stand-in for Google, and who can reach the
 * table it keeps its tokens in.
 */
import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, test } from 'vitest';
import { type Connections, WanderSheets } from '../supabase/functions/wander-sheets/sheets.ts';
import { freshDb, PLAYER, ROGER, runAs, runAsService } from './db.ts';

const SHEET = 'https://sheets.googleapis.com/v4/spreadsheets/wander-data';

function setup({ kept = null as string | null, token = {} as object, tokenStatus = 200, sheet = 200 } = {}) {
  const calls: { url: string; body: string; auth: string | null }[] = [];
  const saved = new Map<string, string>(kept ? [[ROGER, kept]] : []);
  const connections: Connections = {
    get: async (id) => saved.get(id) ?? null,
    save: async (id, value) => void saved.set(id, value),
    forget: async (id, value) => void (saved.get(id) === value && saved.delete(id)),
  };
  const google = {
    token: { access_token: 'short', expires_in: 3600, refresh_token: 'lasting', ...token } as object,
    sheet,
  };
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? ''), auth: new Headers(init?.headers).get('Authorization') });
    if (String(url).endsWith('/token')) return Response.json(google.token, { status: tokenStatus });
    if (String(url).endsWith('/revoke')) return Response.json({});
    return Response.json(google.sheet === 200 ? { ok: true } : { error: { message: 'no' } }, { status: google.sheet });
  };
  const wander = new WanderSheets({ clientId: 'id', clientSecret: 'secret', spreadsheetId: 'wander-data' }, connections, fetch);
  const asked = () => calls.filter((c) => c.url.endsWith('/token')).length;
  return { wander, calls, saved, google, asked };
}

describe('connecting', () => {
  test('keeps the refresh token, and gives nothing back', async () => {
    const { wander, calls, saved } = setup();
    expect(await wander.connect(ROGER, 'the-code', 'https://site/editor')).toBeUndefined();
    expect(saved.get(ROGER)).toBe('lasting');
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({
      client_id: 'id', client_secret: 'secret', grant_type: 'authorization_code', code: 'the-code', redirect_uri: 'https://site/editor',
    });
  });

  test("an account that can't open Wander Data isn't kept, and its access is given back", async () => {
    const { wander, calls, saved } = setup({ sheet: 403 });
    await expect(wander.connect(ROGER, 'c', 'r')).rejects.toMatchObject({ status: 403 });
    expect(saved.size).toBe(0);
    expect(calls.at(-1)).toMatchObject({ url: 'https://oauth2.googleapis.com/revoke', body: 'token=lasting' });
  });

  test('a refused code, or no lasting access, is an error', async () => {
    await expect(setup({ token: { access_token: undefined, error: 'invalid_grant' }, tokenStatus: 400 }).wander.connect(ROGER, 'c', 'r')).rejects.toMatchObject({ status: 400 });
    await expect(setup({ token: { refresh_token: undefined } }).wander.connect(ROGER, 'c', 'r')).rejects.toMatchObject({ status: 400 });
  });
});

describe('reading and writing', () => {
  test('only Wander Data is opened, whatever the tab is called', async () => {
    const { wander, calls } = setup({ kept: 'lasting' });
    await wander.values(ROGER, ['Skills', "x'!A1&ranges=y/../../other"]);
    await wander.sheets(ROGER);
    await wander.write(ROGER, [{ updateCells: {} }]);
    const sheets = calls.filter((c) => !c.url.endsWith('/token'));
    expect(sheets).toHaveLength(3);
    for (const call of sheets) {
      expect(new URL(call.url).href.startsWith(SHEET)).toBe(true);
      expect(call.auth).toBe('Bearer short');
    }
    expect(new URL(sheets[0].url).searchParams.getAll('ranges')).toEqual(["'Skills'", "'x''!A1&ranges=y/../../other'"]);
  });

  test("changes the Editor doesn't make are refused before reaching Google", async () => {
    const { wander, calls } = setup({ kept: 'lasting' });
    await expect(wander.write(ROGER, [{ updateCells: {} }, { deleteSheet: { sheetId: 1 } }])).rejects.toMatchObject({ status: 400 });
    await expect(wander.write(ROGER, [{ updateCells: {}, deleteSheet: {} }])).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  test('calls made together or within the hour share one token, and one that ran out is renewed', async () => {
    const { wander, asked } = setup({ kept: 'lasting' });
    await Promise.all([wander.sheets(ROGER), wander.values(ROGER, ['Skills'])]);
    await wander.sheets(ROGER);
    expect(asked()).toBe(1);

    const short = setup({ kept: 'lasting', token: { expires_in: 30 } });
    await short.wander.sheets(ROGER);
    await short.wander.sheets(ROGER);
    expect(short.asked()).toBe(2);
  });

  test('a token refused before its hour is up is renewed once, not forever', async () => {
    const { wander, asked, google } = setup({ kept: 'lasting' });
    await wander.sheets(ROGER);
    google.sheet = 401;
    await expect(wander.sheets(ROGER)).rejects.toThrow('Sheets API 401');
    expect(asked()).toBe(2);
  });

  test('access taken back while a token is still kept asks to connect right away', async () => {
    const { wander, google } = setup({ kept: 'lasting' });
    await wander.sheets(ROGER);
    google.sheet = 401;
    google.token = { error: 'invalid_grant' };
    await expect(wander.sheets(ROGER)).rejects.toMatchObject({ code: 'not-connected' });
  });

  test('someone else never gets the first person\'s token', async () => {
    const { wander } = setup({ kept: 'lasting' });
    await wander.sheets(ROGER);
    await expect(wander.sheets(PLAYER)).rejects.toMatchObject({ code: 'not-connected' });
  });

  test('access taken back in Google asks to connect again, and connecting works', async () => {
    const { wander, saved, google } = setup({ kept: 'old', token: { access_token: undefined, error: 'invalid_grant' }, tokenStatus: 400 });
    await expect(wander.sheets(ROGER)).rejects.toMatchObject({ status: 409, code: 'not-connected' });
    expect(saved.size).toBe(0);
    google.token = { access_token: 'short', expires_in: 3600, refresh_token: 'new' };
    await wander.connect(ROGER, 'c', 'r');
    expect(await wander.sheets(ROGER)).toEqual({ ok: true });
  });

  test("Google being down doesn't disconnect anyone", async () => {
    const { wander, saved } = setup({ kept: 'lasting', token: { access_token: undefined, error: 'internal_failure' }, tokenStatus: 500 });
    await expect(wander.sheets(ROGER)).rejects.toThrow('refused to renew');
    expect(saved.get(ROGER)).toBe('lasting');
  });
});

describe('the connections table', () => {
  let db: PGlite;
  beforeAll(async () => {
    db = await freshDb();
  });

  test('nobody reads or writes it through the API, admin or not, but the function can', async () => {
    const insert = `insert into public.wander_sheets_connections (user_id, refresh_token) values ('${ROGER}', 'lasting')`;
    await runAsService(db, insert);
    for (const user of [ROGER, PLAYER, null]) {
      await expect(runAs(db, user, 'select * from public.wander_sheets_connections')).rejects.toThrow(/permission denied/);
      await expect(runAs(db, user, insert)).rejects.toThrow(/permission denied/);
      await expect(runAs(db, user, 'delete from public.wander_sheets_connections')).rejects.toThrow(/permission denied/);
    }
    expect(await runAsService(db, 'select refresh_token from public.wander_sheets_connections')).toEqual([{ refresh_token: 'lasting' }]);
    // Deleting the account forgets its connection.
    await db.query('delete from public.profiles where id = $1', [ROGER]);
    await db.query('delete from auth.users where id = $1', [ROGER]);
    expect(await runAsService(db, 'select * from public.wander_sheets_connections')).toEqual([]);
  });
});
