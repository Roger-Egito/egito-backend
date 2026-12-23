-- Companies with words of their own to avoid. Admins pick them in the panel, and each one
-- has its list, so the code, which is public, names no company and no word.
create table public.portfolio_companies (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  -- Other ways a text names it, like its tag. Its words are only looked for where it's named.
  aliases text[] not null default '{}',
  words text[] not null default '{}',
  -- Whether it has to approve what a CV says about it, in writing.
  approves boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index portfolio_companies_name on public.portfolio_companies (lower(name));

-- The one list there was moves to a company, to be renamed in the panel.
insert into public.portfolio_companies (name, words, approves)
select 'Studio', words, true from public.cv_rules where kind = 'studio' and words <> '{}';
delete from public.cv_rules where kind = 'studio';
alter table public.cv_rules drop constraint cv_rules_kind_check, add check (kind = 'never');

alter table public.portfolio_companies enable row level security;
revoke all on public.portfolio_companies from anon, authenticated, service_role;
grant select, insert (name, aliases), update (name, aliases, words, approves), delete on public.portfolio_companies to authenticated;
create policy "admins manage companies" on public.portfolio_companies for all to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));
-- The portfolio function looks for the words for members who can't read them.
grant select on public.portfolio_companies to service_role;
