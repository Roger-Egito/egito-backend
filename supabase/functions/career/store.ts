/**
 * The career context in the database, through the Data API as the person who connected Claude.
 * Row Level Security and the context functions decide what comes back and what's allowed.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ContextFile, Proposal, Store } from './server.ts';

export function databaseStore(asUser: SupabaseClient): Store {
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
  };
}
