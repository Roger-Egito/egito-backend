/**
 * The portfolio function's pure rules (supabase/functions/portfolio/logic.ts).
 */
import { describe, expect, test } from 'vitest';
import {
  ACTION_ROLE,
  type Change,
  atLeast,
  changedBetween,
  checksState,
  commitMessage,
  conflicts,
  deletedGames,
  formatOrder,
  fromBase64,
  gameFiles,
  gameOf,
  heroReady,
  insertAt,
  isAction,
  isEditableText,
  requiredRole,
  isSlug,
  mergeHistory,
  nameOf,
  parseOrder,
  titleOf,
  toBase64,
  type TreeFile,
  treeEntries,
} from '../supabase/functions/portfolio/logic.ts';

const sha = (c: string) => c.repeat(40);
const change = (path: string, kind: Change['kind'] = 'text', extra: Partial<Change> = {}): Change => ({
  path,
  kind,
  content: kind === 'text' ? 'x' : null,
  baseSha: null,
  updatedBy: 'ana',
  updatedAt: '2026-11-26T10:00:00Z',
  approvedAt: null,
  cv: null,
  ...extra,
});
const treeOf = (files: Record<string, string>) =>
  new Map<string, TreeFile>(Object.entries(files).map(([path, s]) => [path, { path, sha: s, mode: '100644' }]));

describe('roles and actions', () => {
  test('each role is at least itself and the roles below it', () => {
    expect(atLeast('owner', 'admin')).toBe(true);
    expect(atLeast('admin', 'admin')).toBe(true);
    expect(atLeast('moderator', 'admin')).toBe(false);
    expect(atLeast('editor', 'editor')).toBe(true);
    expect(atLeast(null, 'editor')).toBe(false);
  });

  test('every member restores, owner and admin read analytics, only the owner commits and publishes', () => {
    const can = (role: 'owner' | 'admin' | 'moderator' | 'editor') =>
      Object.entries(ACTION_ROLE).filter(([, least]) => atLeast(role, least)).map(([action]) => action).sort();
    expect(can('owner')).toEqual(['analytics', 'commit', 'content', 'history', 'pending', 'publish', 'restore', 'status', 'version', 'words']);
    expect(can('admin')).toEqual(['analytics', 'content', 'history', 'pending', 'restore', 'status', 'version', 'words']);
    expect(can('moderator')).toEqual(['content', 'history', 'pending', 'restore', 'status', 'version', 'words']);
    expect(can('editor')).toEqual(['content', 'history', 'pending', 'restore', 'status', 'version', 'words']);
  });

  test('only known actions', () => {
    expect(isAction('commit')).toBe(true);
    expect(isAction('merge')).toBe(false);
    expect(isAction(undefined)).toBe(false);
  });
});

describe('paths', () => {
  test('a path belongs to its game', () => {
    expect(gameOf('src/content/games/cursed-blight.mdx')).toBe('cursed-blight');
    expect(gameOf('src/content/games/cursed-blight.mp4')).toBe('cursed-blight');
    expect(gameOf('src/content/games/cursed-blight/chest.webp')).toBe('cursed-blight');
    expect(gameOf('src/content/games/order.json')).toBe(null);
    expect(gameOf('src/content/games/hero.json')).toBe(null);
    expect(gameOf('src/config/theme.json')).toBe(null);
    // Any page can use the shared folder's files, so they're no game's.
    expect(gameOf('src/content/games/shared/logo.webp')).toBe(null);
    expect(requiredRole('src/content/games/shared/logo.webp')).toBe('editor');
  });

  test('any member may change the hero games, like the order', () => {
    expect(requiredRole('src/content/games/hero.json')).toBe('editor');
    expect(requiredRole('src/content/games/order.json')).toBe('editor');
  });

  test("a game's files are its page, cover, clip and folder, not a game with a longer slug", () => {
    const paths = [
      'src/content/games/hotel-77.mdx',
      'src/content/games/hotel-77.webp',
      'src/content/games/hotel-77/lobby.webp',
      'src/content/games/hotel-777.mdx',
      'src/content/games/hotel-77-remake.mdx',
      'src/content/games/order.json',
    ];
    expect(gameFiles('hotel-77', paths)).toEqual(['src/content/games/hotel-77.mdx', 'src/content/games/hotel-77.webp', 'src/content/games/hotel-77/lobby.webp']);
  });

  test('the panel edits pages and the JSON files as text', () => {
    expect(isEditableText('src/content/games/destrua.mdx')).toBe(true);
    expect(isEditableText('src/content/games/order.json')).toBe(true);
    expect(isEditableText('src/config/cvs.json')).toBe(true);
    expect(isEditableText('src/content/games/destrua.webp')).toBe(false);
    expect(isEditableText('src/config/tags.json')).toBe(true);
    expect(isEditableText('src/config/tags.ts')).toBe(false);
  });

  test('slugs are lowercase words with single hyphens', () => {
    expect(isSlug('vivenciando-o-passado')).toBe(true);
    expect(isSlug('../x')).toBe(false);
    expect(isSlug('Destrua')).toBe(false);
    expect(isSlug(3)).toBe(false);
  });
});

describe('building the commit', () => {
  test('a file that moved on since it was opened is a conflict', () => {
    const tree = treeOf({ 'src/content/games/a.mdx': sha('1'), 'src/content/games/b.mdx': sha('2') });
    const changes = [
      change('src/content/games/a.mdx', 'text', { baseSha: sha('1') }),
      change('src/content/games/b.mdx', 'text', { baseSha: sha('9') }),
      change('src/content/games/c.mdx', 'text', { baseSha: null }),
      change('src/content/games/b.webp', 'delete', { baseSha: sha('3') }),
    ];
    expect(conflicts(changes, tree)).toEqual(['src/content/games/b.mdx']);
  });

  test('a new file conflicts once someone else created it', () => {
    expect(conflicts([change('src/content/games/a.mdx')], treeOf({ 'src/content/games/a.mdx': sha('1') }))).toEqual(['src/content/games/a.mdx']);
  });

  test('text goes inline, uploads by blob, deletes as a null SHA, and modes are kept', () => {
    const tree = new Map<string, TreeFile>([
      ['src/content/games/a.mdx', { path: 'src/content/games/a.mdx', sha: sha('1'), mode: '100755' }],
      ['src/content/games/b.webp', { path: 'src/content/games/b.webp', sha: sha('2'), mode: '100644' }],
    ]);
    const entries = treeEntries(
      [
        change('src/content/games/a.mdx', 'text', { content: 'new' }),
        change('src/content/games/c.webp', 'file'),
        change('src/content/games/b.webp', 'delete'),
        change('src/content/games/gone.webp', 'delete'),
      ],
      tree,
      new Map([['src/content/games/c.webp', sha('c')]]),
    );
    expect(entries).toEqual([
      { path: 'src/content/games/a.mdx', mode: '100755', type: 'blob', content: 'new' },
      { path: 'src/content/games/c.webp', mode: '100644', type: 'blob', sha: sha('c') },
      { path: 'src/content/games/b.webp', mode: '100644', type: 'blob', sha: null },
    ]);
  });

  test('an upload without a blob stops the commit', () => {
    expect(() => treeEntries([change('src/content/games/c.webp', 'file')], new Map(), new Map())).toThrow(/No blob/);
  });
});

describe('the order', () => {
  test('parses a list of slugs and nothing else', () => {
    expect(parseOrder('["a", "b-c"]')).toEqual(['a', 'b-c']);
    expect(() => parseOrder('{"a": 1}')).toThrow(/list of slugs/);
    expect(() => parseOrder('["../a"]')).toThrow(/list of slugs/);
  });

  test('formats with two spaces and a final newline', () => {
    expect(formatOrder(['a', 'b'])).toBe('[\n  "a",\n  "b"\n]\n');
  });

  test('a restored game goes back to its place, or to the end if the list got shorter', () => {
    expect(insertAt(['a', 'b', 'c'], 'x', 1)).toEqual(['a', 'x', 'b', 'c']);
    expect(insertAt(['a'], 'x', 5)).toEqual(['a', 'x']);
    expect(insertAt(['a', 'x', 'b'], 'x', 0)).toEqual(['x', 'a', 'b']);
  });

  test('a deleted game remembers where it stood', () => {
    const changes = [
      change('src/content/games/b.mdx', 'delete', { updatedBy: 'ed' }),
      change('src/content/games/b.webp', 'delete'),
      change('src/content/games/zz.mdx', 'delete'),
      change('src/content/games/c/shot.webp', 'delete'),
    ];
    expect(deletedGames(changes, ['a', 'b', 'c'])).toEqual([
      { slug: 'b', position: 1, deletedBy: 'ed' },
      { slug: 'zz', position: 3, deletedBy: 'ana' },
    ]);
  });
});

describe('hero clips', () => {
  test('the games with encoded clips, once each, and nothing else in the folder', () => {
    expect(
      heroReady([
        'src/assets/hero/hotel-77-480.mp4',
        'src/assets/hero/hotel-77-1080.mp4',
        'src/assets/hero/cursed-blight-720.mp4',
        'src/assets/hero/notes.txt',
        'src/assets/hero/deep/destrua-720.mp4',
        'src/content/games/destrua-720.mp4',
      ]),
    ).toEqual(['cursed-blight', 'hotel-77']);
  });
});

describe('commit messages', () => {
  const names = new Map([['ana', 'Ana'], ['ed', 'Ed']]);
  const titles = new Map([['cursed-blight', 'Cursed Blight'], ['destrua', 'Destrua']]);
  const tree = treeOf({ 'src/content/games/cursed-blight.mdx': sha('1'), 'src/content/games/destrua.mdx': sha('2') });

  test("one game's page and media, by one person", () => {
    const changes = [change('src/content/games/cursed-blight.mdx'), change('src/content/games/cursed-blight/chest.webp', 'file')];
    expect(commitMessage(changes, tree, titles, names)).toBe('Update Cursed Blight page (Ana)');
  });

  test('two parts by two people', () => {
    const changes = [change('src/content/games/destrua.mdx', 'delete', { updatedBy: 'ed' }), change('src/content/games/order.json')];
    expect(commitMessage(changes, tree, titles, names)).toBe('Reorder games and delete Destrua page (Ana, Ed)');
  });

  test('the hero games', () => {
    expect(commitMessage([change('src/content/games/hero.json')], tree, titles, names)).toBe('Change the hero games (Ana)');
    expect(commitMessage([change('src/content/games/shared/logo.webp', 'file')], tree, titles, names)).toBe('Update shared media (Ana)');
  });

  test('the tags and their logos count as one', () => {
    const changes = [change('src/config/tags.json'), change('src/assets/tags/new-client.webp', 'file')];
    expect(commitMessage(changes, tree, titles, names)).toBe('Update tags (Ana)');
  });

  test('a new game, by slug when it has no title', () => {
    expect(commitMessage([change('src/content/games/new-game.mdx')], tree, titles, names)).toBe('Add new-game page (Ana)');
  });

  test('many parts are counted', () => {
    const changes = [change('src/config/theme.json'), change('src/config/site.json'), change('public/Roger_Egito_CV.pdf', 'file'), change('src/assets/banner.webp', 'file')];
    expect(commitMessage(changes, tree, titles, names)).toBe('Update 4 parts of the site (Ana)');
  });

  test('a change by someone no longer around names nobody', () => {
    expect(commitMessage([change('src/config/theme.json', 'text', { updatedBy: null })], tree, titles, names)).toBe('Update theme colors');
  });

  test('titles come from the frontmatter', () => {
    expect(titleOf('---\norder: 10\ntitle: Cursed Blight\nimg: ./x.webp\n---\n\nBody')).toBe('Cursed Blight');
    expect(titleOf('---\r\ntitle: "Hotel 77"\r\n---\r\n')).toBe('Hotel 77');
    expect(titleOf('No frontmatter\ntitle: Nope')).toBe(null);
  });

  test("a member's name is their display name, else their email's local part", () => {
    expect(nameOf({ displayName: ' Ana ', email: 'a@x.com' })).toBe('Ana');
    expect(nameOf({ displayName: '', email: 'ana.s@x.com' })).toBe('ana.s');
  });
});

describe('checks and bytes', () => {
  test('the checks state of a run', () => {
    expect(checksState(undefined)).toBe('missing');
    expect(checksState({ status: 'in_progress', conclusion: null, html_url: '' })).toBe('pending');
    expect(checksState({ status: 'completed', conclusion: 'success', html_url: '' })).toBe('success');
    expect(checksState({ status: 'completed', conclusion: 'cancelled', html_url: '' })).toBe('failure');
  });

  test('base64 round-trips bytes larger than one chunk, and reads GitHub\'s wrapped lines', () => {
    const bytes = new Uint8Array(100_000).map((_, i) => (i * 7) % 256);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    expect(new TextDecoder().decode(fromBase64('aGVs\nbG8=\n'))).toBe('hello');
  });
});

describe('history', () => {
  const entry = (sha: string, date: string) => ({ sha, message: sha, author: 'Roger', date, url: '' });

  test('merges several paths\' commits newest first, each once, up to the limit', () => {
    const page = [entry('c', '2026-03-03T00:00:00Z'), entry('a', '2026-01-01T00:00:00Z')];
    const folder = [entry('c', '2026-03-03T00:00:00Z'), entry('b', '2026-02-02T00:00:00Z')];
    expect(mergeHistory([page, folder], 10).map((e) => e.sha)).toEqual(['c', 'b', 'a']);
    expect(mergeHistory([page, folder], 2).map((e) => e.sha)).toEqual(['c', 'b']);
  });

  test('finds what changed between two trees, among the paths kept', () => {
    const file = (path: string, sha: string) => [path, { path, sha, mode: '100644' }] as const;
    const before = new Map([file('a.mdx', '1'), file('b.mdx', '2'), file('c.mdx', '3'), file('x.ts', '4')]);
    const after = new Map([file('a.mdx', '1'), file('b.mdx', '9'), file('d.mdx', '5'), file('x.ts', '8')]);
    expect(changedBetween(before, after, (path) => path.endsWith('.mdx'))).toEqual([
      { path: 'b.mdx', status: 'modified' },
      { path: 'c.mdx', status: 'removed' },
      { path: 'd.mdx', status: 'added' },
    ]);
  });
});
