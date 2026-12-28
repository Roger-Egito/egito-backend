-- A request about one answer to a job's form, which loads that answer and can save nothing else,
-- and an application as one thing to review on the Changes page.

-- No foreign key: an answer that's deleted must leave its request with nothing to save, never with the whole job.
alter table public.claude_requests add column answer_id uuid;
grant select (answer_id) on public.claude_requests to authenticated;
create index claude_requests_answer_id on public.claude_requests (answer_id) where answer_id is not null;

-- ── what it can change ───────────────────────────────────────────────────────────────

drop function public.claude_check_scope(uuid, text, text);
create function public.claude_check_scope(r public.claude_requests, kind text, item text) returns void
language plpgsql stable set search_path = '' as $$
begin
  if r.answer_id is not null and (kind, item) is distinct from ('answer', r.answer_id::text) then
    raise exception 'Nothing was changed. This request is about one answer, and can only save that one: %. For anything else, the person has to ask for it.', r.answer_id using errcode = '42501';
  elsif r.job_id is not null and kind not in ('fit', 'context') and not (
    (kind = 'cv' and exists (select 1 from public.job_documents d where d.job_id = r.job_id and d.document_id::text = item))
    or (kind = 'answer' and exists (select 1 from public.job_answers a where a.job_id = r.job_id and a.id::text = item))) then
    raise exception 'Nothing was changed. A request about a job only changes that job''s own CV, letter and answers. To start from another CV, copy it: the copy is the job''s.' using errcode = '42501';
  end if;
end;
$$;

-- What Claude does after a reply is a step of its own, so reverting it leaves what was there before the reply.
create or replace function public.claude_record(request uuid, action text, kind text, item text, name text, before jsonb, after jsonb, left_to_do text default null, lists jsonb default null) returns void
language plpgsql set search_path = '' as $$
declare
  last public.claude_actions;
  r public.claude_requests := (select x from public.claude_requests x where x.id = request);
begin
  perform public.claude_check_scope(r, kind, item);
  perform public.claude_check_hold(request, action, kind, item);
  select * into last from public.claude_actions a where a.kind = claude_record.kind and a.item = claude_record.item order by a.id desc limit 1;
  if action = 'edit' and last.action = 'edit' and last.request_id = request and last.settled_at is null and last.after = claude_record.before
    and last.made_at > coalesce(r.replied_at, '-infinity') then
    update public.claude_actions a set after = claude_record.after, made_at = now() where a.id = last.id;
  else
    insert into public.claude_actions (request_id, action, kind, item, name, before, after, lists, affects)
      values (request, action, kind, item, name, before, after, lists, case kind when 'layout' then public.cv_used_by(item::uuid) else '{}' end);
  end if;
  update public.claude_requests q
    set saves = q.saves + 1, finished_at = null, settled_at = null, left_to_do = coalesce(claude_record.left_to_do, q.left_to_do)
    where q.id = request;
end;
$$;

create or replace function public.claude_answer(request uuid, comment uuid, body text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
  doc uuid := (select n.document_id from public.cv_notes n where n.id = comment);
  about text := (select n.game from public.portfolio_notes n where n.id = comment);
begin
  if doc is null and about is null then
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
  perform public.claude_check_scope(r, case when doc is null then 'post' else 'cv' end, coalesce(doc::text, about));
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

create or replace function public.claude_save_answers(request uuid, answers jsonb, left_to_do text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
  given jsonb;
  a public.job_answers;
  was public.job_answers;
  result jsonb := '[]';
begin
  if r.job_id is null then
    raise exception 'This request isn''t about a job' using errcode = '22023';
  end if;
  if r.answer_id is not null and exists (select 1 from jsonb_array_elements(answers) x (given) where x.given ->> 'id' is distinct from r.answer_id::text) then
    perform public.claude_check_scope(r, 'answer', null);
  end if;
  for given in select x.value from jsonb_array_elements(answers) with ordinality x order by x.ordinality loop
    if given ? 'id' then
      select * into was from public.job_answers x where x.id = (given ->> 'id')::uuid and x.job_id = r.job_id for update;
      if not found then
        raise exception 'This job has no answer with the id %', given ->> 'id' using errcode = 'P0002';
      end if;
      if was.version is distinct from (given ->> 'version')::int then
        result := result || jsonb_build_object('id', was.id, 'question', was.question, 'version', was.version, 'max_length', was.max_length, 'saved', false, 'answer', was.answer);
        continue;
      end if;
      update public.job_answers x set answer = coalesce(given ->> 'answer', x.answer), needs_input = nullif(btrim(given ->> 'needs_input'), ''), kind = coalesce(given ->> 'kind', x.kind)
        where x.id = was.id returning * into a;
      if a.answer <> was.answer then
        perform public.claude_record(r.id, 'edit', 'answer', a.id::text, left(a.question, 200), jsonb_build_object('content', was.answer), jsonb_build_object('content', a.answer), left_to_do);
      end if;
    else
      select * into was from public.job_answers x where x.job_id = r.job_id and lower(btrim(x.question)) = lower(btrim(given ->> 'question'));
      if found then
        raise exception 'This job has that question already, with the id %: %', was.id, was.question using errcode = '23505';
      end if;
      insert into public.job_answers (job_id, place, question, kind, answer, max_length, is_required, needs_input)
        values (r.job_id, (select coalesce(max(x.place), 0) + 1 from public.job_answers x where x.job_id = r.job_id), given ->> 'question', coalesce(given ->> 'kind', 'other'), coalesce(given ->> 'answer', ''),
          (given ->> 'max_length')::int, coalesce((given ->> 'is_required')::boolean, false), nullif(btrim(given ->> 'needs_input'), ''))
        returning * into a;
      perform public.claude_record(r.id, 'create', 'answer', a.id::text, left(a.question, 200), '{}', jsonb_build_object('content', a.answer), left_to_do);
    end if;
    result := result || jsonb_build_object('id', a.id, 'question', a.question, 'version', a.version, 'max_length', a.max_length, 'saved', true, 'answer', a.answer);
  end loop;
  return result;
end;
$$;

create or replace function public.claude_fit(request uuid, fit int, notes text, blockers jsonb default null, reach text default null, category text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  if r.job_id is null then
    raise exception 'This request isn''t about a job' using errcode = '22023';
  end if;
  perform public.claude_check_scope(r, 'fit', null);
  perform public.job_propose_fit(r.job_id, fit, notes, blockers, reach, category);
end;
$$;

create or replace function public.context_propose(file text, base int, body text, why text, seen int default 0, request uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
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
  if request is not null then
    perform public.claude_check_scope(public.claude_lock(request), 'context', null);
    update public.context_proposals c set request_ids = c.request_ids || request where c.id = p.id and not request = any (c.request_ids);
    -- It goes on until Claude says it's done, like after any other save.
    update public.claude_requests r set finished_at = null where r.id = request;
  end if;
  return jsonb_build_object('id', p.id, 'revision', p.revision);
end;
$$;

-- ── asking for it ────────────────────────────────────────────────────────────────────

-- Two chats can each work on an answer of their own, but not on the same one, nor beside one that has the whole job.
create or replace function public.claude_at_job(job uuid, besides uuid default null) returns uuid
language sql stable set search_path = '' as $$
  select r.asked_by from public.claude_requests r
  where r.job_id = job and r.id is distinct from besides
    and (r.answer_id is null or r.answer_id is not distinct from coalesce((select b.answer_id from public.claude_requests b where b.id = besides), r.answer_id))
    and r.finished_at is null and r.stopped_at is null and r.heard_at > now() - interval '15 minutes'
  order by r.heard_at desc limit 1;
$$;

create function public.job_ask_answer(answer uuid, instructions text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  a public.job_answers := (select x from public.job_answers x where x.id = job_ask_answer.answer);
  j public.jobs;
  made uuid;
begin
  if a.id is null then
    raise exception 'This answer doesn''t exist anymore' using errcode = 'P0002';
  end if;
  j := public.job_decide(a.job_id);
  perform public.job_check_open(j);
  if j.status in ('skipped', 'expired') then
    raise exception 'Nobody is applying to % at % anymore', j.title, j.company using errcode = '55000';
  end if;
  insert into public.claude_requests (job_id, answer_id, instructions) values (j.id, a.id, btrim(job_ask_answer.instructions)) returning id into made;
  if public.claude_at_job(j.id, made) is not null then
    raise exception 'Nothing was asked. Claude is working on this right now, so wait until it''s done.' using errcode = '55000';
  end if;
  -- The new one takes the place of any that wasn't done.
  update public.claude_requests r set stopped_at = now() where r.answer_id = a.id and r.id <> made and r.finished_at is null and r.stopped_at is null;
  return made;
end;
$$;

-- The drafts of a whole job are apart from these.
create or replace function public.claude_start(job uuid, instructions text default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  j public.jobs := public.job_lock(job);
  request uuid;
begin
  if j.is_applied or j.status in ('skipped', 'expired') then
    raise exception 'Nobody is applying to % at % anymore: it''s %.', j.title, j.company, case when j.is_applied then 'sent' else j.status end using errcode = '55000';
  end if;
  if btrim(coalesce(instructions, '')) = '' then
    select r.id into request from public.claude_requests r
      where r.job_id = job and r.asked_by = (select auth.uid()) and r.stopped_at is null and r.settled_at is null and r.answer_id is null and (r.finished_at is null or r.replied_at is not null)
      order by r.asked_at desc limit 1;
    if request is not null then
      return request;
    elsif j.status <> 'new' then
      raise exception 'This job has its drafts already. To change them, say what the person asked for in instructions.' using errcode = '55000';
    end if;
  end if;
  if public.claude_at_job(job) is not null then
    raise exception 'Another chat with Claude is working on this job right now. Leave it to that one.' using errcode = '55000';
  end if;
  insert into public.claude_requests (job_id, instructions) values (job, coalesce(nullif(btrim(instructions), ''), 'Draft this application.')) returning id into request;
  return request;
end;
$$;

create or replace function public.claude_jobs() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(to_jsonb(shown) order by shown.fit desc nulls last, shown.posted_at desc nulls last, shown.found_at desc), '[]') from (
      select j.id, j.company, j.title, j.location, j.reach, j.posted_at, j.found_at, q.started_at is not null as is_started,
        public.claude_at_job(j.id, q.id) is not null as is_taken, coalesce((p.data ->> 'fit')::int, j.fit) as fit
      from public.jobs j
      left join public.job_proposals p on p.job_id = j.id and p.what = 'fit' and p.decided_at is null
      join lateral (
        select r.id, r.started_at from public.claude_requests r
        where r.job_id = j.id and r.asked_by = (select auth.uid()) and r.stopped_at is null and r.settled_at is null and r.answer_id is null and (r.finished_at is null or r.replied_at is not null)
        order by r.asked_at desc limit 1) q on true
      where not j.is_applied
      order by coalesce((p.data ->> 'fit')::int, j.fit) desc nulls last, j.posted_at desc nulls last, j.found_at desc limit 30
    ) shown);
end;
$$;

create or replace function public.job_requests() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(shown)), '[]') from (
    select distinct on (r.job_id) r.job_id, r.id, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.stopped_at, r.replied_at, r.outcome, d.dismissed_at
    from public.claude_requests r
    left join public.claude_dismissed d on d.request_id = r.id and d.user_id = (select auth.uid())
    where r.job_id is not null and r.answer_id is null and r.settled_at is null and r.stopped_at is null
    order by r.job_id, r.asked_at desc, r.id) shown;
$$;

create or replace function public.job_ask_drafts(jobs uuid[], instructions text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  one uuid;
  j public.jobs;
  request uuid;
begin
  if coalesce(cardinality(jobs), 0) not between 1 and 30 then
    raise exception 'Pick from 1 to 30 jobs' using errcode = '22023';
  end if;
  for one in select distinct x.id from unnest(jobs) x (id) order by x.id loop
    j := public.job_lock(one);
    if j.is_applied or j.status in ('skipped', 'expired') then
      raise exception 'Nothing was asked. Nobody is applying to % at % anymore, so leave it out.', j.title, j.company using errcode = '55000';
    elsif public.claude_at_job(j.id) is not null then
      raise exception 'Nothing was asked. Claude is working on % at % right now, so leave it out or wait.', j.title, j.company using errcode = '55000';
    end if;
    -- The new one takes the place of any that wasn't done, whoever asked, so nobody drafts the job twice.
    update public.claude_requests r set stopped_at = now() where r.job_id = j.id and r.answer_id is null and r.finished_at is null and r.stopped_at is null;
    insert into public.claude_requests (job_id, instructions) values (j.id, btrim(job_ask_drafts.instructions)) returning id into request;
  end loop;
  -- With the ones asked for before, since Claude gets one list.
  return jsonb_build_object('request', request, 'waiting', jsonb_array_length(public.claude_jobs()));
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
        left_to_do = case claude_finish.outcome when 'done' then null else q.left_to_do end
    where q.id = r.id;
  insert into public.claude_messages (request_id, author, outcome, body) values (r.id, r.asked_by, claude_finish.outcome, claude_finish.summary);
  select * into j from public.jobs x where x.id = r.job_id;
  if j.status = 'new' and r.answer_id is null and claude_finish.outcome in ('done', 'partly') and public.job_is_drafted(j.id) then
    insert into public.job_proposals as p (what, job_id, seen, data, why) values ('status', j.id, j.status, '{"status": "ready"}', 'Its drafts are done.')
      on conflict (job_id, what) where decided_at is null and job_id is not null
      do update set seen = excluded.seen, data = excluded.data, why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  end if;
  return jsonb_build_object('done', public.claude_done(r.id), 'proposed', public.claude_proposed(r.id), 'is_for_job', r.job_id is not null);
end;
$$;

-- ── opening it ───────────────────────────────────────────────────────────────────────

-- By what Claude did in this request, or in any other when it did nothing in this one yet.
create or replace function public.claude_is_changed(request uuid, of_kind text, of_item text) returns boolean
language sql stable set search_path = '' as $$
  select coalesce((
    select a.reverted_at is not null or (a.after ->> 'content') is distinct from case of_kind
      when 'answer' then (select x.answer from public.job_answers x where x.id::text = of_item)
      when 'post' then (select x.content from public.portfolio_changes x where x.path = public.claude_path(of_kind, of_item))
      when 'site' then (select x.content from public.portfolio_changes x where x.path = public.claude_path(of_kind, of_item))
      else (select x.content from public.cv_documents x where x.id::text = of_item) end
    from public.claude_actions a
    where a.kind = of_kind and a.item = of_item and a.after ? 'content' order by a.request_id = request desc, a.id desc limit 1), false);
$$;

-- What it's about: the one answer, or what the person's last words say. Null when it has to be read whole.
create or replace function public.claude_focus(request uuid) returns jsonb
language sql stable set search_path = '' as $$
  select (select coalesce(jsonb_agg(x.item || jsonb_build_object('is_changed', public.claude_is_changed(request, x.item ->> 'kind', x.item ->> 'item')) order by x.place), '[]')
    from jsonb_array_elements(f.about) with ordinality x (item, place))
  from public.claude_requests r
  cross join lateral (select case
    when r.answer_id is not null then jsonb_build_array(jsonb_build_object('kind', 'answer', 'item', r.answer_id))
    when r.replied_at is not null then (select n.about from public.claude_messages n where n.request_id = r.id and n.outcome is null order by n.id desc limit 1) end as about) f
  where r.id = request and f.about is not null;
$$;

create or replace function public.claude_open(request uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  one uuid := (select r.answer_id from public.claude_requests r where r.id = request and r.asked_by = (select auth.uid()));
begin
  if one is not null and not exists (select 1 from public.job_answers a where a.id = one) then
    raise exception 'The answer this was about was deleted, so there''s nothing to change. Tell the person.' using errcode = 'P0002';
  end if;
  return public.claude_open_saved(request) || jsonb_build_object(
    'about', public.claude_focus(request),
    'answer_id', one,
    'pdfs', (
      select coalesce(jsonb_agg(jsonb_build_object('role', p.role, 'name', d.name, 'is_done', p.done_at is not null, 'problem', p.problem, 'notes', p.notes) order by p.asked_at), '[]')
      from public.claude_pdfs p join public.cv_documents d on d.id = p.document_id where p.request_id = request));
end;
$$;

create or replace function public.claude_current(job uuid default null) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat, r.chat_url, r.answer_id, d.dismissed_at,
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
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat, r.answer_id,
      public.claude_done(r.id) as done, public.claude_proposed(r.id) as proposed
    from public.claude_requests r
    where r.job_id is not distinct from job and (older_than is null or r.asked_at < older_than) and (exists (select 1 from public.claude_actions a where a.request_id = r.id) or exists (select 1 from public.context_proposals p where r.id = any (p.request_ids)))
    order by r.asked_at desc limit least(many, 100)
  ) shown;
$$;

-- ── reviewing it ─────────────────────────────────────────────────────────────────────

-- The jobs with something of Claude's to look at: what it changed and nobody decided about, an answer
-- to this person that they didn't close, or drafts it says are ready.
create function public.job_reviews() returns uuid[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(j.id order by j.status_at desc, j.id), '{}') from public.jobs j
  where not j.is_applied and j.status not in ('skipped', 'expired') and (
    exists (select 1 from public.claude_requests r where r.job_id = j.id and r.settled_at is null and (r.saves > 0
      or (r.asked_by = (select auth.uid()) and r.finished_at is not null
        and not exists (select 1 from public.claude_dismissed d where d.request_id = r.id and d.user_id = r.asked_by and d.dismissed_at >= r.finished_at))))
    or exists (select 1 from public.job_proposals p where p.job_id = j.id and p.decided_at is null and p.what = 'status' and p.data ->> 'status' = 'ready'));
$$;

-- What was asked about each of these jobs, for all of them in one go.
create function public.job_talks(jobs uuid[]) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_object_agg(j.id, public.claude_current(j.id)), '{}') from unnest(jobs) j (id);
$$;

-- Saying yes to the drafts is a yes to what Claude did in them until then.
create function public.job_settle_until(job uuid, until timestamptz) returns void
language sql set search_path = '' as $$
  update public.claude_actions a set settled_at = now()
    where a.settled_at is null and a.made_at <= until and a.request_id in (select r.id from public.claude_requests r where r.job_id = job);
  select public.claude_settle_requests(array(select r.id from public.claude_requests r where r.job_id = job));
$$;
create function public.job_settle_approved() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.job_settle_until(new.job_id, now());
  return null;
end;
$$;
create trigger settle_approved after update of decided_at on public.job_proposals
  for each row when (old.decided_at is null and new.is_approved and new.what = 'status' and new.job_id is not null) execute function public.job_settle_approved();
-- The ones approved before this, so they don't all come to the Changes page.
select public.job_settle_until(p.job_id, max(p.decided_at)) from public.job_proposals p where p.is_approved and p.what = 'status' and p.job_id is not null group by p.job_id;

revoke execute on function
  public.claude_check_scope(public.claude_requests, text, text), public.job_ask_answer(uuid, text), public.job_reviews(), public.job_talks(uuid[]), public.job_settle_until(uuid, timestamptz), public.job_settle_approved()
  from public, anon, authenticated;
grant execute on function public.job_ask_answer(uuid, text), public.job_reviews(), public.job_talks(uuid[]) to authenticated;
