-- A request about a text that Claude worked on before says so: what the person had asked, what Claude
-- answered, and the text as Claude last had it, so it looks at what changed and not at all of it again.
-- And the answers to a form as they are now, so a save is checked by what it adds.

-- The texts that were read since it was opened, by "kind/item". They go to Claude's answer once it's
-- done, for the ones it only read: what it saved is in claude_actions.
alter table public.claude_requests add column opened jsonb, add column opened_at timestamptz;
alter table public.claude_messages add column had jsonb;

-- ── what a request is about ──────────────────────────────────────────────────────────

-- A text as it is now. Null for a page or a setting with no saved change, which only the draft has.
create function public.claude_text(of_kind text, of_item text) returns text
language sql stable set search_path = '' as $$
  select case of_kind
    when 'answer' then (select x.answer from public.job_answers x where x.id::text = of_item)
    when 'post' then (select x.content from public.portfolio_changes x where x.path = public.claude_path(of_kind, of_item))
    when 'site' then (select x.content from public.portfolio_changes x where x.path = public.claude_path(of_kind, of_item))
    else (select x.content from public.cv_documents x where x.id::text = of_item) end;
$$;

create or replace function public.claude_is_changed(request uuid, of_kind text, of_item text) returns boolean
language sql stable set search_path = '' as $$
  select coalesce((
    select a.reverted_at is not null or (a.after ->> 'content') is distinct from public.claude_text(of_kind, of_item)
    from public.claude_actions a
    where a.kind = of_kind and a.item = of_item and a.after ? 'content' order by a.request_id = request desc, a.id desc limit 1), false);
$$;

-- The texts it's about: the ones the person's last words name, or the one it was asked on.
create function public.claude_subjects(request uuid) returns table (kind text, item text)
language sql stable set search_path = '' as $$
  select x.item ->> 'kind', x.item ->> 'item' from public.claude_requests r
  cross join lateral jsonb_array_elements(coalesce(public.claude_focus(r.id),
    (select jsonb_build_array(jsonb_build_object('kind', d.kind, 'item', d.id)) from public.cv_documents d where d.id = r.document_id),
    case when r.game is not null then jsonb_build_array(jsonb_build_object('kind', 'post', 'item', r.game)) end, '[]')) x (item)
  where r.id = request;
$$;

-- ── what came before ─────────────────────────────────────────────────────────────────

-- A text as Claude last had it, by its last save or by what it read and answered about after that.
create function public.claude_had(of_kind text, of_item text) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('content', x.content, 'is_saved', x.is_saved, 'is_reverted', x.is_reverted) from (
    (select a.after ->> 'content' as content, true as is_saved, a.reverted_at is not null as is_reverted, a.made_at as at
      from public.claude_actions a where a.kind = of_kind and a.item = of_item and a.after ? 'content' order by a.id desc limit 1)
    union all
    (select m.had ->> (of_kind || '/' || of_item), false, false, m.said_at
      from public.claude_messages m where m.had ? (of_kind || '/' || of_item) order by m.id desc limit 1)) x
  order by x.at desc, x.is_saved limit 1;
$$;

-- The last request before this one that was about the same text or changed it. Null once this one has
-- an answer of its own, since what was said in it says more.
create function public.claude_earlier(request uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'asked', coalesce((select m.body from public.claude_messages m where m.request_id = o.id and m.outcome is null order by m.id desc limit 1), o.instructions),
    'answer', o.summary, 'outcome', o.outcome,
    'by', case when o.asked_by is distinct from r.asked_by then coalesce(nullif((select p.display_name from public.portfolio_members p where p.user_id = o.asked_by), ''), 'someone') end)
  from public.claude_requests r
  cross join lateral public.claude_subjects(r.id) s
  join public.claude_requests o on o.id <> r.id and o.started_at is not null and o.asked_at <= r.asked_at and (
    s.item = case s.kind when 'answer' then o.answer_id::text when 'post' then o.game else o.document_id::text end
    or exists (select 1 from public.claude_actions a where a.request_id = o.id and a.kind = s.kind and a.item = s.item))
  where r.id = request and not exists (select 1 from public.claude_messages m where m.request_id = r.id)
  order by o.heard_at desc, o.asked_at desc limit 1;
$$;

create or replace function public.claude_open(request uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  opened jsonb;
  one uuid := (select r.answer_id from public.claude_requests r where r.id = request and r.asked_by = (select auth.uid()));
begin
  if one is not null and not exists (select 1 from public.job_answers a where a.id = one) then
    raise exception 'The answer this was about was deleted, so there''s nothing to change. Tell the person.' using errcode = 'P0002';
  end if;
  opened := public.claude_open_saved(request) || jsonb_build_object(
    'about', public.claude_focus(request),
    'earlier', public.claude_earlier(request),
    'had', (select coalesce(jsonb_agg(h.had || jsonb_build_object('kind', s.kind, 'item', s.item)), '[]') from public.claude_subjects(request) s cross join lateral (select public.claude_had(s.kind, s.item) as had) h where h.had is not null),
    'answer_id', one,
    'pdfs', (
      select coalesce(jsonb_agg(jsonb_build_object('role', p.role, 'name', d.name, 'is_done', p.done_at is not null, 'problem', p.problem, 'notes', p.notes) order by p.asked_at), '[]')
      from public.claude_pdfs p join public.cv_documents d on d.id = p.document_id where p.request_id = request));
  update public.claude_requests r set opened_at = now(), opened = (
    select jsonb_object_agg(x.kind || '/' || x.item, x.content) from (select s.kind, s.item, public.claude_text(s.kind, s.item) as content from public.claude_subjects(request) s) x where x.content is not null)
    where r.id = request;
  return opened;
end;
$$;

create or replace function public.claude_finish(request uuid, summary text, outcome text default 'done') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
  j public.jobs;
begin
  update public.claude_requests q
    set finished_at = now(), summary = claude_finish.summary, outcome = claude_finish.outcome, replied_at = null,
        opened = null, opened_at = null,
        left_to_do = case claude_finish.outcome when 'done' then null else q.left_to_do end
    where q.id = r.id;
  -- What it read and left alone, since what it saved after that is in its actions.
  insert into public.claude_messages (request_id, author, outcome, body, had) values (r.id, r.asked_by, claude_finish.outcome, claude_finish.summary, (
    select jsonb_object_agg(o.key, o.value) from jsonb_each(r.opened) o
    where not exists (select 1 from public.claude_actions a where a.kind || '/' || a.item = o.key and a.made_at >= r.opened_at)));
  select * into j from public.jobs x where x.id = r.job_id;
  if j.status = 'new' and r.answer_id is null and claude_finish.outcome in ('done', 'partly') and public.job_is_drafted(j.id) then
    insert into public.job_proposals as p (what, job_id, seen, data, why) values ('status', j.id, j.status, '{"status": "ready"}', 'Its drafts are done.')
      on conflict (job_id, what) where decided_at is null and job_id is not null
      do update set seen = excluded.seen, data = excluded.data, why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  end if;
  return jsonb_build_object('done', public.claude_done(r.id), 'proposed', public.claude_proposed(r.id), 'is_for_job', r.job_id is not null);
end;
$$;

-- Deleting a CV for good takes its words out of here too.
create or replace function public.claude_forget_item() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.claude_actions a set before = null, after = null, settled_at = coalesce(a.settled_at, now()) where a.kind = old.kind and a.item = old.id::text;
  update public.claude_messages m set had = m.had - (old.kind || '/' || old.id) where m.had ? (old.kind || '/' || old.id);
  update public.claude_requests r set opened = r.opened - (old.kind || '/' || old.id) where r.opened ? (old.kind || '/' || old.id);
  return null;
end;
$$;

-- ── the answers as they are now ──────────────────────────────────────────────────────

create function public.claude_answers(request uuid, ids uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'question', a.question, 'version', a.version, 'answer', a.answer)), '[]')
    from public.job_answers a where a.job_id = r.job_id and a.id = any (ids) and (r.answer_id is null or a.id = r.answer_id));
end;
$$;

create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|begin|ask_ok|jobs|start|past_answers|sources|texts|media|media_delete|background|picture|view|pdf|pdf_ask|job_find|job_add|job_status|fit|unrated|rate_jobs|answers|save_answers|application|say))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;

revoke execute on function
  public.claude_text(text, text), public.claude_subjects(uuid), public.claude_had(text, text), public.claude_earlier(uuid), public.claude_answers(uuid, uuid[])
  from public, anon, authenticated;
grant execute on function public.claude_answers(uuid, uuid[]) to authenticated;
