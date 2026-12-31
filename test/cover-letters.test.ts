/** Cover letters in the CV library: what they're for, their layouts, and the ones that are only text. */
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { freshDb } from './db.ts';

const OWNER = '00000000-0000-0000-0000-00000000000a';

let db: PGlite;

async function as<T>(sql: string, params: unknown[] = []) {
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [OWNER]);
  await db.exec('set role authenticated');
  const { rows } = await db.query<T>(sql, params);
  await db.exec('reset role');
  return rows;
}
const refused = async (run: () => Promise<unknown>, message: RegExp) => {
  await db.exec('savepoint attempt');
  await expect(run()).rejects.toThrow(message);
  await db.exec('rollback to savepoint attempt');
};
interface Doc {
  id: string;
  purpose: string;
  is_text: boolean;
  frozen_at: Date | null;
}
const add = async (fields: Record<string, unknown>) => {
  const all = { kind: 'cv', name: 'One', content: 'text', ...fields };
  const names = Object.keys(all);
  return (await as<Doc>(`insert into public.cv_documents (${names.join(', ')}) values (${names.map((_, at) => `$${at + 1}`).join(', ')}) returning *`, Object.values(all)))[0]!;
};
const doc = async (id: string) => (await db.query<Doc>('select * from public.cv_documents where id = $1', [id])).rows[0]!;
const forLetters = () => add({ kind: 'layout', name: 'Letters', content: '#let sm = 9pt\n#let letter(body) = body\n' });
const forCvs = () => add({ kind: 'layout', name: 'CVs', content: '#let cv(body) = body\n' });

beforeAll(async () => {
  db = await freshDb();
  await db.query(`insert into auth.users (id, email) values ($1, 'o@x.com')`, [OWNER]);
  await db.query(`insert into public.portfolio_members (user_id, role) values ($1, 'owner')`, [OWNER]);
});
beforeEach(() => db.exec('begin'));
afterEach(() => db.exec('rollback'));

describe('what one is for', () => {
  test('is said, or follows its layout, the one it copies, or what the layout defines', async () => {
    const [letters, cvs] = [await forLetters(), await forCvs()];
    expect([letters.purpose, cvs.purpose]).toEqual(['letter', 'cv']);
    expect((await add({})).purpose).toBe('cv');
    expect((await add({ purpose: 'letter' })).purpose).toBe('letter');
    const letter = await add({ layout_id: letters.id });
    expect(letter.purpose).toBe('letter');
    expect((await add({ copied_from: letter.id })).purpose).toBe('letter');
    expect((await add({ kind: 'layout', purpose: 'letter' })).purpose).toBe('letter');
  });

  test('has to be what its layout is for', async () => {
    const [letters, cvs] = [await forLetters(), await forCvs()];
    await refused(() => add({ purpose: 'cv', layout_id: letters.id }), /That layout is for cover letters, and this is a CV/);
    await refused(() => add({ purpose: 'letter', layout_id: cvs.id }), /That layout is for CVs, and this is a cover letter/);
    const cv = await add({ layout_id: cvs.id });
    await refused(() => as('update public.cv_documents set layout_id = $2 where id = $1', [cv.id, letters.id]), /for cover letters/);
    await refused(() => as(`update public.cv_documents set purpose = 'letter' where id = $1`, [cv.id]), /for CVs/);
    await refused(() => as(`update public.cv_documents set purpose = 'letter' where id = $1`, [cvs.id]), /in use/);
  });

  test('can change while nothing depends on it, and not once it was sent', async () => {
    const one = await add({});
    await as(`update public.cv_documents set purpose = 'letter' where id = $1`, [one.id]);
    expect((await doc(one.id)).purpose).toBe('letter');
    await as(`select public.cv_freeze($1, 1, 'A studio')`, [one.id]);
    await refused(() => as(`update public.cv_documents set purpose = 'cv' where id = $1`, [one.id]), /was sent/);
  });

  test('keeps a letter off the site', async () => {
    const letter = await add({ purpose: 'letter' });
    await refused(() => as(`select public.cv_put_on_site($1, 'public/a.pdf', 1, null, null)`, [letter.id]), /Only a CV can go on the site/);
    const cv = await add({});
    await as(`select public.cv_put_on_site($1, 'public/a.pdf', 1, null, null)`, [cv.id]);
    await refused(() => as(`update public.cv_documents set purpose = 'letter' where id = $1`, [cv.id]), /waiting to go there/);
  });

  test('is on its card in Changes', async () => {
    const letter = await add({ purpose: 'letter', is_text: true });
    await as('select public.cv_push($1, 1, $2, $3, $4)', [letter.id, JSON.stringify([[[4, 'text more']]]), 'text more', 'x']);
    expect((await as<{ cards: object[] }>('select public.cv_waiting() as cards'))[0]!.cards).toMatchObject([{ document_id: letter.id, kind: 'cv', purpose: 'letter' }]);
  });
});

describe('a letter that is only text', () => {
  test('is a letter with no layout, and its copies are too', async () => {
    const text = await add({ is_text: true });
    expect(text).toMatchObject({ purpose: 'letter', is_text: true });
    expect(await add({ copied_from: text.id })).toMatchObject({ purpose: 'letter', is_text: true });
    await refused(async () => add({ is_text: true, layout_id: (await forLetters()).id }), /no layout/);
    await refused(() => add({ is_text: true, purpose: 'cv' }), /cv_documents_text/);
    await refused(() => add({ is_text: true, kind: 'layout' }), /cv_documents_text/);
    const letters = await forLetters();
    await refused(() => as('update public.cv_documents set layout_id = $2 where id = $1', [text.id, letters.id]), /no layout/);
  });

  test('can be made from one with a page, and locked as sent', async () => {
    const letter = await add({ layout_id: (await forLetters()).id });
    const text = await add({ is_text: true, copied_from: letter.id, content: 'Hi team' });
    expect(text.is_text).toBe(true);
    await as(`select public.cv_freeze($1, 1, 'A studio')`, [text.id]);
    expect((await doc(text.id)).frozen_at).not.toBeNull();
  });
});

test('the emails from before there were any become emails, and other letters stay letters', async () => {
  const old = await freshDb({
    of: '20270117000000_old_emails.sql',
    run: async (at) => {
      await at.query(`insert into auth.users (id, email) values ($1, 'o@x.com')`, [OWNER]);
      await at.query(`insert into public.portfolio_members (user_id, role) values ($1, 'owner')`, [OWNER]);
      await at.query(`select set_config('request.jwt.claim.sub', $1, false)`, [OWNER]);
      await at.exec(`insert into public.cv_documents (kind, purpose, is_text, name, content) values
        ('cv', 'letter', true, 'An email', E'Subject: Hello\n\nHi team'), ('cv', 'letter', true, 'For a form', 'Hi team'), ('cv', 'letter', true, 'Sent', E'Subject: Hello\n\nHi');
        select public.cv_freeze(id, 1, 'A studio') from public.cv_documents where name = 'Sent'`);
    },
  });
  try {
    const { rows } = await old.query('select name, purpose, content, version, updated_by from public.cv_documents order by name');
    expect(rows).toEqual([
      { name: 'An email', purpose: 'email', content: 'To: \nCc: \nAttachments: \nSubject: Hello\n\nHi team', version: 2, updated_by: OWNER },
      { name: 'For a form', purpose: 'letter', content: 'Hi team', version: 1, updated_by: OWNER },
      { name: 'Sent', purpose: 'letter', content: 'Subject: Hello\n\nHi', version: 1, updated_by: OWNER },
    ]);
  } finally {
    await old.close();
  }
});
