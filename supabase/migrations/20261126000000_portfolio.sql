-- The portfolio admin panel (roger-egito.github.io/admin/): who may edit the portfolio,
-- and the edits saved but not yet committed to its draft branch.
--
-- Portfolio roles have nothing to do with Wander's profiles.is_admin. Being an admin in
-- one grants nothing in the other, which is why every check below reads
-- portfolio_members and never profiles.
--
-- Roles, highest first: owner (only one), admin, moderator, editor. Each role manages only
-- the roles below it, through portfolio_set_role(). The owner row is set by hand in the
-- SQL editor (see the README).
--
-- Who may change which file of the portfolio repo is decided in one place,
-- portfolio_path_role(), and both the saved changes and the media bucket are gated by it.
-- The Edge Function (supabase/functions/portfolio) commits what's saved, and checks every
-- path again against its own copy of the allowlist, which a test keeps identical to this
-- one.
--
-- Row Level Security is on before any row exists, and the grants below are the whole list
-- of what the panel may do (the Data API doesn't grant new tables automatically here).

-- Roles ------------------------------------------------------------------------------

create table public.portfolio_members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'moderator', 'editor')),
  email text,
  display_name text not null default '' check (char_length(display_name) <= 80),
  added_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now()
);

-- Only one owner.
create unique index portfolio_members_one_owner on public.portfolio_members (role) where role = 'owner';

alter table public.portfolio_members enable row level security;

-- A role as a number, so "outranks" is a comparison. No role is 0.
create function public.portfolio_rank(role text)
returns int
language sql
immutable
set search_path = ''
as $$
  select case role when 'owner' then 4 when 'admin' then 3 when 'moderator' then 2 when 'editor' then 1 else 0 end;
$$;

-- The caller's role, or null. Security definer so the policies on portfolio_members can
-- use it without querying the table they protect (which would recurse).
create function public.portfolio_my_role()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select role from public.portfolio_members where user_id = (select auth.uid());
$$;

revoke all on public.portfolio_members from anon, authenticated;
grant select on public.portfolio_members to authenticated;

-- Members see every member, so the People tab can list them. There are no insert, update
-- or delete grants: roles change only through portfolio_set_role().
create policy "members read members" on public.portfolio_members
  for select to authenticated
  using ((select public.portfolio_my_role()) is not null);

-- Access requests ----------------------------------------------------------------------

-- Someone signed in with no role asks for access here. The list of people who can be
-- given a role is this table, never auth.users, so Wander's players stay invisible.
create table public.portfolio_requests (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  -- From the session, never typed by the requester.
  email text default auth.email(),
  display_name text not null default '' check (char_length(display_name) <= 80),
  requested_at timestamptz not null default now()
);

alter table public.portfolio_requests enable row level security;

revoke all on public.portfolio_requests from anon, authenticated;
grant select on public.portfolio_requests to authenticated;
-- Column grant: user_id, email and requested_at come from their defaults.
grant insert (display_name) on public.portfolio_requests to authenticated;

create policy "request access for yourself" on public.portfolio_requests
  for insert to authenticated
  with check (user_id = (select auth.uid()) and (select public.portfolio_my_role()) is null);

-- The requester sees their own request (so the panel can say it's pending), moderators
-- and above see them all.
create policy "read own request, or all from moderator up" on public.portfolio_requests
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or public.portfolio_rank((select public.portfolio_my_role())) >= public.portfolio_rank('moderator')
  );

-- Giving, changing and removing roles ---------------------------------------------------

-- The caller must outrank the target's current role, the new one, and editor: having no
-- role sits below editor, but deciding who gets in is managing editors, which editors
-- can't do. owner is never given here, and null removes access. Since nobody outranks
-- themselves, nobody changes their own role, and the owner can't be removed or demoted
-- through the API. Either way the target's pending request is cleared, so null also
-- declines a request.
create function public.portfolio_set_role(target uuid, new_role text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_rank int := public.portfolio_rank(public.portfolio_my_role());
  target_role text;
begin
  if caller_rank = 0 then
    raise exception 'Only portfolio members can change roles' using errcode = '42501';
  end if;
  if new_role is not null and new_role not in ('admin', 'moderator', 'editor') then
    raise exception 'Role % can''t be given', new_role using errcode = '42501';
  end if;

  select role into target_role from public.portfolio_members where user_id = target;
  if caller_rank <= greatest(public.portfolio_rank(target_role), public.portfolio_rank(new_role), public.portfolio_rank('editor')) then
    raise exception 'You can only manage roles below your own' using errcode = '42501';
  end if;

  if new_role is null then
    delete from public.portfolio_members where user_id = target;
  else
    insert into public.portfolio_members (user_id, role, email, display_name, added_by)
    select u.id, new_role, u.email,
      left(coalesce(r.display_name, u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name', ''), 80),
      (select auth.uid())
    from auth.users u
    left join public.portfolio_requests r on r.user_id = u.id
    where u.id = target
    on conflict (user_id) do update
      set role = excluded.role, added_by = excluded.added_by, updated_at = now();
    if not found then
      raise exception 'No account with that id' using errcode = 'P0002';
    end if;
  end if;

  delete from public.portfolio_requests where user_id = target;
end;
$$;

revoke execute on function public.portfolio_set_role(uuid, text) from public, anon;
grant execute on function public.portfolio_set_role(uuid, text) to authenticated;

-- Which files can be changed ------------------------------------------------------------

-- The lowest role that may change a path of the portfolio repo, or null if nobody may.
-- Every pattern is anchored and its segments start with a letter or digit, so a path
-- can't climb out with "..". The Edge Function's requiredRole() is the same list (kept
-- in sync by test/portfolio-paths.test.ts).
create function public.portfolio_path_role(path text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    -- Games: the order, each game's page, cover (.webp) and hover clip (.mp4), and the
    -- images and videos in its folder.
    when path = 'src/content/games/order.json'
      or path ~ '^src/content/games/[a-z0-9]+(-[a-z0-9]+)*\.(mdx|webp|mp4)$'
      or path ~ '^src/content/games/[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+([_-][a-z0-9]+)*\.(webp|mp4)$'
      then 'editor'
    -- Site settings: theme, site info, the CV list and its PDFs, the header background.
    when path in ('src/config/theme.json', 'src/config/site.json', 'src/config/cvs.json', 'src/assets/banner.webp')
      or path ~ '^public/[A-Za-z0-9]+([_-][A-Za-z0-9]+)*\.pdf$'
      then 'admin'
  end;
$$;

create function public.portfolio_can_write(path text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select public.portfolio_path_role(path) is not null
    and public.portfolio_rank((select public.portfolio_my_role())) >= public.portfolio_rank(public.portfolio_path_role(path));
$$;

revoke execute on function public.portfolio_rank(text), public.portfolio_my_role(), public.portfolio_path_role(text), public.portfolio_can_write(text) from public, anon;
grant execute on function public.portfolio_rank(text), public.portfolio_my_role(), public.portfolio_path_role(text), public.portfolio_can_write(text) to authenticated;

-- Saved changes ------------------------------------------------------------------------

-- Edits saved in the panel and not yet committed, one row per repo path. A text change
-- holds the file's new content. A file change is an upload waiting in the portfolio-media
-- bucket under the same path. A delete removes the file. base_sha is the file's blob SHA
-- when it was opened (null for a new file): the commit refuses a file that changed since.
create table public.portfolio_changes (
  path text primary key check (public.portfolio_path_role(path) is not null),
  kind text not null check (kind in ('text', 'file', 'delete')),
  content text check (char_length(content) <= 500000),
  base_sha text check (base_sha ~ '^[0-9a-f]{40}$'),
  updated_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  -- Pages and JSON are text, media and PDFs are uploads. Config files and the header
  -- background can be replaced but not deleted, since the build needs them.
  check (case kind
    when 'text' then content is not null and path ~ '\.(mdx|json)$'
    when 'file' then content is null and path ~ '\.(webp|mp4|pdf)$'
    when 'delete' then content is null and path ~ '\.(mdx|webp|mp4|pdf)$' and path <> 'src/assets/banner.webp'
  end)
);

alter table public.portfolio_changes enable row level security;

-- Who saved last, and when, come from the session, not from the request.
create function public.portfolio_stamp_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_by := (select auth.uid());
  new.updated_at := now();
  return new;
end;
$$;

revoke execute on function public.portfolio_stamp_change() from public, anon, authenticated;

create trigger portfolio_stamp_change
  before insert or update on public.portfolio_changes
  for each row execute function public.portfolio_stamp_change();

revoke all on public.portfolio_changes from anon, authenticated;
grant select, delete on public.portfolio_changes to authenticated;
-- path is in the update grant because an upsert through the Data API sets every column
-- it was sent. The policies check the path either way.
grant insert (path, kind, content, base_sha), update (path, kind, content, base_sha) on public.portfolio_changes to authenticated;

create policy "members read changes" on public.portfolio_changes
  for select to authenticated
  using ((select public.portfolio_my_role()) is not null);

create policy "save allowed paths" on public.portfolio_changes
  for insert to authenticated
  with check (public.portfolio_can_write(path));

create policy "update allowed paths" on public.portfolio_changes
  for update to authenticated
  using (public.portfolio_can_write(path))
  with check (public.portfolio_can_write(path));

create policy "discard allowed paths" on public.portfolio_changes
  for delete to authenticated
  using (public.portfolio_can_write(path));

-- Uploads waiting for a commit ----------------------------------------------------------

-- Each object is named after the repo path it will be committed to. Images arrive as WebP
-- (the panel converts them), clips as MP4, CVs as PDF.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('portfolio-media', 'portfolio-media', false, 26214400, array['image/webp', 'video/mp4', 'application/pdf']);

create policy "portfolio members read media" on storage.objects
  for select to authenticated
  using (bucket_id = 'portfolio-media' and (select public.portfolio_my_role()) is not null);

create policy "portfolio media uploads to allowed paths" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'portfolio-media' and public.portfolio_can_write(name));

create policy "portfolio media replaces allowed paths" on storage.objects
  for update to authenticated
  using (bucket_id = 'portfolio-media' and public.portfolio_can_write(name))
  with check (bucket_id = 'portfolio-media' and public.portfolio_can_write(name));

create policy "portfolio media removes allowed paths" on storage.objects
  for delete to authenticated
  using (bucket_id = 'portfolio-media' and public.portfolio_can_write(name));

-- Deleted games ------------------------------------------------------------------------

-- Written by the Edge Function (with the secret key, which bypasses Row Level Security)
-- when a commit deletes a game, so the panel can list it and restore it from the parent
-- of commit_sha, back at its old place in order.json.
create table public.portfolio_deletions (
  slug text primary key check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40}$'),
  position int not null check (position >= 0),
  deleted_by uuid references auth.users (id) on delete set null,
  deleted_at timestamptz not null default now()
);

alter table public.portfolio_deletions enable row level security;

revoke all on public.portfolio_deletions from anon, authenticated;
grant select on public.portfolio_deletions to authenticated;

create policy "members read deletions" on public.portfolio_deletions
  for select to authenticated
  using ((select public.portfolio_my_role()) is not null);
