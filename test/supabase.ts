/**
 * Enough of a Supabase client for the connector's store (career/store.ts) to run for real in the
 * tests: its function calls go to the test database, and its buckets are a map in memory.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Draft } from '../supabase/functions/career/draft.ts';
import type { Schema } from '../supabase/functions/career/site.ts';
import type { WordLists } from '../supabase/functions/portfolio/words.ts';

type Run = (sql: string, params: unknown[]) => Promise<{ r: unknown }[]>;

/** The person's own client. `before` runs ahead of each call, with the function's name. */
export const userClient = (run: Run, before?: (name: string) => Promise<unknown>) =>
  ({
    // The only tables read as such here are the career files, with no change waiting on any, and their comments.
    from: () => ({
      select: () => ({
        eq: () => ({ in: async () => ({ data: [], error: null }) }),
        in: (_: string, paths: string[]) => ({ eq: () => ({ order: async () => ({ data: (await run(`select coalesce(jsonb_agg(to_jsonb(n) order by n.created_at), '[]') as r from public.context_notes n where n.path = any ($1) and not n.done`, [paths]))[0]!.r, error: null }) }) }),
        order: () => {
          const read = async (paths: string[] | null) => ({ data: (await run(`select coalesce(jsonb_agg(jsonb_build_object('path', f.path, 'content', f.content, 'version', f.version) order by f.path), '[]') as r from public.context_files f where $1::text[] is null or f.path = any ($1)`, [paths]))[0]!.r, error: null });
          return { in: (_: string, paths: string[]) => read(paths), then: (done: (all: unknown) => unknown, failed: (problem: unknown) => unknown) => read(null).then(done, failed) };
        },
      }),
    }),
    async rpc(name: string, args: Record<string, unknown>) {
      await before?.(name);
      const given = Object.entries(args).filter(([, value]) => value !== undefined);
      try {
        const [row] = await run(`select public.${name}(${given.map(([key], index) => `${key} => $${index + 1}`).join(', ')}) as r`, given.map(([, value]) => value));
        return { data: row!.r, error: null };
      } catch (problem) {
        const { message, code, detail } = problem as Error & { code?: string; detail?: string };
        return { data: null, error: { message, code, details: detail } };
      }
    },
  }) as unknown as SupabaseClient;

/** The secret key's client: the words to avoid and the buckets, as "bucket/name". */
export const adminClient = (lists: WordLists, objects: Map<string, unknown>) =>
  ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({ single: async () => ({ data: { words: lists.never }, error: null }) }),
        order: async () => ({ data: table === 'portfolio_companies' ? lists.companies : [], error: null }),
      }),
    }),
    storage: {
      from: (bucket: string) => ({
        async copy(from: string, to: string) {
          if (!objects.has(`${bucket}/${from}`)) return { data: null, error: { message: `${from} isn't there` } };
          return this.upload(to, objects.get(`${bucket}/${from}`));
        },
        async download(from: string) {
          const content = objects.get(`${bucket}/${from}`);
          return content === undefined ? { data: null, error: { message: `${from} isn't there` } } : { data: new Blob([content as Uint8Array<ArrayBuffer>]), error: null };
        },
        async upload(to: string, content: unknown, { upsert = false } = {}) {
          if (!upsert && objects.has(`${bucket}/${to}`)) return { data: null, error: { message: 'The resource already exists' } };
          objects.set(`${bucket}/${to}`, content);
          return { data: {}, error: null };
        },
        async remove(names: string[]) {
          for (const name of names) objects.delete(`${bucket}/${name}`);
          return { data: [], error: null };
        },
      }),
    },
  }) as unknown as SupabaseClient;

/** A draft branch from its files' texts, by path, and what its last build said about the site. */
export function draftOf(files: Map<string, string>, schema: Schema | null = null): Draft & { sha(path: string): string } {
  const sha = (path: string) => [...`${path}\n${files.get(path)}`].reduce((all, letter) => (Math.imul(all, 31) + letter.charCodeAt(0)) >>> 0, 7).toString(16).padStart(40, '0');
  const text = async (of: string) => files.get([...files.keys()].find((path) => sha(path) === of)!)!;
  return { sha, text, files: async () => new Map([...files.keys()].map((path) => [path, sha(path)])), bytes: async (of) => new TextEncoder().encode(await text(of)), schema: async () => schema };
}
