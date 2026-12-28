-- How Roger sounds, learned from what they change in the drafts. Each edit made by hand is kept with who made
-- it, so their Claude can compare its first draft with what was sent and leave out what anyone else changed.
-- For anyone else, Claude gets what they changed by hand, to say where it sounds less like Roger.

-- ── edits by hand ────────────────────────────────────────────────────────────────────

create table public.job_hand_edits (
  id bigint generated always as identity primary key,
  answer_id uuid references public.job_answers (id) on delete cascade,
  document_id uuid references public.cv_documents (id) on delete cascade,
  -- Null for one from before this table that can't be matched to a person for certain.
  made_by uuid references auth.users (id) on delete set null,
  before text not null,
  after text not null,
  made_at timestamptz not null default now(),
  -- When this person's Claude looked at how it sounds.
  checked_at timestamptz,
  check (num_nonnulls(answer_id, document_id) = 1)
);
create index job_hand_edits_answer on public.job_hand_edits (answer_id, id) where answer_id is not null;
create index job_hand_edits_document on public.job_hand_edits (document_id, id) where document_id is not null;

alter table public.job_hand_edits enable row level security;
revoke all on public.job_hand_edits from anon, authenticated;
grant select on public.job_hand_edits to authenticated;
create policy "admins read hand edits" on public.job_hand_edits for select to authenticated using ((select public.cv_can_use()));
-- An editor saves as someone types, and that only changes the row that's there.
create trigger job_hand_edits_announce after insert or delete on public.job_hand_edits
  for each statement execute function public.portfolio_announce('claude');

-- One row for all that a person changes in a row. Claude's own changes are in claude_actions.
create function public.job_log_hand_edit(answer uuid, document uuid, was text, is_now text) returns void
language plpgsql set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  last public.job_hand_edits;
begin
  if me is null or public.is_connected_app() then
    return;
  end if;
  select * into last from public.job_hand_edits h where h.answer_id = answer or h.document_id = document order by h.id desc limit 1;
  if last.made_by = me and last.after = was and last.checked_at is null
    and not exists (select 1 from public.claude_actions a where a.kind = case when answer is null then 'cv' else 'answer' end and a.item = coalesce(answer, document)::text and a.made_at > last.made_at) then
    if last.before = is_now then
      delete from public.job_hand_edits h where h.id = last.id;
    else
      update public.job_hand_edits h set after = is_now, made_at = now() where h.id = last.id;
    end if;
  else
    insert into public.job_hand_edits (answer_id, document_id, made_by, before, after) values (answer, document, me, was, is_now);
  end if;
end;
$$;

create function public.job_answer_by_hand() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.job_log_hand_edit(new.id, null, old.answer, new.answer);
  return null;
end;
$$;
create trigger job_answer_by_hand after update of answer on public.job_answers
  for each row when (new.answer is distinct from old.answer) execute function public.job_answer_by_hand();

create function public.job_document_by_hand() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.job_log_hand_edit(null, new.id, old.content, new.content);
  return null;
end;
$$;
create trigger job_document_by_hand after update of content on public.cv_documents
  for each row when (new.for_job and new.content is distinct from old.content) execute function public.job_document_by_hand();

-- The texts of a job, as they are now.
create function public.job_texts(job uuid) returns table (kind text, item text, name text, slot text, place int, content text)
language sql stable set search_path = '' as $$
  select 'answer', a.id::text, a.question, null, a.place, a.answer from public.job_answers a where a.job_id = job
  union all
  select 'cv', d.id::text, d.name, x.slot, 0, d.content from public.job_documents x join public.cv_documents d on d.id = x.document_id where x.job_id = job;
$$;

-- For the panel, all of these jobs' in one go. The texts are only read when someone opens one.
create function public.job_edits_by_hand(jobs uuid[]) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', h.id, 'item', coalesce(h.answer_id, h.document_id), 'made_by', h.made_by, 'made_at', h.made_at, 'checked_at', h.checked_at) order by h.id desc), '[]')
  from public.job_hand_edits h
  where h.answer_id in (select a.id from public.job_answers a where a.job_id = any (jobs)) or h.document_id in (select d.document_id from public.job_documents d where d.job_id = any (jobs));
$$;

-- The ones from before: where a text isn't what Claude left, someone changed it in between. Whose it was is
-- known when the last change of an answer was a person's, or when only one person edited that job by hand.
insert into public.job_hand_edits (answer_id, document_id, made_by, before, after, made_at)
  select case s.kind when 'answer' then s.item::uuid end, case s.kind when 'cv' then s.item::uuid end,
    coalesce(
      case when s.next_id is null then (select a.updated_by from public.job_answers a where s.kind = 'answer' and a.id::text = s.item and not a.through_claude) end,
      (select min(e.made_by::text)::uuid from public.job_events e where e.job_id = s.job_id and e.action = 'edited' and not e.through_claude having count(distinct e.made_by) = 1 and count(*) = count(e.made_by))),
    s.after, s.became, s.became_at
  from (
    select j.id as job_id, t.kind, t.item, a.after ->> 'content' as after, lead(a.id) over one as next_id,
      case when lead(a.id) over one is null then t.content else lead(a.before ->> 'content') over one end as became,
      case when lead(a.id) over one is null then greatest(a.made_at + interval '1 millisecond', (select d.updated_at from public.cv_documents d where t.kind = 'cv' and d.id::text = t.item), (select x.updated_at from public.job_answers x where t.kind = 'answer' and x.id::text = t.item))
        else lead(a.made_at) over one - interval '1 millisecond' end as became_at
    from public.jobs j cross join lateral public.job_texts(j.id) t
    join public.claude_actions a on a.kind = t.kind and a.item = t.item and a.after ? 'content'
    window one as (partition by t.kind, t.item order by a.id)) s
  where s.became <> s.after
  order by s.became_at;

-- ── the first draft and what became of it ────────────────────────────────────────────

-- The applications whose first draft was compared with what was sent, and how many of its sentences went out as they were.
create table public.job_lessons (
  job_id uuid primary key references public.jobs (id) on delete cascade,
  learned_at timestamptz not null default now(),
  kept int not null check (kept >= 0),
  total int not null check (total >= kept)
);
alter table public.job_lessons enable row level security;
revoke all on public.job_lessons from anon, authenticated;

-- What happened to each text of a job, in order. A draft is what Claude wrote before anyone changed that text or
-- said something about it. Anything else of Claude's is by whoever asked for it.
create function public.job_text_steps(job uuid) returns table (kind text, item text, person uuid, is_claude boolean, is_draft boolean, before text, after text, made_at timestamptz)
language sql stable set search_path = '' as $$
  select t.kind, t.item, r.asked_by, true,
    a.request_id = (select f.request_id from public.claude_actions f where f.kind = t.kind and f.item = t.item order by f.id limit 1)
      and not exists (select 1 from public.claude_messages m where m.request_id = a.request_id and m.outcome is null and m.said_at <= a.made_at)
      and not exists (select 1 from public.job_hand_edits h where coalesce(h.answer_id, h.document_id)::text = t.item and h.made_at <= a.made_at),
    coalesce(a.before ->> 'content', ''), a.after ->> 'content', a.made_at
  from public.job_texts(job) t join public.claude_actions a on a.kind = t.kind and a.item = t.item and a.after ? 'content' join public.claude_requests r on r.id = a.request_id
  union all
  select t.kind, t.item, h.made_by, false, false, h.before, h.after, h.made_at
  from public.job_texts(job) t join public.job_hand_edits h on coalesce(h.answer_id, h.document_id)::text = t.item;
$$;

create function public.claude_check_owner() returns void
language plpgsql stable set search_path = '' as $$
begin
  if public.portfolio_my_role() is distinct from 'owner' then
    raise exception 'Only the Owner''s own edits show how they sound, so only their Claude can compare drafts' using errcode = '42501';
  end if;
end;
$$;

-- The applications that went out with changes by the Owner, or that they asked for, and weren't compared yet. Empty for anyone else.
create function public.claude_to_learn() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'company', j.company, 'title', j.title) order by j.applied_at desc, j.id), '[]') from public.jobs j
  where public.portfolio_my_role() = 'owner' and j.is_applied
    and not exists (select 1 from public.job_lessons l where l.job_id = j.id)
    and exists (select 1 from public.job_text_steps(j.id) s where not s.is_draft and s.person = (select auth.uid()));
$$;

-- Each text of an application with its steps, and what the Owner said about it.
create function public.claude_drafts(job uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  j public.jobs := (select x from public.jobs x where x.id = claude_drafts.job);
begin
  perform public.claude_check_owner();
  if j.id is null then
    raise exception 'There''s no job with the id %', claude_drafts.job using errcode = 'P0002';
  end if;
  return jsonb_build_object('id', j.id, 'company', j.company, 'title', j.title, 'is_sent', j.is_applied,
    'texts', (select coalesce(jsonb_agg(jsonb_build_object('kind', t.kind, 'name', t.name, 'slot', t.slot, 'content', t.content, 'steps',
        (select coalesce(jsonb_agg(jsonb_build_object('is_draft', s.is_draft, 'is_mine', not s.is_draft and s.person is not distinct from me, 'before', s.before, 'after', s.after) order by s.made_at, s.is_claude desc), '[]')
          from public.job_text_steps(j.id) s where s.kind = t.kind and s.item = t.item)) order by t.place, t.slot, t.item), '[]')
      from public.job_texts(j.id) t),
    -- The first request only asks for the drafts. Every one after it says what to change.
    'words', (select coalesce(jsonb_agg(w.body order by w.said_at), '[]') from (
      select r.instructions as body, r.asked_at as said_at from public.claude_requests r
        where r.asked_by = me and (r.job_id = j.id or r.document_id in (select d.document_id from public.job_documents d where d.job_id = j.id))
          and r.id <> (select f.id from public.claude_requests f where f.job_id = j.id order by f.asked_at, f.id limit 1)
      union all
      select m.body, m.said_at from public.claude_messages m join public.claude_requests r on r.id = m.request_id
        where m.outcome is null and m.author = me and (r.job_id = j.id or r.document_id in (select d.document_id from public.job_documents d where d.job_id = j.id))) w));
end;
$$;

create function public.claude_learned(job uuid, kept int, total int) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.claude_check_owner();
  if not exists (select 1 from public.jobs j where j.id = job and j.is_applied) then
    raise exception 'This application wasn''t sent yet, so it can still change. Compare it again once it was.' using errcode = '55000';
  end if;
  insert into public.job_lessons as l (job_id, kept, total) values (job, claude_learned.kept, claude_learned.total)
    on conflict (job_id) do update set learned_at = now(), kept = excluded.kept, total = excluded.total;
end;
$$;

-- The last comparisons, the oldest first, to see whether the first drafts get closer.
create function public.claude_lessons() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.claude_check_owner();
  return (select coalesce(jsonb_agg(jsonb_build_object('company', x.company, 'title', x.title, 'kept', x.kept, 'total', x.total) order by x.applied_at), '[]') from (
    select j.company, j.title, j.applied_at, l.kept, l.total from public.job_lessons l join public.jobs j on j.id = l.job_id where l.total > 0 order by j.applied_at desc limit 8) x);
end;
$$;

-- ── anyone else's edits ──────────────────────────────────────────────────────────────

-- What the person who asked changed by hand in the texts a request is about, and their Claude didn't look at yet.
create function public.claude_unchecked(request uuid) returns setof public.job_hand_edits
language sql stable set search_path = '' as $$
  select h.* from public.claude_requests r join public.job_hand_edits h on h.made_by = r.asked_by and h.checked_at is null
  where r.id = request and case when exists (select 1 from public.claude_subjects(r.id)) then coalesce(h.answer_id, h.document_id)::text in (select s.item from public.claude_subjects(r.id) s)
    else coalesce(h.answer_id, h.document_id)::text in (select t.item from public.job_texts(r.job_id) t) end;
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
    -- Whose voice an application has to keep, when it isn't the one of whoever asked.
    'voice', (
      select jsonb_build_object('of', coalesce(nullif((select m.display_name from public.portfolio_members m where m.role = 'owner'), ''), 'the Owner'),
        'edits', (select coalesce(jsonb_agg(jsonb_build_object('item', coalesce(h.answer_id, h.document_id), 'name', coalesce((select a.question from public.job_answers a where a.id = h.answer_id), (select d.name from public.cv_documents d where d.id = h.document_id)), 'before', h.before, 'after', h.after) order by h.id), '[]') from public.claude_unchecked(r.id) h))
      from public.claude_requests r where r.id = request and public.portfolio_my_role() <> 'owner'
        and (r.job_id is not null or exists (select 1 from public.job_documents d where d.document_id = r.document_id))),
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
  -- Only what was there when it was read. Nothing was looked at when Claude couldn't do it.
  if claude_finish.outcome in ('done', 'partly') then
    update public.job_hand_edits h set checked_at = now() where h.made_at <= r.opened_at and h.id in (select u.id from public.claude_unchecked(r.id) u);
  end if;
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

create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|begin|ask_ok|jobs|start|past_answers|sources|texts|media|media_delete|background|picture|view|pdf|pdf_ask|job_find|job_add|job_status|fit|unrated|rate_jobs|answers|save_answers|application|say|to_learn|drafts|learned|lessons))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;

revoke execute on function
  public.job_log_hand_edit(uuid, uuid, text, text), public.job_answer_by_hand(), public.job_document_by_hand(), public.job_texts(uuid), public.job_text_steps(uuid), public.job_edits_by_hand(uuid[]),
  public.claude_check_owner(), public.claude_to_learn(), public.claude_drafts(uuid), public.claude_learned(uuid, int, int), public.claude_lessons(), public.claude_unchecked(uuid)
  from public, anon, authenticated;
grant execute on function public.job_edits_by_hand(uuid[]), public.claude_to_learn(), public.claude_drafts(uuid), public.claude_learned(uuid, int, int), public.claude_lessons() to authenticated;
