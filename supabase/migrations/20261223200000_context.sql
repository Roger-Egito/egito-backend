-- The career context: my project facts and writing rules as Markdown files, which Claude
-- reads and edits through the career function. The Owner and Admins can read all of it and
-- propose changes. Only the Owner approves them, signed in to the panel, so nothing Claude
-- does can change a file by itself. Some of it is about private clients, so nobody else
-- sees that it exists.

-- Connected apps ---------------------------------------------------------------------------

-- An app someone connects to their account, like Claude, gets a token that is that person
-- everywhere Row Level Security looks. These three gates keep such a token to the career
-- context, and close everything else in this project to it, tables added later included.
-- The token names its app in client_id, which a normal sign-in doesn't have.
create function public.is_connected_app()
returns boolean
language sql
stable
set search_path = ''
as $$
  select (select auth.jwt()) ->> 'client_id' is not null;
$$;

-- The Data API runs this before every request.
create function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_propose|rpc/context_withdraw)$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;

grant execute on function public.is_connected_app(), public.check_connected_app() to anon, authenticated, service_role;
alter role authenticator set pgrst.db_pre_request = 'public.check_connected_app';
notify pgrst, 'reload config';

-- Storage and Realtime don't go through the Data API, only through their own policies.
create policy "connected apps get no files" on storage.objects
  as restrictive for all to authenticated
  using (not (select public.is_connected_app()))
  with check (not (select public.is_connected_app()));

create policy "connected apps join no channels" on realtime.messages
  as restrictive for all to authenticated
  using (not (select public.is_connected_app()))
  with check (not (select public.is_connected_app()));

-- Files, their history and proposals ---------------------------------------------------------

create function public.context_can_use()
returns boolean
language sql
stable
set search_path = ''
as $$
  select public.portfolio_rank((select public.portfolio_my_role())) >= public.portfolio_rank('admin');
$$;

revoke execute on function public.context_can_use() from public, anon;
grant execute on function public.context_can_use() to authenticated;

-- Paths are the ones the files had under my Projects folder, so the files that mention each
-- other still name the right place.
create function public.context_path_ok(path text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select char_length(path) <= 200 and path ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)*\.md$';
$$;

revoke execute on function public.context_path_ok(text) from public, anon, authenticated;

create table public.context_files (
  path text primary key check (public.context_path_ok(path)),
  content text not null check (char_length(content) <= 200000),
  version int not null,
  updated_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now()
);

-- Every version of every file, kept after the file is deleted. A deletion is a version too,
-- with no content.
create table public.context_versions (
  path text not null,
  version int not null,
  content text,
  note text not null default '',
  author uuid references auth.users (id) on delete set null,
  approved_by uuid references auth.users (id) on delete set null,
  saved_at timestamptz not null default now(),
  primary key (path, version)
);

create table public.context_proposals (
  id uuid primary key default gen_random_uuid(),
  path text not null check (public.context_path_ok(path)),
  -- The whole file as it would be. Null proposes deleting it.
  content text check (char_length(content) <= 200000),
  -- The version it changes. 0 for a new file.
  base_version int not null,
  -- Goes up with every edit of the proposal, so nobody approves or builds on a text they haven't seen.
  revision int not null default 1,
  note text not null check (char_length(btrim(note)) between 1 and 4000),
  author uuid references auth.users (id) on delete set null,
  -- True when it came from Claude or another connected app.
  through_app boolean not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'withdrawn')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  decided_by uuid references auth.users (id) on delete set null,
  decided_at timestamptz,
  answer text not null default '' check (char_length(answer) <= 2000)
);

-- A file has one waiting proposal at most, and later edits build on it. So the Owner reads one
-- diff per file, and two proposals never fight over the same text.
create unique index context_proposals_pending on public.context_proposals (path) where status = 'pending';

-- Proposing --------------------------------------------------------------------------------

-- Proposes a file's new text (null deletes it). `base` is the version it was written from, and
-- `seen` the revision of the waiting proposal it builds on, 0 when there was none.
create function public.context_propose(file text, base int, body text, why text, seen int default 0)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  current_version int;
  current_content text;
  p public.context_proposals;
begin
  if not public.context_can_use() then
    raise exception 'Only an Admin can propose changes to the career context' using errcode = '42501';
  end if;
  if not public.context_path_ok(file) then
    raise exception 'A file is a path like _Career/projects/new-game.md, with letters, numbers, dots, dashes and underscores' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('context:' || file, 0));

  select version, content into current_version, current_content from public.context_files where path = file;
  if coalesce(current_version, 0) <> base then
    raise exception 'This file changed since it was read. Read it again and redo the edit.' using errcode = '55000';
  end if;
  select * into p from public.context_proposals where path = file and status = 'pending';
  if coalesce(p.revision, 0) <> seen then
    raise exception 'The proposal waiting on this file changed since it was read. Read the file again and build on what is waiting.' using errcode = '55000';
  end if;
  if p.id is null and body is not distinct from current_content then
    raise exception 'That changes nothing' using errcode = '22023';
  end if;
  if body is null and current_version is null then
    raise exception 'There is no such file to delete. To drop a proposed file, withdraw its proposal.' using errcode = 'P0002';
  end if;

  if p.id is null then
    insert into public.context_proposals (path, content, base_version, note, author, through_app)
      values (file, body, base, why, me, public.is_connected_app())
      returning * into p;
  else
    update public.context_proposals
      set content = body, revision = p.revision + 1, note = left(p.note || E'\n' || why, 4000), author = me,
          through_app = p.through_app or public.is_connected_app(), updated_at = now()
      where id = p.id
      returning * into p;
  end if;
  return jsonb_build_object('id', p.id, 'revision', p.revision);
end;
$$;

-- Takes a proposal back. Its last author can, and so can the Owner.
create function public.context_withdraw(proposal uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.context_proposals
    set status = 'withdrawn', decided_by = (select auth.uid()), decided_at = now()
    where id = proposal and status = 'pending' and public.context_can_use()
      and (author = (select auth.uid()) or public.portfolio_my_role() = 'owner');
  if not found then
    raise exception 'There is no waiting proposal of yours with that id' using errcode = 'P0002';
  end if;
end;
$$;

-- Deciding --------------------------------------------------------------------------------

-- The proposal to decide on, locked. Only for the Owner, in person: never for an app connected
-- to the Owner's account. `expected` is the revision the Owner was looking at.
create function public.context_deciding(proposal uuid, expected int)
returns public.context_proposals
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.context_proposals;
begin
  if public.portfolio_my_role() is distinct from 'owner' or public.is_connected_app() then
    raise exception 'Only the Owner can decide on a proposal, in the panel' using errcode = '42501';
  end if;
  select * into p from public.context_proposals where id = proposal and status = 'pending';
  if p.id is null then
    raise exception 'This proposal isn''t waiting anymore' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('context:' || p.path, 0));
  select * into p from public.context_proposals where id = proposal and status = 'pending' for update;
  if p.id is null or p.revision <> expected then
    raise exception 'This proposal changed meanwhile. Look at it again first.' using errcode = '55000';
  end if;
  return p;
end;
$$;

create function public.context_approve(proposal uuid, expected int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  p public.context_proposals := public.context_deciding(proposal, expected);
  next_version int;
begin
  select coalesce(max(version), 0) + 1 into next_version from public.context_versions where path = p.path;
  if p.content is null then
    delete from public.context_files where path = p.path;
  else
    insert into public.context_files (path, content, version, updated_by)
      values (p.path, p.content, next_version, p.author)
      on conflict (path) do update set content = excluded.content, version = excluded.version, updated_by = excluded.updated_by, updated_at = now();
  end if;
  insert into public.context_versions (path, version, content, note, author, approved_by)
    values (p.path, next_version, p.content, p.note, p.author, me);
  update public.context_proposals set status = 'approved', decided_by = me, decided_at = now() where id = p.id;
end;
$$;

create function public.context_decline(proposal uuid, expected int, reason text default '')
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.context_proposals := public.context_deciding(proposal, expected);
begin
  update public.context_proposals
    set status = 'declined', decided_by = (select auth.uid()), decided_at = now(), answer = btrim(reason)
    where id = p.id;
end;
$$;

revoke execute on function public.context_propose(text, int, text, text, int), public.context_withdraw(uuid), public.context_deciding(uuid, int), public.context_approve(uuid, int), public.context_decline(uuid, int, text) from public, anon, authenticated;
grant execute on function public.context_propose(text, int, text, text, int), public.context_withdraw(uuid), public.context_approve(uuid, int), public.context_decline(uuid, int, text) to authenticated;

-- Who can read ----------------------------------------------------------------------------

-- Reading is the only thing granted on the tables. Everything else goes through the functions.
alter table public.context_files enable row level security;
alter table public.context_versions enable row level security;
alter table public.context_proposals enable row level security;

revoke all on public.context_files, public.context_versions, public.context_proposals from anon, authenticated;
grant select on public.context_files, public.context_versions, public.context_proposals to authenticated;

create policy "admins read context files" on public.context_files for select to authenticated using ((select public.context_can_use()));
create policy "admins read context versions" on public.context_versions for select to authenticated using ((select public.context_can_use()));
create policy "admins read context proposals" on public.context_proposals for select to authenticated using ((select public.context_can_use()));
