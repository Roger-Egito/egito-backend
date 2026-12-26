/**
 * The career context and the edits someone asked for, in the database, through the Data API as
 * the person who connected Claude. Row Level Security and the database's functions decide what
 * comes back and what's allowed.
 *
 * `admin` skips all of that, so it only reads the words to avoid, and copies files that the
 * person's own call just read. A connected app can't read those lists, and Claude only hears about
 * the words that are in its own text.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Company } from '../portfolio/words.ts';
import { contentTypeOf } from '../portfolio/logic.ts';
import type { Draft } from './draft.ts';
import type { Row } from './games.ts';
import type { PastAnswer, SavedAnswer, WaitingJob } from './jobs.ts';
import type { Done, Drawn, Item, OpenRequest, SentFile } from './requests.ts';
import type { ContextFile, Proposal, Store } from './server.ts';

export function databaseStore(asUser: SupabaseClient, admin: SupabaseClient, draft: Draft): Store {
  /** The database's own message is written for whoever reads it, so it goes back as it is. */
  const rows = <T>({ data, error }: { data: unknown; error: { message: string } | null }): T => {
    if (error) throw new Error(error.message);
    return data as T;
  };
  return {
    async paths() {
      return rows<{ path: string }[]>(await asUser.from('context_files').select('path').order('path')).map((row) => row.path);
    },
    async files(paths) {
      const all = asUser.from('context_files').select('path, content, version').order('path');
      return rows<ContextFile[]>(await (paths ? all.in('path', paths) : all));
    },
    async waiting(paths) {
      return rows<Proposal[]>(await asUser.from('context_proposals').select('id, path, content, revision, note, status, answer, returned_at, return_note, updated_at').eq('status', 'pending').in('path', paths));
    },
    async proposals(limit) {
      return rows<Proposal[]>(await asUser.from('context_proposals').select('id, path, revision, note, status, answer, returned_at, return_note, updated_at').order('updated_at', { ascending: false }).limit(limit));
    },
    async propose({ path, version, content, why, waitingRevision }) {
      rows(await asUser.rpc('context_propose', { file: path, base: version, body: content, why, seen: waitingRevision }));
    },
    async withdraw(id) {
      rows(await asUser.rpc('context_withdraw', { proposal: id }));
    },
    async open(request) {
      return rows<OpenRequest>(await asUser.rpc('claude_open', { request }));
    },
    async file(request, place) {
      return rows<SentFile>(await asUser.rpc('claude_file', { request, place }));
    },
    async read(request, kind, id) {
      return rows<Item>(await asUser.rpc('claude_read', { request, item_kind: kind, item_id: id }));
    },
    async list(request, kind) {
      return rows(await asUser.rpc('claude_list', { request, item_kind: kind }));
    },
    async rows(request) {
      return rows<{ items: Row[] }>(await asUser.rpc('claude_list', { request, item_kind: 'post' })).items;
    },
    draft,
    async save(request, { kind, id, version, body, updates, original, originalSha, affected, left, action }) {
      return rows<boolean>(await asUser.rpc('claude_save', { request, version, body, updates, item_kind: kind, item_id: id, original, original_sha: originalSha, affected, left_to_do: left, action }));
    },
    async change(request, { kind, id, action, details, affected, left }) {
      rows(await asUser.rpc('claude_change', { request, item_kind: kind, item_id: id, action, details, affected, left_to_do: left }));
    },
    async create(request, { kind, id, name, body, details, copyOf, files, left }) {
      const bucket = admin.storage.from('cv-files');
      const made: string[] = [];
      try {
        for (const { from, object } of files) {
          rows(await bucket.copy(from, object));
          made.push(object);
        }
        rows(await asUser.rpc('claude_create', { request, item_kind: kind, new_id: id, name, body, details, copy_of: copyOf, files: files.map(({ path, object }) => ({ path, object })), left_to_do: left }));
      } catch (problem) {
        if (made.length) await bucket.remove(made);
        throw problem;
      }
    },
    async post(request, { action, slug, title, rows: changes, versions, lists, left }) {
      return rows<boolean>(await asUser.rpc('claude_post', { request, action, slug, title, changes, versions, lists, left_to_do: left }));
    },
    async copyMedia(copies) {
      const bucket = admin.storage.from('portfolio-media');
      const made: string[] = [];
      try {
        for (const { from, to, sha } of copies) {
          rows(await (sha === null ? bucket.copy(from, to) : bucket.upload(to, await draft.bytes(sha), { contentType: contentTypeOf(to) })));
          made.push(to);
        }
      } catch (problem) {
        if (made.length) await bucket.remove(made);
        throw problem;
      }
    },
    async dropMedia(paths) {
      rows(await admin.storage.from('portfolio-media').remove(paths));
    },
    async drawn(request, id) {
      return rows<Drawn>(await asUser.rpc('claude_check', { request, doc: id }));
    },
    async answer(request, comment, body) {
      rows(await asUser.rpc('claude_answer', { request, comment, body }));
    },
    async finish(request, summary, outcome) {
      return rows<Done[]>(await asUser.rpc('claude_finish', { request, summary, outcome }));
    },
    async sources(request) {
      return rows<string[]>(await asUser.rpc('claude_sources', { request }));
    },
    async jobs() {
      return rows<WaitingJob[]>(await asUser.rpc('claude_jobs', {}));
    },
    async start(job, instructions) {
      return rows<string>(await asUser.rpc('claude_start', { job, instructions }));
    },
    async fit(request, { fit, notes, blockers, reach, category }) {
      rows(await asUser.rpc('claude_fit', { request, fit, notes, blockers, reach, category }));
    },
    async saveAnswers(request, answers, left) {
      return rows<SavedAnswer[]>(await asUser.rpc('claude_save_answers', { request, answers, left_to_do: left }));
    },
    async pastAnswers(request, kind) {
      return rows<PastAnswer[]>(await asUser.rpc('claude_past_answers', { request, about: kind }));
    },
    async wordLists() {
      const [names, companies] = await Promise.all([
        admin.from('cv_rules').select('words').eq('kind', 'never').single(),
        admin.from('portfolio_companies').select('name, aliases, words').order('created_at'),
      ]);
      return { never: rows<{ words: string[] }>(names).words, companies: rows<Company[]>(companies) };
    },
  };
}
