-- Claude edits a CV or a game's page when someone asks it to from the panel. The request says
-- what to edit and what to change, and Claude, connected to that person's own account, reads
-- and saves through the career function. What it saves is an edit like anyone's, in the panel
-- and on its board, marked as made through Claude.
--
-- A connected app reaches one request at a time, only the ones its person made, and only
-- through the functions at the end. It can't mark anything ready, approve or publish.

-- Requests -----------------------------------------------------------------------------------

create table public.claude_requests (
  id uuid primary key default gen_random_uuid(),
  document_id uuid references public.cv_documents (id) on delete cascade,
  game text check (game is null or public.portfolio_path_role('src/content/games/' || game || '.mdx') is not null),
  instructions text not null check (char_length(btrim(instructions)) between 1 and 4000),
  -- A game's page as the draft branch has it and its blob SHA, from the panel, for a page
  -- with no saved change yet. Null for a page that was never committed.
  original text check (char_length(original) <= 500000),
  original_sha text check (original_sha ~ '^[0-9a-f]{40}$'),
  -- What the person sent along, as [{name, type, content}]: a text as it is, or an image in
  -- base64. The panel keeps each small enough for one answer of the connector.
  files jsonb not null default '[]' check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) <= 5 and octet_length(files::text) <= 1000000),
  asked_by uuid not null default auth.uid() references auth.users (id) on delete cascade,
  asked_at timestamptz not null default now(),
  -- Claude opened it, was last heard from, said it's done, and what it said.
  started_at timestamptz,
  heard_at timestamptz,
  finished_at timestamptz,
  summary text check (char_length(summary) <= 2000),
  saves int not null default 0,
  -- Someone told Claude to stop.
  stopped_at timestamptz,
  -- What it changed isn't waiting anymore: approved, committed or thrown away.
  settled_at timestamptz,
  check (num_nonnulls(document_id, game) = 1),
  check ((original is null) = (original_sha is null)),
  check (original is null or game is not null)
);
create index claude_requests_document on public.claude_requests (document_id);
create index claude_requests_game on public.claude_requests (game);

-- What Claude did to the text: one row for each stretch of saves with no other edit in
-- between. From these the panel takes out what Claude changed and leaves everyone else's edits.
create table public.claude_edits (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.claude_requests (id) on delete cascade,
  before text not null,
  after text not null
);
create index claude_edits_request on public.claude_edits (request_id, id);

alter table public.claude_requests enable row level security;
alter table public.claude_edits enable row level security;
revoke all on public.claude_requests, public.claude_edits from anon, authenticated;
-- The files are only for the Claude they were sent to.
grant select (id, document_id, game, instructions, original, original_sha, asked_by, asked_at, started_at, heard_at, finished_at, summary, saves, stopped_at, settled_at),
  insert (id, document_id, game, instructions, original, original_sha, files), update (stopped_at) on public.claude_requests to authenticated;
grant select on public.claude_edits to authenticated;

-- Everyone who can edit games sees what Claude does to them. Only Admins can ask.
create policy "members read requests" on public.claude_requests for select to authenticated
  using ((select public.cv_can_use()) or (game is not null and (select public.portfolio_is_member())));
create policy "admins ask Claude" on public.claude_requests for insert to authenticated with check ((select public.cv_can_use()));
create policy "admins stop Claude" on public.claude_requests for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));
create policy "members read Claude's edits" on public.claude_edits for select to authenticated
  using (exists (select 1 from public.claude_requests r where r.id = request_id));

create trigger claude_requests_announce
  after insert or delete or update on public.claude_requests
  for each statement execute function public.portfolio_announce('claude');

-- They hold whole texts, so they don't stay forever.
create function public.claude_clean_up()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.claude_requests where coalesce(heard_at, asked_at) < now() - interval '30 days';
  return null;
end;
$$;
create trigger claude_requests_clean_up
  after insert on public.claude_requests
  for each statement execute function public.claude_clean_up();

-- Whose work it is --------------------------------------------------------------------------

-- The person stays the author, since it's their account and their request.
alter table public.portfolio_changes add column through_claude boolean not null default false;
alter table public.cv_edits add column through_claude boolean not null default false;
alter table public.cv_versions add column through_claude boolean not null default false;
alter table public.cv_notes add column through_claude boolean not null default false;
alter table public.portfolio_notes add column through_claude boolean not null default false;
alter table public.cv_notes alter column through_claude set default public.is_connected_app();
alter table public.portfolio_notes alter column through_claude set default public.is_connected_app();

create or replace function public.portfolio_stamp_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (
    (new.ready_at, new.ready_by, new.approved_at, new.approved_by, new.review_note, new.noted_by, new.noted_at)
      is distinct from (old.ready_at, old.ready_by, old.approved_at, old.approved_by, old.review_note, old.noted_by, old.noted_at)
    or (new.kind <> 'file' and (new.kind, new.content, new.base_sha) is not distinct from (old.kind, old.content, old.base_sha))
  ) then
    new.updated_by := old.updated_by;
    new.updated_at := old.updated_at;
    return new;
  end if;
  new.updated_by := (select auth.uid());
  new.updated_at := now();
  new.through_claude := public.is_connected_app();
  new.ready_at := null;
  new.ready_by := null;
  new.approved_at := null;
  new.approved_by := null;
  return new;
end;
$$;

create or replace function public.cv_track_edits()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.for_job or new.frozen_at is not null or new.status = 'trashed' or public.cv_same(new.id, new.approved_version) then
    delete from public.cv_edits e where e.document_id = new.id;
  elsif new.version <> old.version then
    insert into public.cv_edits as e (document_id, updated_by, through_claude) values (new.id, new.updated_by, public.is_connected_app())
      on conflict (document_id) do update
      set updated_by = excluded.updated_by, updated_at = now(), through_claude = excluded.through_claude, ready_at = null, ready_by = null
      where e.ready_at is not null or e.updated_at < now() - interval '1 minute' or e.through_claude <> excluded.through_claude;
  else
    -- Back from the trash with its edits, or no longer a job's.
    insert into public.cv_edits (document_id, updated_by, updated_at) values (new.id, new.updated_by, new.updated_at)
      on conflict (document_id) do nothing;
  end if;
  return null;
end;
$$;

-- As it was, except that what Claude wrote and what a person wrote never share a row of the
-- history, so the text from before Claude is always there to go back to.
create or replace function public.cv_commit(d public.cv_documents, updates jsonb, body text, client text, fresh boolean)
returns int
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  claude boolean := public.is_connected_app();
  u record;
  reached int := d.version;
  size int := public.cv_length(d.content);
  sizes record;
  layout int := (select l.version from public.cv_documents l where l.id = d.layout_id);
begin
  for u in select * from jsonb_array_elements(updates) with ordinality as x (changes, place) order by place loop
    select sum(s.before) as before, sum(s.after) as after into sizes from public.cv_steps(u.changes) s;
    if coalesce(sizes.before, 0) <> size then
      raise exception 'This edit doesn''t fit the text' using errcode = '22023';
    end if;
    size := coalesce(sizes.after, 0);
    reached := reached + 1;
    insert into public.cv_changes (document_id, version, changes, client, author) values (d.id, reached, u.changes, client, me);
    update public.cv_notes n
      set from_pos = public.cv_move(u.changes, n.from_pos, 1),
          to_pos = greatest(public.cv_move(u.changes, n.from_pos, 1), public.cv_move(u.changes, n.to_pos, -1))
      where n.document_id = d.id and n.from_pos is not null;
  end loop;
  if public.cv_length(body) <> size then
    raise exception 'This edit doesn''t fit the text' using errcode = '22023';
  end if;

  update public.cv_documents
    set content = body, version = reached, updated_by = me, updated_at = now()
    where id = d.id;
  delete from public.cv_changes where document_id = d.id and made_at < now() - interval '1 day';

  update public.cv_versions v
    set content = body, number = reached, saved_at = now(), layout_id = d.layout_id, layout_version = layout,
        authors = case when me = any (v.authors) then v.authors else v.authors || me end
    where not fresh and v.document_id = d.id and v.number = d.version and v.through_claude = claude
      and v.label = '' and v.approved_on is null and not v.pinned
      and v.started_at > now() - interval '30 minutes'
      and (me = any (v.authors) or v.saved_at > now() - interval '2 minutes');
  if not found then
    insert into public.cv_versions (document_id, number, content, authors, layout_id, layout_version, through_claude)
      values (d.id, reached, body, array[me], d.layout_id, layout, claude);
  end if;

  -- A message holds 256 KB on the free plan. A bigger edit is only announced, and the
  -- editors ask for it.
  perform realtime.send(
    jsonb_build_object('base', d.version, 'version', reached, 'client', client, 'author', me)
      || case when octet_length(updates::text) < 100000 then jsonb_build_object('updates', updates) else '{}' end,
    'edit', 'cv:' || d.id, true);
  return reached;
end;
$$;

-- When what was waiting is gone from the board, so is what Claude did to it.
create function public.claude_settle()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'cv_edits' then
    update public.claude_requests r set settled_at = now() where r.document_id = old.document_id and r.settled_at is null and r.saves > 0;
  else
    -- Also the ones Claude didn't open yet: the page they came with is an old one now.
    update public.claude_requests r set settled_at = now()
      where old.path = 'src/content/games/' || r.game || '.mdx' and r.settled_at is null;
  end if;
  return null;
end;
$$;
create trigger cv_edits_settle_claude
  after delete on public.cv_edits
  for each row execute function public.claude_settle();
create trigger portfolio_changes_settle_claude
  after delete on public.portfolio_changes
  for each row execute function public.claude_settle();

-- Where someone works with Claude --------------------------------------------------------------

-- What the panel's button opens for them, on any computer: the desktop app or claude.ai.
alter table public.portfolio_members add column claude_app text not null default 'desktop' check (claude_app in ('desktop', 'web'));

-- Changes your own.
create function public.portfolio_set_claude_app(new_app text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.portfolio_members set claude_app = new_app where user_id = (select auth.uid());
  if not found then
    raise exception 'Only a member of the panel can choose this' using errcode = '42501';
  end if;
end;
$$;
revoke execute on function public.portfolio_set_claude_app(text) from public, anon, authenticated;
grant execute on function public.portfolio_set_claude_app(text) to authenticated;

-- What Claude can call ----------------------------------------------------------------------

-- Locks a request for its own person's Claude, or says why it can't go on.
create function public.claude_lock(request uuid)
returns public.claude_requests
language plpgsql
set search_path = ''
as $$
declare
  r public.claude_requests;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins of the panel can ask Claude for edits' using errcode = '42501';
  end if;
  select * into r from public.claude_requests where id = request and asked_by = (select auth.uid()) for update;
  if not found then
    raise exception 'This request doesn''t exist for this account. It may be too old, or someone else''s. Press Edit with Claude in the panel again.' using errcode = 'P0002';
  end if;
  if r.stopped_at is not null then
    raise exception 'This request was stopped in the panel. Don''t save anything else for it.' using errcode = '55000';
  end if;
  if r.game is not null and r.settled_at is not null then
    raise exception 'This page''s saved changes were committed or thrown away in the panel since the request was made. Press Edit with Claude there again to go on from the new text.' using errcode = '55000';
  end if;
  return r;
end;
$$;

-- The request with the text as it is now, and the open comments with their answers. `version`
-- names that text for claude_save(). It's called before every save too, which is how the
-- panel knows Claude is still at it.
create function public.claude_open(request uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  c public.portfolio_changes;
  answer jsonb;
begin
  if r.document_id is not null then
    d := public.cv_lock(r.document_id);
    answer := jsonb_build_object(
      'kind', d.kind, 'id', d.id, 'name', d.name, 'version', d.version::text, 'content', d.content, 'for_job', d.for_job,
      'layout', (select l.content from public.cv_documents l where l.id = d.layout_id),
      'comments', (
        select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'quote', n.quote, 'body', n.body, 'by', m.display_name, 'answers', (
          select coalesce(jsonb_agg(jsonb_build_object('body', a.body, 'by', w.display_name, 'through_claude', a.through_claude) order by a.created_at), '[]')
          from public.cv_notes a left join public.portfolio_members w on w.user_id = a.author where a.reply_to = n.id)) order by n.from_pos nulls first, n.created_at), '[]')
        from public.cv_notes n left join public.portfolio_members m on m.user_id = n.author
        where n.document_id = d.id and n.reply_to is null and not n.done));
  else
    select * into c from public.portfolio_changes x where x.path = 'src/content/games/' || r.game || '.mdx';
    if c.kind = 'delete' then
      raise exception 'This game is marked to be deleted, so it can''t be edited' using errcode = '55000';
    elsif c.path is null and r.original is null then
      raise exception 'This game doesn''t exist anymore' using errcode = 'P0002';
    end if;
    answer := jsonb_build_object(
      'kind', 'post', 'id', r.game, 'name', r.game, 'version', coalesce(c.updated_at::text, 'original'), 'content', coalesce(c.content, r.original),
      'comments', (
        select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'quote', n.quote, 'body', n.body, 'by', m.display_name, 'answers', (
          select coalesce(jsonb_agg(jsonb_build_object('body', a.body, 'by', w.display_name, 'through_claude', a.through_claude) order by a.created_at), '[]')
          from public.portfolio_notes a left join public.portfolio_members w on w.user_id = a.author where a.reply_to = n.id)) order by n.place nulls first, n.created_at), '[]')
        from public.portfolio_notes n left join public.portfolio_members m on m.user_id = n.author
        where n.game = r.game and n.reply_to is null and not n.done));
  end if;
  update public.claude_requests set started_at = coalesce(started_at, now()), heard_at = now(), finished_at = null where id = r.id;
  return answer || jsonb_build_object('instructions', r.instructions, 'files', (
    select coalesce(jsonb_agg(jsonb_build_object('name', f.file ->> 'name', 'type', f.file ->> 'type') order by f.place), '[]')
    from jsonb_array_elements(r.files) with ordinality as f (file, place)));
end;
$$;

-- One of the files that came with the request, by its place in the list from 1.
create function public.claude_file(request uuid, place int)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  if place not between 1 and jsonb_array_length(r.files) then
    raise exception 'This request has no file %', place using errcode = 'P0002';
  end if;
  update public.claude_requests set heard_at = now() where id = r.id;
  return r.files -> (place - 1);
end;
$$;

-- Saves the text that edits to `version` lead to. False when someone else saved meanwhile, so
-- the edits have to be made again on the new text. A CV also needs them as change sets
-- (cv_push), so the open editors get only what changed.
create function public.claude_save(request uuid, version text, body text, updates jsonb default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  c public.portfolio_changes;
  page text := 'src/content/games/' || r.game || '.mdx';
  old_text text;
begin
  if r.document_id is not null then
    d := public.cv_lock(r.document_id);
    if d.version::text <> version then
      return false;
    end if;
    old_text := d.content;
    perform public.cv_commit(d, updates, body, 'claude', false);
  else
    select * into c from public.portfolio_changes x where x.path = page for update;
    if coalesce(c.updated_at::text, 'original') <> version then
      return false;
    end if;
    old_text := coalesce(c.content, r.original);
    if old_text is null or c.kind = 'delete' then
      raise exception 'This game doesn''t exist anymore' using errcode = 'P0002';
    end if;
    if c.path is null then
      -- Someone else's first save of this page can get in right here.
      insert into public.portfolio_changes (path, kind, content, base_sha) values (page, 'text', body, r.original_sha) on conflict (path) do nothing;
      if not found then
        return false;
      end if;
    else
      update public.portfolio_changes x set content = body where x.path = page;
    end if;
  end if;

  update public.claude_edits e set after = body
    where e.id = (select max(l.id) from public.claude_edits l where l.request_id = r.id) and e.after = old_text;
  if not found then
    insert into public.claude_edits (request_id, before, after) values (r.id, old_text, body);
  end if;
  update public.claude_requests q set saves = q.saves + 1, heard_at = now(), finished_at = null, settled_at = null where q.id = r.id;
  return true;
end;
$$;

-- Answers a comment about what's being edited. Settling it stays with people.
create function public.claude_answer(request uuid, comment uuid, body text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  if r.document_id is not null then
    perform public.cv_add_note(r.document_id, body, comment);
  else
    if not public.portfolio_can_answer(comment, r.game) then
      raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
    end if;
    insert into public.portfolio_notes (game, reply_to, body, author) values (r.game, comment, body, (select auth.uid()));
  end if;
  update public.claude_requests set heard_at = now() where id = r.id;
end;
$$;

create function public.claude_finish(request uuid, summary text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  update public.claude_requests q set finished_at = now(), heard_at = now(), summary = claude_finish.summary where q.id = r.id;
end;
$$;

revoke execute on function
  public.claude_clean_up(), public.claude_settle(), public.claude_lock(uuid),
  public.claude_open(uuid), public.claude_file(uuid, int), public.claude_save(uuid, text, text, jsonb), public.claude_answer(uuid, uuid, text), public.claude_finish(uuid, text)
  from public, anon, authenticated;
grant execute on function
  public.claude_open(uuid), public.claude_file(uuid, int), public.claude_save(uuid, text, text, jsonb), public.claude_answer(uuid, uuid, text), public.claude_finish(uuid, text)
  to authenticated;

-- The gate: the career context as before, and these.
create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_propose|rpc/context_withdraw|rpc/claude_open|rpc/claude_file|rpc/claude_save|rpc/claude_answer|rpc/claude_finish)$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context and the edits they were asked for"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;
