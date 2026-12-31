-- The career files get an editor like the one for the games' pages: what's typed is saved a moment later, stays
-- in Editing until someone says it's ready, takes comments, and can be asked of Claude. What it takes for a file
-- to change is the same as before: the Owner approves it, in person.

-- A person is still typing in it. What Claude proposes is ready to be read as it comes.
alter table public.context_proposals add column is_draft boolean not null default false;

-- An edit ends an approval, like before. A note from the Owner is only answered once the edit is ready.
create or replace function public.context_edited() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not new.is_draft then
    new.returned_at := null;
    new.returned_by := null;
    new.return_note := null;
  end if;
  new.approved_at := null;
  new.approved_by := null;
  new.going_live_at := null;
  new.going_live_by := null;
  return new;
end;
$$;

-- What someone typed in the panel, on the version and the revision it was typed over. Gives the proposal, or
-- null when the file says that already, which takes back what waited.
create function public.context_save(file text, base int, body text, seen int default 0) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  f public.context_files;
  p public.context_proposals;
begin
  if public.is_connected_app() or not public.context_can_use() then
    raise exception 'Only an Admin can change the career context' using errcode = '42501';
  end if;
  if not public.context_path_ok(file) then
    raise exception 'A file is a path like _Career/projects/new-game.md, with letters, numbers, dots, dashes and underscores' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('context:' || file, 0));
  select * into f from public.context_files x where x.path = file;
  select * into p from public.context_proposals x where x.path = file and x.status = 'pending';
  if coalesce(f.version, 0) <> base or coalesce(p.revision, 0) <> seen then
    raise exception 'Someone changed this file meanwhile' using errcode = '55000';
  end if;
  if body is not distinct from f.content then
    update public.context_proposals x set status = 'withdrawn', decided_by = me, decided_at = now() where x.id = p.id;
    return null;
  end if;
  if p.id is null then
    insert into public.context_proposals (path, content, base_version, note, author, through_app, is_draft) values (file, body, base, 'Changed in the panel.', me, false, true) returning * into p;
  else
    update public.context_proposals x set content = body, revision = p.revision + 1, author = me, is_draft = true, updated_at = now() where x.id = p.id returning * into p;
  end if;
  return jsonb_build_object('id', p.id, 'revision', p.revision);
end;
$$;

-- As it was, for anyone who can change it, and with why it changed when they say.
drop function public.context_ready(uuid);
create function public.context_ready(proposal uuid, why text default '') returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.is_connected_app() then
    raise exception 'Only a person can say it''s ready, in the panel' using errcode = '42501';
  end if;
  update public.context_proposals x
    set returned_at = null, returned_by = null, return_note = null, is_draft = false,
        note = case when btrim(why) = '' then x.note when x.note = 'Changed in the panel.' then btrim(why) else left(x.note || E'\n' || btrim(why), 4000) end
    where x.id = proposal and x.status = 'pending' and public.context_can_use();
  if not found then
    raise exception 'This change isn''t waiting anymore' using errcode = 'P0002';
  end if;
end;
$$;

-- Claude's edit of what someone is typing, and the Owner's yes or no to it, end the typing.
create function public.context_not_a_draft() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.is_draft := false;
  return new;
end;
$$;
create trigger context_proposals_by_app before update of revision on public.context_proposals
  for each row when (public.is_connected_app()) execute function public.context_not_a_draft();
create trigger context_proposals_decided before update of approved_at, returned_at on public.context_proposals
  for each row when ((new.approved_at is not null and old.approved_at is null) or (new.returned_at is not null and old.returned_at is null)) execute function public.context_not_a_draft();

-- Comments, as on the games' pages (portfolio_notes) ----------------------------------------------------------

create table public.context_notes (
  id uuid primary key default gen_random_uuid(),
  path text not null check (public.context_path_ok(path)),
  reply_to uuid references public.context_notes (id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  quote text check (char_length(quote) between 1 and 500),
  words text check (char_length(words) between 1 and 4000),
  words_before text check (char_length(words_before) <= 64),
  words_after text check (char_length(words_after) <= 64),
  place int check (place >= 0),
  color text check (color in ('red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink')),
  author uuid default auth.uid() references auth.users (id) on delete set null,
  through_claude boolean not null default public.is_connected_app(),
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  done boolean not null default false,
  check (num_nulls(quote, words, words_before, words_after, place) in (0, 5)),
  check (reply_to is null or quote is null)
);
create index context_notes_path on public.context_notes (path, created_at);

create function public.context_can_answer(note uuid, about text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.context_notes n where n.id = note and n.path = about and n.reply_to is null);
$$;

alter table public.context_notes enable row level security;
revoke all on public.context_notes from anon, authenticated, service_role;
grant select, delete, insert (path, reply_to, body, quote, words, words_before, words_after, place, color), update (body, color, done) on public.context_notes to authenticated;
-- A connected app reads them, and answers one with claude_answer().
create policy "admins read context notes" on public.context_notes for select to authenticated using ((select public.context_can_use()));
create policy "admins add context notes" on public.context_notes for insert to authenticated
  with check (not (select public.is_connected_app()) and (select public.context_can_use()) and (reply_to is null or public.context_can_answer(reply_to, path)));
create policy "admins change context notes" on public.context_notes for update to authenticated
  using (not (select public.is_connected_app()) and (select public.context_can_use())) with check (not (select public.is_connected_app()) and (select public.context_can_use()));
create policy "authors delete their context notes" on public.context_notes for delete to authenticated
  using (not (select public.is_connected_app()) and (select public.context_can_use()) and author = (select auth.uid()));

create trigger context_before_note_change before update of body, color on public.context_notes
  for each row when (new.body is distinct from old.body or new.color is distinct from old.color) execute function public.cv_before_note_change();
create function public.context_announce_note() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send('{}', 'notes', 'context:' || coalesce(new.path, old.path), true);
  return null;
end;
$$;
create trigger context_notes_announce after insert or delete or update on public.context_notes
  for each row execute function public.context_announce_note();
-- The list of files shows how many comments each has.
create trigger context_notes_announce_count after insert or delete or update of done on public.context_notes
  for each statement execute function public.portfolio_announce('context');

-- Whoever has a file open shows the others where their cursor is.
create policy "admins hear context files" on realtime.messages for select to authenticated
  using ((select realtime.topic()) like 'context:%' and (select public.context_can_use()));
create policy "admins speak in context files" on realtime.messages for insert to authenticated
  with check ((select realtime.topic()) like 'context:%' and (select public.context_can_use()));

-- Asking Claude for an edit -----------------------------------------------------------------------------------

alter table public.claude_requests add column context_path text check (public.context_path_ok(context_path)),
  drop constraint claude_requests_about,
  add constraint claude_requests_about check (num_nonnulls(document_id, game, job_id, context_path) <= 1);
grant select (context_path), insert (context_path) on public.claude_requests to authenticated;
create index claude_requests_context on public.claude_requests (context_path) where context_path is not null;

create or replace function public.claude_current(job uuid default null) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, r.context_path, r.adds_job, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat, r.chat_url, r.answer_id, d.dismissed_at,
      public.claude_done(r.id) as done, public.claude_proposed(r.id) as proposed, public.claude_holds_of(r.id) as holds,
      (select m.body from public.claude_messages m where m.request_id = r.id and m.outcome is null and r.replied_at is not null order by m.id desc limit 1) as reply
    from public.claude_requests r
    left join public.claude_dismissed d on d.request_id = r.id and d.user_id = (select auth.uid())
    where r.job_id is not distinct from job and (r.settled_at is null
      or exists (select 1 from public.claude_holds h where h.request_id = r.id and h.decided_at is null)
      or (r.asked_by = (select auth.uid()) and r.finished_at is not null and (d.dismissed_at is null or d.dismissed_at < r.finished_at)))
    order by r.asked_at desc limit 100
  ) shown;
$$;

create or replace function public.claude_history(older_than timestamptz default null, many int default 30, job uuid default null) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, r.context_path, r.adds_job, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat, r.answer_id,
      public.claude_done(r.id) as done, public.claude_proposed(r.id) as proposed
    from public.claude_requests r
    where r.job_id is not distinct from job and (older_than is null or r.asked_at < older_than) and (exists (select 1 from public.claude_actions a where a.request_id = r.id) or exists (select 1 from public.context_proposals p where r.id = any (p.request_ids)))
    order by r.asked_at desc limit least(many, 100)
  ) shown;
$$;

-- As they were, with the file it was asked on, and the comments on a file.
alter function public.claude_open(uuid) rename to claude_open_job;
create function public.claude_open(request uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  return public.claude_open_job(request) || jsonb_build_object('context', (select r.context_path from public.claude_requests r where r.id = request));
end;
$$;

alter function public.claude_answer(uuid, uuid, text) rename to claude_answer_text;
create function public.claude_answer(request uuid, comment uuid, body text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
  file text := (select n.path from public.context_notes n where n.id = comment);
begin
  if file is null then
    perform public.claude_answer_text(request, comment, body);
    return;
  end if;
  perform public.claude_check_scope(r, 'context', null);
  perform public.claude_check_hold(r.id, 'answer', 'context', file);
  if not public.context_can_answer(comment, file) then
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
  insert into public.context_notes (path, reply_to, body, author) values (file, comment, body, (select auth.uid()));
end;
$$;

create or replace function public.check_connected_app() returns void
language plpgsql stable set search_path = '' as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|context_notes|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|begin|ask_ok|jobs|start|past_answers|sources|texts|media|media_delete|background|picture|view|pdf|pdf_ask|job_find|job_add|job_edit|job_status|fit|unrated|rate_jobs|answers|save_answers|application|say|to_learn|drafts|learned|lessons|reasons|reasons_learned))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;

revoke execute on function
  public.context_save(text, int, text, int), public.context_ready(uuid, text), public.context_not_a_draft(), public.context_can_answer(uuid, text), public.context_announce_note(),
  public.claude_open_job(uuid), public.claude_open(uuid), public.claude_answer_text(uuid, uuid, text), public.claude_answer(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function
  public.context_path_ok(text), public.context_save(text, int, text, int), public.context_ready(uuid, text), public.context_can_answer(uuid, text), public.claude_open(uuid), public.claude_answer(uuid, uuid, text)
  to authenticated;
