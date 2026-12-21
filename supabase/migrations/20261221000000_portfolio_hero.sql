-- The games that play behind the portfolio's hero, src/content/games/hero.json, become
-- editable at the same level as the game order, so deleting a game can also take it out
-- of the hero. The rest of the allowlist is unchanged. requiredRole() in the portfolio
-- function holds the same list, and test/portfolio-paths.test.ts keeps the two in step.

create or replace function public.portfolio_path_role(path text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    -- Games: the order, the hero's games, each game's page, cover (.webp) and hover clip
    -- (.mp4), and the images and videos in its folder.
    when path in ('src/content/games/order.json', 'src/content/games/hero.json')
      or path ~ '^src/content/games/[a-z0-9]+(-[a-z0-9]+)*\.(mdx|webp|mp4)$'
      or path ~ '^src/content/games/[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+([_-][a-z0-9]+)*\.(webp|mp4)$'
      then 'editor'
    -- Site settings: theme, site info, the CV list and its PDFs, the header background.
    when path in ('src/config/theme.json', 'src/config/site.json', 'src/config/cvs.json', 'src/assets/banner.webp')
      or path ~ '^public/[A-Za-z0-9]+([_-][A-Za-z0-9]+)*\.pdf$'
      then 'admin'
  end;
$$;
