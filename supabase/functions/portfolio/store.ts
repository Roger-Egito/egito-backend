/**
 * The Store port (actions.ts) over Supabase. Reads and saves go through the caller's own
 * session, so Row Level Security decides what they reach, exactly as in the panel. Only
 * what no member may do through the API (clearing committed changes saved by a higher
 * role, writing deleted games and which CV the site has, telling the panels about a commit) or see (the words to avoid) uses the secret key.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Deletion, Member, NewChange, Store } from './actions.ts';
import type { Change, ChangeKind, Role } from './logic.ts';
import type { Company } from './words.ts';

const BUCKET = 'portfolio-media';

interface ChangeRow {
  path: string;
  kind: ChangeKind;
  content: string | null;
  base_sha: string | null;
  updated_by: string | null;
  updated_at: string;
  approved_at: string | null;
  cv_id: string | null;
  cv_version: number | null;
  cv_layout_id: string | null;
  cv_layout_version: number | null;
}

function fail(what: string, error: { message: string } | null): asserts error is null {
  if (error) throw new Error(`${what}: ${error.message}`);
}

export function supabaseStore(asUser: SupabaseClient, admin: SupabaseClient): Store {
  return {
    async changes() {
      const { data, error } = await asUser.from('portfolio_changes').select('path, kind, content, base_sha, updated_by, updated_at, approved_at, cv_id, cv_version, cv_layout_id, cv_layout_version');
      fail('Reading saved changes', error);
      return (data as ChangeRow[]).map((row): Change => ({
        path: row.path,
        kind: row.kind,
        content: row.content,
        baseSha: row.base_sha,
        updatedBy: row.updated_by,
        updatedAt: row.updated_at,
        approvedAt: row.approved_at,
        cv: row.cv_id === null || row.cv_version === null ? null : { id: row.cv_id, version: row.cv_version, layoutId: row.cv_layout_id, layoutVersion: row.cv_layout_version },
      }));
    },

    async media(path) {
      const { data, error } = await asUser.storage.from(BUCKET).download(path);
      fail(`Reading the upload for ${path}`, error);
      return new Uint8Array(await data!.arrayBuffer());
    },

    async members() {
      const { data, error } = await asUser.from('portfolio_members').select('user_id, role, display_name, email');
      fail('Reading members', error);
      return (data as { user_id: string; role: Role; display_name: string; email: string | null }[]).map((row): Member => ({
        userId: row.user_id,
        role: row.role,
        displayName: row.display_name,
        email: row.email,
      }));
    },

    async wordLists() {
      const [names, companies] = await Promise.all([
        admin.from('cv_rules').select('words').eq('kind', 'never').single(),
        admin.from('portfolio_companies').select('name, aliases, words').order('created_at'),
      ]);
      fail('Reading the private names', names.error);
      fail('Reading the companies\' words to avoid', companies.error);
      return { never: (names.data as { words: string[] }).words, companies: companies.data as Company[] };
    },

    async deletion(slug) {
      const { data, error } = await asUser.from('portfolio_deletions').select('slug, commit_sha, position').eq('slug', slug).maybeSingle();
      fail('Reading deleted games', error);
      const row = data as { slug: string; commit_sha: string; position: number } | null;
      return row && ({ slug: row.slug, commitSha: row.commit_sha, position: row.position } satisfies Deletion);
    },

    async save(changes: NewChange[], uploads) {
      for (const upload of uploads) {
        const { error } = await asUser.storage.from(BUCKET).upload(upload.path, upload.bytes, { contentType: upload.contentType, upsert: true });
        fail(`Uploading ${upload.path}`, error);
      }
      const rows = changes.map((change) => ({ path: change.path, kind: change.kind, content: change.content, base_sha: change.baseSha }));
      const { error } = await asUser.from('portfolio_changes').upsert(rows, { onConflict: 'path' });
      fail('Saving changes', error);
    },

    async recordPdf(path, cv) {
      const { error } = await admin.rpc('cv_published', { path, doc: cv?.id ?? null, version: cv?.version ?? null, layout_id: cv?.layoutId ?? null, layout_version: cv?.layoutVersion ?? null });
      fail(`Recording which CV ${path} is`, error);
    },

    async clear(changes) {
      for (const change of changes) {
        // Matching updated_at leaves alone a change someone saved again during the commit.
        const { data, error } = await admin.from('portfolio_changes').delete().eq('path', change.path).eq('updated_at', change.updatedAt).select('path');
        fail(`Clearing ${change.path}`, error);
        if (change.kind === 'file' && data.length) {
          const { error: removing } = await admin.storage.from(BUCKET).remove([change.path]);
          fail(`Removing the upload for ${change.path}`, removing);
        }
      }
    },

    async recordDeletions(rows) {
      const { error } = await admin.from('portfolio_deletions').upsert(
        rows.map((row) => ({ slug: row.slug, commit_sha: row.commitSha, position: row.position, deleted_by: row.deletedBy, deleted_at: new Date().toISOString() })),
        { onConflict: 'slug' },
      );
      fail('Recording deleted games', error);
    },

    async forgetDeletions(slugs) {
      const { error } = await admin.from('portfolio_deletions').delete().in('slug', slugs);
      fail('Forgetting restored games', error);
    },

    async announce() {
      const { error } = await admin.rpc('portfolio_announce_site');
      if (error) console.error(`Announcing the site: ${error.message}`);
    },
  };
}
