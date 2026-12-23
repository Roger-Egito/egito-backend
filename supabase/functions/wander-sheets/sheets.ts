/**
 * The wander-sheets function's work, with no Deno APIs, so Node tests import it directly:
 * trading Google's consent for a lasting connection, and the three Sheets calls the Editor
 * makes. It only ever opens the one spreadsheet it's given, and no token leaves it.
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

/** The only changes the Editor makes (Request in Wander's app/src/adapters/sheets/transport.ts). */
const WRITES = ['updateCells', 'updateTable', 'deleteDimension', 'appendDimension'];

/** An answer for the caller that isn't a bug. `code` lets the Editor tell them apart. */
export class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code = 'refused') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notConnected = () => new Refusal('Google Sheets is not connected. Open the Editor in another tab and connect.', 409, 'not-connected');

/** Where each person's refresh token is kept. */
export interface Connections {
  get(userId: string): Promise<string | null>;
  save(userId: string, refreshToken: string): Promise<void>;
  /** Forgets this token, unless the person has connected again since. */
  forget(userId: string, refreshToken: string): Promise<void>;
}

export interface Google {
  clientId: string;
  clientSecret: string;
  spreadsheetId: string;
}

interface TokenAnswer {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

export class WanderSheets {
  /** Access tokens still valid, by person, so a warm function doesn't ask Google on every call. */
  private readonly tokens = new Map<string, { value: Promise<string>; expires: number }>();
  private readonly google: Google;
  private readonly connections: Connections;
  private readonly fetch: typeof globalThis.fetch;

  constructor(google: Google, connections: Connections, fetch: typeof globalThis.fetch = globalThis.fetch) {
    this.google = google;
    this.connections = connections;
    this.fetch = fetch;
  }

  /** Finishes connecting: trades the code from Google's consent page for a refresh token, and keeps it. */
  async connect(userId: string, code: string, redirectUri: string): Promise<void> {
    const answer = await this.ask({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
    if (!answer.access_token) throw new Refusal(`Google refused the connection: ${answer.error_description ?? answer.error}`, 400);
    if (!answer.refresh_token) throw new Refusal('Google gave no lasting access. Connect again.', 400);
    // The person can untick the permission, or pick an account that can't open the sheet.
    const check = await this.fetch(`${this.base}?fields=spreadsheetId`, { headers: { Authorization: `Bearer ${answer.access_token}` } });
    if (!check.ok) {
      await this.fetch(REVOKE_URL, { method: 'POST', body: new URLSearchParams({ token: answer.refresh_token }) });
      throw new Refusal("That Google account can't open Wander Data.", 403);
    }
    await this.connections.save(userId, answer.refresh_token);
    this.tokens.delete(userId);
  }

  /** Each tab's cells, as spreadsheets.values.batchGet answers. */
  values(userId: string, tabs: string[]): Promise<unknown> {
    const ranges = tabs.map((tab) => `ranges=${encodeURIComponent(`'${tab.replaceAll("'", "''")}'`)}`).join('&');
    return this.call(userId, `/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE`);
  }

  /** The tabs, their sizes and Tables. */
  sheets(userId: string): Promise<unknown> {
    const fields = 'sheets(properties(sheetId,title,gridProperties.rowCount),tables(tableId,range))';
    return this.call(userId, `?fields=${encodeURIComponent(fields)}`);
  }

  /** One spreadsheets.batchUpdate: every change applies, or none does. */
  async write(userId: string, requests: Record<string, unknown>[]): Promise<void> {
    for (const request of requests) {
      const kinds = Object.keys(request);
      if (kinds.length !== 1 || !WRITES.includes(kinds[0])) throw new Refusal(`The Editor doesn't make this change: ${kinds.join(', ')}`, 400);
    }
    await this.call(userId, ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests }) });
  }

  private get base() {
    return `https://sheets.googleapis.com/v4/spreadsheets/${this.google.spreadsheetId}`;
  }

  private async call(userId: string, path: string, init?: RequestInit): Promise<unknown> {
    const send = async () => this.fetch(`${this.base}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${await this.token(userId)}`, 'Content-Type': 'application/json' },
    });
    let response = await send();
    // Refused before its hour is up, as when access is taken back. A new token settles it:
    // either it works, or Google says the person has to connect again.
    if (response.status === 401) {
      this.tokens.delete(userId);
      response = await send();
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Refusal(`Sheets API ${response.status}: ${body?.error?.message ?? response.statusText}`, 502);
    }
    return response.json();
  }

  private token(userId: string): Promise<string> {
    const kept = this.tokens.get(userId);
    if (kept && kept.expires > Date.now()) return kept.value;
    // Kept as a promise, so calls made together share one request. Dropped if it fails.
    const entry = { value: this.renew(userId, (seconds) => { entry.expires = Date.now() + (seconds - 60) * 1000; }), expires: Infinity };
    this.tokens.set(userId, entry);
    entry.value.catch(() => this.tokens.get(userId) === entry && this.tokens.delete(userId));
    return entry.value;
  }

  private async renew(userId: string, lasts: (seconds: number) => void): Promise<string> {
    const refreshToken = await this.connections.get(userId);
    if (!refreshToken) throw notConnected();
    const answer = await this.ask({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if (answer.access_token) {
      lasts(answer.expires_in ?? 3600);
      return answer.access_token;
    }
    // Access was removed in the Google account, or Google ended it.
    if (answer.error === 'invalid_grant') {
      await this.connections.forget(userId, refreshToken);
      throw notConnected();
    }
    throw new Error(`Google refused to renew the token: ${answer.error} ${answer.error_description ?? ''}`);
  }

  private async ask(params: Record<string, string>): Promise<TokenAnswer> {
    const response = await this.fetch(TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams({ client_id: this.google.clientId, client_secret: this.google.clientSecret, ...params }),
    });
    return response.json();
  }
}
