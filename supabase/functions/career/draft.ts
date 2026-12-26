/**
 * The portfolio's games as the draft branch has them, for the pages and pictures with no saved
 * change in the panel. Reads only. Commits stay with the portfolio function, for the Owner.
 */
import type { GitHubApi } from '../portfolio/github.ts';
import { ASSETS, DRAFT, MAIN } from '../portfolio/actions.ts';
import type { Schema } from './site.ts';

export interface Draft {
  /** The blob SHA of every file, by path. */
  files(): Promise<Map<string, string>>;
  text(sha: string): Promise<string>;
  bytes(sha: string): Promise<Uint8Array<ArrayBuffer>>;
  /** What the site says about its content, as the draft's last build left it. Null until there was one. */
  schema(): Promise<Schema | null>;
}

/** What was read before. A commit's files and a blob's text never change, so neither gets old. */
const trees = new Map<string, Map<string, string>>();
const texts = new Map<string, string>();
const KEPT = 200;
const keep = <T>(kept: Map<string, T>, key: string, value: T, most: number): T => {
  if (kept.size >= most) kept.delete(kept.keys().next().value!);
  kept.set(key, value);
  return value;
};

const decoded = (base64: string) => Uint8Array.from(atob(base64.replace(/\s/g, '')), (letter) => letter.charCodeAt(0));

export function gitHubDraft(gh: Pick<GitHubApi, 'branchSha' | 'files' | 'blob'>): Draft {
  const treeAt = async (sha: string) => trees.get(sha) ?? keep(trees, sha, new Map([...(await gh.files(sha)).values()].map((file) => [file.path, file.sha])), 4);
  const text = async (sha: string) => texts.get(sha) ?? keep(texts, sha, new TextDecoder().decode(decoded(await gh.blob(sha))), KEPT);
  return {
    async files() {
      const sha = (await gh.branchSha(DRAFT)) ?? (await gh.branchSha(MAIN));
      if (!sha) throw new Error('The portfolio has no branch to read');
      return treeAt(sha);
    },
    text,
    async schema() {
      const built = await gh.branchSha(ASSETS);
      const sha = built && (await treeAt(built)).get('editor-schema.json');
      return sha ? (JSON.parse(await text(sha)) as Schema) : null;
    },
    async bytes(sha) {
      return decoded(await gh.blob(sha));
    },
  };
}
