/**
 * The career context and the edits someone asked for, in the database, through the Data API as
 * the person who connected Claude. Row Level Security and the database's functions decide what
 * comes back and what's allowed.
 *
 * `admin` skips all of that, so it only reads the words to avoid. A connected app can't read
 * those lists, and Claude only hears about the words that are in its own text.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Company } from '../portfolio/words.ts';
import type { OpenRequest, SentFile } from './requests.ts';
import type { ContextFile, Proposal, Store } from './server.ts';

export function databaseStore(asUser: SupabaseClient, admin: SupabaseClient): Store {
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
      return rows<Proposal[]>(await asUser.from('context_proposals').select('id, path, content, revision, note, status, answer, updated_at').eq('status', 'pending').in('path', paths));
    },
    async proposals(limit) {
      return rows<Proposal[]>(await asUser.from('context_proposals').select('id, path, revision, note, status, answer, updated_at').order('updated_at', { ascending: false }).limit(limit));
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
    async save(request, { version, body, updates }) {
      return rows<boolean>(await asUser.rpc('claude_save', { request, version, body, updates }));
    },
    async answer(request, comment, body) {
      rows(await asUser.rpc('claude_answer', { request, comment, body }));
    },
    async finish(request, summary) {
      rows(await asUser.rpc('claude_finish', { request, summary }));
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
