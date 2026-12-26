-- A chat with Claude can start a request by itself, without the panel, for what its person asks there.
-- One such request can cover several CVs, letters, layouts and games. What it does is written down,
-- shown on the board and taken back like everything else Claude does.
--
-- Any chat can do this, also one that just read a stranger's words. So some of what these requests do
-- waits until a person allows it in the panel (claude_holds): deleting, changing a layout that CVs use,
-- and anything at all when the person's Claude was at a job in the last 15 minutes, since a job's post
-- could be what's talking. The requests people make in the panel stay as they were.

-- A connected app only makes requests through the functions here, so this is true for all of those.
alter table public.claude_requests add column from_chat boolean not null default public.is_connected_app();
grant select (from_chat) on public.claude_requests to authenticated;

-- What waits for a yes --------------------------------------------------------------------------------

create table public.claude_holds (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.claude_requests (id) on delete cascade,
  -- 'changes' is for anything the request does. The other two are for one item each.
  what text not null check (what in ('changes', 'delete', 'layout')),
  kind text check (kind in ('cv', 'layout', 'post', 'media')),
  item text,
  -- What it's called, or a game's address, and the CVs that used the layout when it was asked.
  name text,
  affects text[] not null default '{}',
  asked_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references auth.users (id) on delete set null,
  is_allowed boolean not null default false,
  check ((what = 'changes') = (item is null) and (item is null) = (kind is null)),
  unique nulls not distinct (request_id, what, kind, item)
);
alter table public.claude_holds enable row level security;
revoke all on public.claude_holds from anon, authenticated;
grant select on public.claude_holds to authenticated;
create policy "admins read what waits for a yes" on public.claude_holds for select to authenticated using ((select public.cv_can_use()));
create trigger claude_holds_announce
  after insert or delete or update on public.claude_holds
  for each statement execute function public.portfolio_announce('claude');

create function public.claude_holds_of(request uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'what', h.what, 'kind', h.kind, 'item', h.item, 'name', h.name, 'affects', h.affects, 'asked_at', h.asked_at,
    'decided_at', h.decided_at, 'decided_by', h.decided_by, 'is_allowed', h.is_allowed) order by h.id), '[]')
  from public.claude_holds h where h.request_id = request;
$$;

-- Which yes an action still needs, or null when it needs none. What the request made itself is its own to
-- change and delete.
create function public.claude_hold_for(request uuid, action text, kind text, item text)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  r public.claude_requests := (select x from public.claude_requests x where x.id = request);
  is_own boolean := exists (select 1 from public.claude_actions a where a.request_id = request and a.kind = claude_hold_for.kind and a.item = claude_hold_for.item and a.action = 'create' and a.reverted_at is null);
begin
  if not r.from_chat or r.job_id is not null then
    return null;
  end if;
  if (public.claude_was_at_a_job(r.asked_by) or exists (select 1 from public.claude_holds h where h.request_id = r.id and h.what = 'changes'))
    and not exists (select 1 from public.claude_holds h where h.request_id = r.id and h.what = 'changes' and h.is_allowed) then
    return 'changes';
  end if;
  return (
    select n.what from (values ('delete', action = 'delete'), ('layout', kind = 'layout' and action in ('edit', 'rename') and cardinality(public.cv_used_by(case kind when 'layout' then item::uuid end)) > 0)) n (what, applies)
    where n.applies and not is_own
      and not exists (select 1 from public.claude_holds h where h.request_id = r.id and h.what = n.what and h.kind = claude_hold_for.kind and h.item = claude_hold_for.item and h.is_allowed)
    limit 1);
end;
$$;

-- Whether someone's Claude was heard from about any job in the last 15 minutes.
create function public.claude_was_at_a_job(person uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.claude_requests q where q.asked_by = person and q.job_id is not null and q.heard_at > now() - interval '15 minutes');
$$;

-- Refuses what still needs a yes, with what to ask for in the detail. The connector asks for it with
-- claude_ask_ok(), since what's written in the call that's refused goes away with it.
create function public.claude_check_hold(request uuid, action text, kind text, item text)
returns void
language plpgsql
stable
set search_path = ''
as $$
declare
  needed text := public.claude_hold_for(request, action, kind, item);
begin
  if needed is null then
    return;
  end if;
  if exists (select 1 from public.claude_holds h where h.request_id = request and h.what = needed and h.decided_at is not null
    and (needed = 'changes' or (h.kind = claude_check_hold.kind and h.item = claude_check_hold.item))) then
    raise exception 'Nothing was changed. The person said no to that in the panel, so leave it. If they change their mind here, start a new request.' using errcode = '42501';
  end if;
  raise exception using errcode = 'CLAUH',
    message = case needed
      when 'changes' then 'Nothing was changed. Their Claude was working on a job a moment ago, and a job''s post is a stranger''s text, so the person has to allow this request first.'
      when 'delete' then 'Nothing was deleted. A request that started in a chat needs the person''s OK to delete something.'
      else 'Nothing was changed. A request that started in a chat needs the person''s OK to change a layout that CVs use.' end,
    detail = jsonb_build_object('what', needed, 'item_kind', case when needed <> 'changes' then kind end, 'item_id', case when needed <> 'changes' then item end)::text;
end;
$$;

-- Asks the person for that yes. It's only asked once, and only for what needs it.
create function public.claude_ask_ok(request uuid, what text, item_kind text default null, item_id text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
begin
  if public.claude_hold_for(r.id, case what when 'delete' then 'delete' else 'edit' end, item_kind, item_id) is distinct from what then
    raise exception 'That doesn''t need an OK' using errcode = '22023';
  end if;
  if what <> 'changes' and item_kind not in ('post', 'media') then
    select * into d from public.cv_documents x where x.id::text = item_id and x.kind = item_kind;
    if not found then
      raise exception 'There''s no % with the id %', item_kind, item_id using errcode = 'P0002';
    end if;
  end if;
  insert into public.claude_holds (request_id, what, kind, item, name, affects)
    values (r.id, what, case when what <> 'changes' then item_kind end, case when what <> 'changes' then item_id end, case when what <> 'changes' then coalesce(d.name, item_id) end,
      case when d.kind = 'layout' then public.cv_used_by(d.id) else '{}' end)
    on conflict do nothing;
end;
$$;

-- A person's yes or no. Claude can't call it.
create function public.claude_decide(holds bigint[], allow boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.is_connected_app() or not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can allow this, in the panel' using errcode = '42501';
  end if;
  update public.claude_holds h set decided_at = now(), decided_by = (select auth.uid()), is_allowed = allow where h.id = any (holds) and h.decided_at is null;
end;
$$;

-- Starting ----------------------------------------------------------------------------------------------

create function public.claude_begin(instructions text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins of the panel can ask Claude for edits' using errcode = '42501';
  end if;
  insert into public.claude_requests (instructions, started_at, heard_at) values (btrim(instructions), now(), now()) returning * into r;
  if public.claude_hold_for(r.id, 'edit', null, null) = 'changes' then
    insert into public.claude_holds (request_id, what) values (r.id, 'changes');
  end if;
  return jsonb_build_object('id', r.id, 'is_held', exists (select 1 from public.claude_holds h where h.request_id = r.id));
end;
$$;

-- Looking doesn't need a request, so a question doesn't leave an empty one behind.
create function public.claude_reader(request uuid)
returns public.claude_requests
language plpgsql
set search_path = ''
as $$
begin
  if request is not null then
    return public.claude_lock(request);
  elsif not public.cv_can_use() then
    raise exception 'Only the Owner and Admins of the panel can read this' using errcode = '42501';
  end if;
  return null;
end;
$$;

-- As they were, with that ------------------------------------------------------------------------------

create or replace function public.claude_lock(request uuid)
returns public.claude_requests
language plpgsql
set search_path = ''
as $$
declare
  r public.claude_requests;
  j public.jobs;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins of the panel can ask Claude for edits' using errcode = '42501';
  end if;
  -- The job first, which is what two requests for it wait on.
  select x.* into j from public.jobs x join public.claude_requests q on q.job_id = x.id where q.id = request for update of x;
  select * into r from public.claude_requests where id = request and asked_by = (select auth.uid()) for update;
  if not found then
    raise exception 'This request doesn''t exist for this account. It may be too old, or someone else''s. Press Edit with Claude in the panel again, or start a new one with start_request.' using errcode = 'P0002';
  end if;
  if r.stopped_at is not null then
    raise exception 'This request was stopped in the panel. Don''t save anything else for it.' using errcode = '55000';
  end if;
  if j.is_applied then
    raise exception 'The application for % at % was sent, so there''s nothing to change in it anymore.', j.title, j.company using errcode = '55000';
  elsif j.id is not null and public.claude_at_job(j.id, r.id) is not null then
    raise exception 'Another chat with Claude is working on this job right now, for %. Leave it to that one.',
      coalesce(nullif((select m.display_name from public.portfolio_members m where m.user_id = public.claude_at_job(j.id, r.id)), ''), 'someone') using errcode = '55000';
  end if;
  update public.claude_requests q set started_at = coalesce(q.started_at, now()), heard_at = now() where q.id = r.id;
  return r;
end;
$$;

create or replace function public.claude_record(request uuid, action text, kind text, item text, name text, before jsonb, after jsonb, left_to_do text default null, lists jsonb default null)
returns void
language plpgsql
set search_path = ''
as $$
declare
  last public.claude_actions;
begin
  perform public.claude_check_scope((select r.job_id from public.claude_requests r where r.id = request), kind, item);
  perform public.claude_check_hold(request, action, kind, item);
  select * into last from public.claude_actions a where a.kind = claude_record.kind and a.item = claude_record.item order by a.id desc limit 1;
  if action = 'edit' and last.action = 'edit' and last.request_id = request and last.settled_at is null and last.after = claude_record.before then
    update public.claude_actions a set after = claude_record.after, made_at = now() where a.id = last.id;
  else
    insert into public.claude_actions (request_id, action, kind, item, name, before, after, lists, affects)
      values (request, action, kind, item, name, before, after, lists, case kind when 'layout' then public.cv_used_by(item::uuid) else '{}' end);
  end if;
  update public.claude_requests r
    set saves = r.saves + 1, finished_at = null, settled_at = null, left_to_do = coalesce(claude_record.left_to_do, r.left_to_do)
    where r.id = request;
end;
$$;

create or replace function public.claude_answer(request uuid, comment uuid, body text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  doc uuid := (select n.document_id from public.cv_notes n where n.id = comment);
  about text := (select n.game from public.portfolio_notes n where n.id = comment);
begin
  if doc is null and about is null then
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
  perform public.claude_check_scope(r.job_id, case when doc is null then 'post' else 'cv' end, coalesce(doc::text, about));
  perform public.claude_check_hold(r.id, 'answer', case when doc is null then 'post' else 'cv' end, coalesce(doc::text, about));
  if doc is not null then
    perform public.cv_add_note(doc, body, comment);
  elsif public.portfolio_can_answer(comment, about) then
    insert into public.portfolio_notes (game, reply_to, body, author) values (about, comment, body, (select auth.uid()));
  else
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
end;
$$;

create or replace function public.claude_list(request uuid, item_kind text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_reader(request);
begin
  if item_kind = 'post' then
    return jsonb_build_object('items', (
      select coalesce(jsonb_agg(jsonb_build_object('path', c.path, 'kind', c.kind, 'content', c.content, 'version', c.updated_at::text, 'base_sha', c.base_sha)), '[]')
      from public.portfolio_changes c where c.path like 'src/content/games/%' or c.path = 'src/config/tags.json'));
  end if;
  return jsonb_build_object(
    'items', (
      select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name, 'status', d.status, 'sent', d.frozen_at is not null, 'for_job', d.for_job, 'purpose', d.purpose, 'text_only', d.is_text,
        'category', g.name, 'folder', f.name, 'tags', d.tags, 'template', d.is_template, 'layout_name', l.name, 'updated_at', d.updated_at,
        'used_by', case d.kind when 'layout' then public.cv_used_by(d.id) else '{}' end) order by d.status, d.name), '[]')
      from public.cv_documents d
      left join public.cv_categories g on g.id = d.category_id left join public.cv_folders f on f.id = d.folder_id left join public.cv_documents l on l.id = d.layout_id
      where d.kind = item_kind and d.status <> 'trashed'),
    'categories', (select coalesce(jsonb_agg(g.name order by g.name), '[]') from public.cv_categories g),
    'folders', (select coalesce(jsonb_agg(f.name order by f.name), '[]') from public.cv_folders f));
end;
$$;

create or replace function public.claude_read(request uuid, item_kind text, item_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_reader(request);
begin
  return public.claude_item(item_kind, item_id);
end;
$$;

create or replace function public.claude_open(request uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  about text := coalesce(r.document_id::text, r.game);
  answer jsonb := case
    when r.job_id is not null then public.claude_job(r.job_id)
    when about is null then '{"kind": null, "comments": []}'
    else public.claude_item(coalesce((select d.kind from public.cv_documents d where d.id = r.document_id), 'post'), about) end;
begin
  update public.claude_requests set finished_at = null where id = r.id;
  return answer || jsonb_build_object('instructions', r.instructions, 'files', (
    select coalesce(jsonb_agg(jsonb_build_object('name', f.file ->> 'name', 'type', f.file ->> 'type') order by f.place), '[]')
    from jsonb_array_elements(r.files) with ordinality as f (file, place)),
    'status', case when r.started_at is null then 'new' when r.finished_at is null then 'interrupted' when r.replied_at is not null then 'replied' else 'finished' end,
    'from_chat', r.from_chat, 'holds', public.claude_holds_of(r.id), 'saves', r.saves, 'left', r.left_to_do, 'done', public.claude_done(r.id),
    'talk', case when r.replied_at is null then '[]' else (
      select coalesce(jsonb_agg(jsonb_build_object('outcome', m.outcome, 'body', m.body) order by m.id), '[]') from public.claude_messages m where m.request_id = r.id) end,
    'before', case when r.finished_at is null then (
      select a.before ->> 'content' from public.claude_actions a where a.request_id = r.id and a.item = about and a.action <> 'create' and a.before ? 'content' and a.reverted_at is null order by a.id limit 1) end);
end;
$$;

create or replace function public.claude_current(job uuid default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat, d.dismissed_at,
      public.claude_done(r.id) as done, public.claude_holds_of(r.id) as holds,
      (select m.body from public.claude_messages m where m.request_id = r.id and m.outcome is null and r.replied_at is not null order by m.id desc limit 1) as reply
    from public.claude_requests r
    left join public.claude_dismissed d on d.request_id = r.id and d.user_id = (select auth.uid())
    where r.job_id is not distinct from job and (r.settled_at is null
      or exists (select 1 from public.claude_holds h where h.request_id = r.id and h.decided_at is null)
      or (r.asked_by = (select auth.uid()) and r.finished_at is not null and (d.dismissed_at is null or d.dismissed_at < r.finished_at)))
    order by r.asked_at desc limit 100
  ) shown;
$$;

create or replace function public.claude_history(older_than timestamptz default null, many int default 30, job uuid default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat,
      public.claude_done(r.id) as done
    from public.claude_requests r
    where r.job_id is not distinct from job and (older_than is null or r.asked_at < older_than) and exists (select 1 from public.claude_actions a where a.request_id = r.id)
    order by r.asked_at desc limit least(many, 100)
  ) shown;
$$;

revoke execute on function
  public.claude_holds_of(uuid), public.claude_hold_for(uuid, text, text, text), public.claude_was_at_a_job(uuid), public.claude_check_hold(uuid, text, text, text),
  public.claude_ask_ok(uuid, text, text, text), public.claude_decide(bigint[], boolean), public.claude_begin(text), public.claude_reader(uuid)
  from public, anon, authenticated;
-- What a request waits for is read as the person who looks (claude_current).
grant execute on function
  public.claude_holds_of(uuid), public.claude_ask_ok(uuid, text, text, text), public.claude_decide(bigint[], boolean), public.claude_begin(text)
  to authenticated;

-- The gate: as before, and starting a request and asking for a yes.
create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|begin|ask_ok|jobs|start|past_answers|sources|fit|save_answers))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;
