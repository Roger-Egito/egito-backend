/**
 * The allowlist of portfolio paths lives twice: portfolio_path_role() in the migration
 * decides what can be saved, and requiredRole() in the Edge Function checks the commit
 * again. This runs both on the same paths, so changing one without the other fails here.
 */
import { beforeAll, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { requiredRole } from '../supabase/functions/portfolio/logic.ts';
import { freshDb } from './db.ts';

const PATHS = [
  // Games
  'src/content/games/order.json',
  'src/content/games/hero.json',
  'src/content/games/cursed-blight.mdx',
  'src/content/games/cursed-blight.webp',
  'src/content/games/cursed-blight.mp4',
  'src/content/games/covid-35.mdx',
  'src/content/games/cursed-blight/chest.webp',
  'src/content/games/survival-sandbox/gameplay.mp4',
  'src/content/games/hotel-77/red_hallway.webp',
  // Settings
  'src/config/theme.json',
  'src/config/site.json',
  'src/config/tags.json',
  'src/config/cvs.json',
  'src/assets/tags/profile.webp',
  'src/assets/tags/ludomancer-mark.webp',
  'src/assets/banner.webp',
  'public/Roger_Egito_CV.pdf',
  'public/Roger_Egito_CV_Game_Designer.pdf',
  // Nobody
  '',
  'order.json',
  'package.json',
  '.github/workflows/deploy.yml',
  'src/config/theme.ts',
  'src/config/private.ts',
  'src/config/tags.ts',
  'src/config/tags.json.ts',
  'src/assets/tags/ludomancer.svg',
  'src/assets/tags/ludomancer-mark.png',
  'src/assets/tags/Ludomancer.webp',
  'src/assets/tags/deep/logo.webp',
  'src/assets/tags/../logo.webp',
  'src/assets/tags/.webp',
  'src/assets/tags/logo.webp\n',
  'src/assets/hero/destrua-720.mp4',
  'src/config/hero.json',
  'src/content/games/hero.json.mdx',
  'src/assets/banner.png',
  'src/content/games/cursed-blight.png',
  'src/content/games/cursed-blight.json',
  'src/content/games/Cursed-Blight.mdx',
  'src/content/games/-cursed.mdx',
  'src/content/games/cursed--blight.mdx',
  'src/content/games/cursed-blight/chest.mdx',
  'src/content/games/cursed-blight/deep/chest.webp',
  'src/content/games/cursed-blight/.hidden.webp',
  'src/content/games/../../.github/workflows/deploy.yml',
  'src/content/games/cursed-blight/../../../package.json',
  'src/content/games/./order.json',
  '/src/content/games/order.json',
  'src\\content\\games\\order.json',
  'src/content/games/order.json\n',
  'src/content/games/cursed-blight.mdx\nx',
  'public/../src/config/theme.json',
  'public/sub/cv.pdf',
  'public/CNAME',
  'public/.pdf',
];

let db: PGlite;
beforeAll(async () => {
  db = await freshDb();
});

test.each(PATHS.map((path) => [JSON.stringify(path), path]))('%s gets the same answer in SQL and in the function', async (_label, path) => {
  const { rows } = await db.query<{ role: string | null }>('select public.portfolio_path_role($1) as role', [path]);
  expect(requiredRole(path)).toBe(rows[0].role);
});

test('the list covers every answer', () => {
  const answers = new Set(PATHS.map(requiredRole));
  expect(answers).toEqual(new Set(['editor', 'admin', null]));
});
