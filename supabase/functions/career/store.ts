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
import type { AnswerNow, Application, FoundJobs, Jobs, PastAnswer, SavedAnswer, WaitingJob } from './jobs.ts';
import type { Begun, DocumentText, Drawn, Finished, Item, MadePdf, OpenRequest, SentFile } from './requests.ts';
import type { ContextFile } from './rules.ts';
import type { FileComment, Proposal, Store } from './server.ts';
import { WAITS } from './texts.ts';
import type { Drafts, Lesson, Reason, Voice } from './voice.ts';

/** What the database says when something needs a person's yes first. Its detail is what to ask for. */
const NEEDS_OK = 'CLAUH';

export function databaseStore(asUser: SupabaseClient, admin: SupabaseClient, draft: Draft): Store {
  /** The database's own message is written for whoever reads it, so it goes back as it is. */
  const rows = <T>({ data, error }: { data: unknown; error: { message: string } | null }): T => {
    if (error) throw new Error(error.message);
    return data as T;
  };
  /** What a change gave, or what it needs first: that's asked of the person before Claude hears about it. */
  const changed = async <T>(request: string, answer: { data: unknown; error: { message: string; code?: string; details?: string } | null }): Promise<T> => {
    if (answer.error?.code !== NEEDS_OK) return rows<T>(answer);
    rows(await asUser.rpc('claude_ask_ok', { request, ...JSON.parse(answer.error.details!) }));
    throw new Error(`${answer.error.message} ${WAITS(request)}`);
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
    async comments(paths) {
      const all = rows<FileComment[]>(await asUser.from('context_notes').select('id, path, reply_to, body, quote, through_claude').in('path', paths).eq('done', false).order('created_at'));
      return all.filter(({ reply_to }) => reply_to === null || all.some(({ id }) => id === reply_to));
    },
    async proposals(limit) {
      return rows<Proposal[]>(await asUser.from('context_proposals').select('id, path, revision, note, status, answer, request_ids, returned_at, return_note, updated_at').order('updated_at', { ascending: false }).limit(limit));
    },
    async propose({ path, version, content, why, waitingRevision, request }) {
      rows(await asUser.rpc('context_propose', { file: path, base: version, body: content, why, seen: waitingRevision, request }));
    },
    async withdraw(id) {
      rows(await asUser.rpc('context_withdraw', { proposal: id }));
    },
    async begin(instructions) {
      return rows<Begun>(await asUser.rpc('claude_begin', { instructions }));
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
    async texts() {
      return rows<DocumentText[]>(await asUser.rpc('claude_texts', {}));
    },
    draft,
    async save(request, { kind, id, version, body, updates, original, originalSha, affected, left, action }) {
      return changed<boolean>(request, await asUser.rpc('claude_save', { request, version, body, updates, item_kind: kind, item_id: id, original, original_sha: originalSha, affected, left_to_do: left, action }));
    },
    async change(request, { kind, id, action, details, affected, left }) {
      await changed(request, await asUser.rpc('claude_change', { request, item_kind: kind, item_id: id, action, details, affected, left_to_do: left }));
    },
    async create(request, { kind, id, name, body, details, copyOf, files, left }) {
      const bucket = admin.storage.from('cv-files');
      const made: string[] = [];
      try {
        for (const { from, object } of files) {
          rows(await bucket.copy(from, object));
          made.push(object);
        }
        await changed(request, await asUser.rpc('claude_create', { request, item_kind: kind, new_id: id, name, body, details, copy_of: copyOf, files: files.map(({ path, object }) => ({ path, object })), left_to_do: left }));
      } catch (problem) {
        if (made.length) await bucket.remove(made);
        throw problem;
      }
    },
    async post(request, { action, slug, title, rows: changes, versions, lists, left }) {
      return changed<boolean>(request, await asUser.rpc('claude_post', { request, action, slug, title, changes, versions, lists, left_to_do: left }));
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
    async picture(request, place) {
      return rows<string | null>(await asUser.rpc('claude_picture', { request, place }));
    },
    async addMedia(request, { item, path, bytes, left }) {
      const bucket = admin.storage.from('portfolio-media');
      rows(await bucket.upload(path, bytes, { contentType: contentTypeOf(path) }));
      try {
        await changed(request, await asUser.rpc('claude_media', { request, item, left_to_do: left }));
      } catch (problem) {
        await bucket.remove([path]);
        throw problem;
      }
    },
    async clip(object) {
      const file = rows<Blob>(await admin.storage.from('claude-files').download(object));
      return new Uint8Array(await file.arrayBuffer());
    },
    async deleteMedia(request, { item, sha, left }) {
      const upload = await changed<string | null>(request, await asUser.rpc('claude_media_delete', { request, item, sha, left_to_do: left }));
      if (upload) rows(await admin.storage.from('portfolio-media').remove([upload]));
    },
    async saveBackground(request, { path, sha, isNew, bytes, left }) {
      const save = async (isReady: boolean) => changed(request, await asUser.rpc('claude_background', { request, sha, is_ready: isReady, left_to_do: left }));
      const bucket = admin.storage.from('portfolio-media');
      // It goes over the one that's there, so whether it may is asked first.
      await save(false);
      rows(await bucket.upload(path, bytes, { contentType: contentTypeOf(path), upsert: true }));
      try {
        await save(true);
      } catch (problem) {
        if (isNew) await bucket.remove([path]);
        throw problem;
      }
    },
    async view(path, version) {
      return rows<{ type: string; content: string } | null>(await asUser.rpc('claude_view', { path, version }));
    },
    async askPdf(request, { cv, role, path }) {
      return changed<string>(request, await asUser.rpc('claude_pdf_ask', { request, doc: cv, role, path }));
    },
    async pdf(request, id) {
      return rows<MadePdf>(await asUser.rpc('claude_pdf', { request, pdf: id }));
    },
    async mediaBytes({ from, sha }) {
      if (sha !== null) return draft.bytes(sha);
      const file = rows<Blob>(await admin.storage.from('portfolio-media').download(from));
      return new Uint8Array(await file.arrayBuffer());
    },
    async drawn(request, id) {
      return rows<Drawn>(await asUser.rpc('claude_check', { request, doc: id }));
    },
    async answer(request, comment, body) {
      await changed(request, await asUser.rpc('claude_answer', { request, comment, body }));
    },
    async finish(request, summary, outcome) {
      return rows<Finished>(await asUser.rpc('claude_finish', { request, summary, outcome }));
    },
    async sources(request) {
      return rows<string[]>(await asUser.rpc('claude_sources', { request }));
    },
    async jobs() {
      return rows<WaitingJob[]>(await asUser.rpc('claude_jobs', {}));
    },
    async unrated() {
      return rows<Awaited<ReturnType<Jobs['unrated']>>>(await asUser.rpc('claude_unrated', {}));
    },
    async rate(ratings) {
      return rows<number>(await asUser.rpc('claude_rate_jobs', { ratings }));
    },
    async findJobs(words) {
      return rows<FoundJobs>(await asUser.rpc('claude_job_find', { words }));
    },
    async addJob(job, why, request) {
      return rows<Awaited<ReturnType<Jobs['addJob']>>>(await asUser.rpc('claude_job_add', { job, why, request }));
    },
    async editJob(job, fields, why) {
      return rows<string>(await asUser.rpc('claude_job_edit', { job, fields, why }));
    },
    async moveJob({ job, status, note, sentOn, why }) {
      return rows<string>(await asUser.rpc('claude_job_status', { job, status, note, sent_on: sentOn, why }));
    },
    async application(job) {
      return rows<Application>(await asUser.rpc('claude_application', { job }));
    },
    async say({ job, followUp, notes, why }) {
      return rows<string>(await asUser.rpc('claude_say', { job, follow_up: followUp, notes, why }));
    },
    async start(job, instructions) {
      return rows<string>(await asUser.rpc('claude_start', { job, instructions }));
    },
    async fit(request, { fit, notes, blockers, reach, category }) {
      rows(await asUser.rpc('claude_fit', { request, fit, notes, blockers, reach, category }));
    },
    async answers(request, ids) {
      return rows<AnswerNow[]>(await asUser.rpc('claude_answers', { request, ids }));
    },
    async saveAnswers(request, answers, left) {
      return rows<SavedAnswer[]>(await asUser.rpc('claude_save_answers', { request, answers, left_to_do: left }));
    },
    async pastAnswers(request, kind) {
      return rows<PastAnswer[]>(await asUser.rpc('claude_past_answers', { request, about: kind }));
    },
    async toLearn() {
      return rows<Awaited<ReturnType<Voice['toLearn']>>>(await asUser.rpc('claude_to_learn', {}));
    },
    async drafts(job) {
      return rows<Drafts>(await asUser.rpc('claude_drafts', { job }));
    },
    async lessons() {
      return rows<Lesson[]>(await asUser.rpc('claude_lessons', {}));
    },
    async reasons() {
      return rows<Reason[]>(await asUser.rpc('claude_reasons', {}));
    },
    async reasonsLearned(ids) {
      rows(await asUser.rpc('claude_reasons_learned', { ids }));
    },
    async learned(job, kept, total) {
      rows(await asUser.rpc('claude_learned', { job, kept, total }));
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
