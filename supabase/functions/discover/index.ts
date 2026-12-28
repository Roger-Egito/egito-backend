/**
 * Reads the job boards that are due, LinkedIn's alert emails, job sites, the services that sell posts and
 * the whole posts of jobs that came with only the start. Saves the new jobs that match, adds the boards of new
 * studios, starts Claude's rating of the jobs and emails the best ones. Only the database calls it
 * (`discover_call`), with a key that it made and checks itself. The answer goes out right away, and the work
 * goes on in the background.
 */
import { createClient } from '@supabase/supabase-js';
import { type Alert, sendAlert } from './alerts.ts';
import type { Rules } from './filter.ts';
import { GAMES_INDEX, readIndex } from './gamesindex.ts';
import { findBoards, type Leads } from './leads.ts';
import { type Inbox, type MailRead, readInbox } from './linkedin.ts';
import { readPosts, type Unreads } from './posts.ts';
import { type Rater, startRating } from './rater.ts';
import { discover, type DueBoard, type Store } from './run.ts';
import { readService, type DueService, SERVICES } from './services.ts';
import { type DueSite, readSite, SITES } from './sites.ts';

/** Supabase's own, which Deno's types don't have. It keeps the function going after its answer. */
declare const EdgeRuntime: { waitUntil(work: Promise<unknown>): void };

function env(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing secret ${name}`);
  return value;
}
const supabase = createClient(env('SUPABASE_URL'), (JSON.parse(env('SUPABASE_SECRET_KEYS')) as Record<string, string>).default!, { auth: { persistSession: false } });

function rows<T>({ data, error }: { data: unknown; error: { message: string } | null }): T {
  if (error) throw new Error(error.message);
  return data as T;
}

/** A free function stops at 150 seconds, and one that stopped between sending and saying so would send twice. */
const LAST_MAIL = 120_000;
/** The last moment to start a search of a service, which can take most of a minute. */
const LAST_SEARCH = 60_000;
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function mail(key: string, start: number) {
  if (Date.now() - start > LAST_MAIL) return;
  const alert = rows<Alert | null>(await supabase.rpc('discover_alert', { key }));
  if (!alert) return;
  const problem = await sendAlert(alert, { fetch }).then(() => null, (error: Error) => error.message);
  rows(await supabase.rpc('discover_alerted', { key, sent: alert.jobs.map(({ id }) => id), problem }));
  console.log(JSON.stringify({ alerts: alert.jobs.length, problem }));
}

/** The stars come later, so the email with them goes out in another run. */
async function rate(key: string) {
  const rater = rows<Rater | null>(await supabase.rpc('discover_rater', { key }));
  if (!rater) return;
  const problem = await startRating(rater, { fetch }).then(() => null, (error: Error) => error.message);
  rows(await supabase.rpc('discover_rated', { key, problem }));
  console.log(JSON.stringify({ rating: !problem, problem }));
}

async function linkedIn(key: string) {
  const inbox = rows<Inbox | null>(await supabase.rpc('discover_inbox', { key }));
  if (!inbox) return;
  const read = await readInbox(inbox, { fetch }).catch((error: Error): MailRead & { problem: string } => ({ jobs: [], misses: [], unread: 0, problem: error.message }));
  const problem = 'problem' in read ? read.problem : null;
  const added = rows<number>(await supabase.rpc('discover_inbox_read', { key, jobs: read.jobs, misses: read.misses, unread: read.unread, problem }));
  console.log(JSON.stringify({ linkedIn: read.jobs.length, added, unread: read.unread, problem }));
}

async function services(key: string, start: number) {
  // One that's handed out counts as read, so none is without the time for it.
  while (Date.now() - start < LAST_SEARCH) {
    const due = rows<(DueService & DueSite) | null>(await supabase.rpc('discover_service', { key }));
    if (!due) return;
    const site = due.via === GAMES_INDEX.via ? GAMES_INDEX : SITES[due.via];
    const world = { fetch, now: Date.now, wait };
    const until = start + LAST_SEARCH;
    const { jobs, misses, used, searched, pending, problem, note, seen = null, posts = [], unread = [], dates = [] } = await (site === GAMES_INDEX ? readIndex(due, world) : site ? readSite(due, world, until) : readService(due, world, until));
    const added = rows<number>(await supabase.rpc('discover_service_read', { key, via: due.via, source: (site ?? SERVICES[due.via]!).name, jobs, misses, used, searched, problem, pending, note, seen, posts, unread, dates }));
    console.log(JSON.stringify({ service: due.via, used, matched: jobs.length, added, again: posts.length, started: pending.length, problem, note }));
  }
}

/** The posts that their source only had the start of. */
async function unread(key: string, start: number) {
  const due = rows<Unreads | null>(await supabase.rpc('discover_unread', { key }));
  if (!due) return;
  const done = await readPosts(due, { fetch, now: Date.now, wait }, start + LAST_SEARCH);
  const added = rows<number>(await supabase.rpc('discover_unread_read', { key, done }));
  const failed = done.flatMap(({ id, why }) => (why ? [`${due.jobs.find((one) => one.id === id)!.url}: ${why}`] : []));
  console.log(JSON.stringify({ posts: due.jobs.length, whole: done.filter(({ post }) => post).length, failed, added }));
}

/** The boards of studios that aren't on the list and have a job I can take. */
async function studios(key: string, start: number) {
  const due = rows<Leads | null>(await supabase.rpc('discover_leads', { key }));
  if (!due) return;
  const done = await findBoards(due, { fetch, now: Date.now, wait }, start + LAST_SEARCH);
  const added = rows<number>(await supabase.rpc('discover_leads_read', { key, done }));
  console.log(JSON.stringify({ leads: due.leads.length, boards: done.filter(({ board }) => board).length, added }));
}

Deno.serve(async (request) => {
  const start = Date.now();
  const key = request.headers.get('x-discover-key');
  if (request.method !== 'POST' || !key) return new Response(null, { status: 404 });
  const { data, error } = await supabase.rpc('discover_claim', { key });
  if (error) return new Response(null, { status: error.code === '42501' ? 403 : 500 });

  const { rules, boards } = data as { rules: Rules; boards: DueBoard[] };
  const store: Store = {
    async save(board, { etag, seen, isNew, jobs, misses, dates, datedAt }) {
      return rows<number>(await supabase.rpc('discover_save', { key, board, etag, seen, is_new: isNew, jobs, misses, dates, dated_at: datedAt }));
    },
    async fail(board, problem) {
      rows(await supabase.rpc('discover_fail', { key, board, problem }));
    },
    async done(boards) {
      rows(await supabase.rpc('discover_done', { key, boards }));
    },
  };
  const reading = discover(boards, rules, store, { fetch, now: Date.now, wait }).then((done) => console.log(JSON.stringify(done)));
  EdgeRuntime.waitUntil(
    Promise.all([reading, linkedIn(key), services(key, start), unread(key, start), studios(key, start)].map((work) => work.catch((problem) => console.error(problem))))
      .then(() => Promise.all([mail(key, start), rate(key)].map((work) => work.catch((problem) => console.error(problem))))),
  );
  return Response.json({ boards: boards.length }, { status: 202 });
});
