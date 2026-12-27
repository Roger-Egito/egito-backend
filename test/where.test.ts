/**
 * Supabase refuses an update or delete without a where when it comes through the Data API, inside a
 * function too (its safeupdate extension). PGlite doesn't have that, so this reads the functions instead.
 */
import { expect, test } from 'vitest';
import { freshDb } from './db.ts';

const CHANGES = /\b(update\s+(only\s+)?[\w."]+(\s+(as\s+)?\w+)?\s+set|delete\s+from)\b/i;

/** The updates and deletes of some SQL that have no where of their own. */
function withoutWhere(sql: string): string[] {
  const found: string[] = [];
  const check = (part: string) => {
    for (const statement of part.split(';')) {
      const at = statement.search(CHANGES);
      if (at >= 0 && !/\bwhere\b/i.test(statement.slice(at))) found.push(statement.slice(at).replace(/\s+/g, ' ').trim());
    }
    return ' ';
  };
  let rest = sql.replace(/--.*$|'(?:[^']|'')*'/gm, ' ');
  // From the inside out, so the where of a subquery doesn't count for what's around it.
  for (let before = ''; before !== rest; ) {
    before = rest;
    rest = rest.replace(/\(([^()]*)\)/g, (_, inside: string) => check(inside));
  }
  check(rest);
  return found;
}

test('finds the ones without a where', () => {
  expect(withoutWhere('update public.a set b = (select c from d where e); delete from a;')).toEqual(['update public.a set b =', 'delete from a']);
  expect(withoutWhere('with gone as (delete from a returning b) select b from gone where b')).toEqual(['delete from a returning b']);
  expect(withoutWhere(`update a x set b = 'c;' where true; insert into a values (1) on conflict (b) do update set b = 2; select 1 from a for update; -- delete from a`)).toEqual([]);
});

test('every function says which rows it changes', async () => {
  const db = await freshDb();
  const { rows } = await db.query<{ name: string; body: string }>(`select p.proname as name, p.prosrc as body from pg_proc p where p.pronamespace = 'public'::regnamespace`);
  await db.close();
  expect(rows.length).toBeGreaterThan(50);
  expect(rows.flatMap(({ name, body }) => withoutWhere(body).map((statement) => `${name}: ${statement}`))).toEqual([]);
});
