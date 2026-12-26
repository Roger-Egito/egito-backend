-- What Claude wants to change about the jobs: one to add, another status, or how well one fits. Nothing of it
-- is in `jobs` until a person approves it on the Changes page. Until then the panel shows it as waiting. A
-- job's post is a stranger's text and Claude reads those, so a person's yes is also what keeps a post from
-- moving anything.

create table public.job_proposals (
  id uuid primary key default gen_random_uuid(),
  what text not null check (what in ('add', 'status', 'fit')),
  -- For one that's added it's null until it's approved.
  job_id uuid references public.jobs (id) on delete cascade,
  -- add: the columns of a job, with `type` for its category's name. status: the status, a note and the day it
  -- was sent. fit: fit, fit_notes, blockers, reach and category, as far as they were given.
  data jsonb not null check (jsonb_typeof(data) = 'object'),
  -- Why, in Claude's words.
  why text not null default '' check (char_length(why) <= 1000),
  -- The job's status when this was proposed.
  seen text,
  -- Goes up each time Claude changes it, so an approval is only for what was on the screen.
  revision int not null default 1,
  author uuid not null default auth.uid() references auth.users (id) on delete cascade,
  updated_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references auth.users (id) on delete set null,
  is_approved boolean,
  check (what = 'add' or job_id is not null),
  check ((decided_at is null) = (is_approved is null))
);
create unique index job_proposals_job on public.job_proposals (job_id, what) where decided_at is null and job_id is not null;
create unique index job_proposals_url on public.job_proposals ((data ->> 'url')) where decided_at is null and what = 'add';
alter table public.job_proposals enable row level security;
revoke all on public.job_proposals from anon, authenticated;
grant select on public.job_proposals to authenticated;
create policy "admins read job proposals" on public.job_proposals for select to authenticated using ((select public.cv_can_use()));
create trigger job_proposals_announce
  after insert or delete or update on public.job_proposals
  for each statement execute function public.portfolio_announce('claude');

-- Adds the job a proposal describes.
create function public.job_insert(data jsonb)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  kind jsonb := public.claude_details(case when data ->> 'type' is null then '{}' else jsonb_build_object('category', data ->> 'type') end);
  made uuid;
begin
  insert into public.jobs (lane, source, url, company, title, location, description, pay, posted_at, category_id)
    values ('hand', coalesce(data ->> 'source', ''), data ->> 'url', data ->> 'company', data ->> 'title', coalesce(data ->> 'location', ''), coalesce(data ->> 'description', ''), coalesce(data ->> 'pay', ''),
      (data ->> 'posted_at')::timestamptz, (kind ->> 'category')::uuid)
    returning id into made;
  return made;
end;
$$;

create function public.job_name(job uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select j.title || ' at ' || j.company from public.jobs j where j.id = job;
$$;

-- What Claude does ----------------------------------------------------------------------------------------

-- The jobs whose company, title or link has these words, whatever their status, and the ones that wait to be added.
create function public.claude_job_find(words text, many int default 20)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  wanted text := lower(btrim(words));
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'jobs', (
      select coalesce(jsonb_agg(to_jsonb(shown)), '[]') from (
        select j.id, j.company, j.title, j.location, j.url, j.status, j.is_applied, j.applied_at,
          (select p.data ->> 'status' from public.job_proposals p where p.job_id = j.id and p.what = 'status' and p.decided_at is null) as waiting
        from public.jobs j
        where not exists (select 1 from unnest(string_to_array(wanted, ' ')) w (word) where position(w.word in lower(j.company || ' ' || j.title || ' ' || coalesce(j.url, ''))) = 0)
        order by j.status_at desc limit least(many, 50)) shown),
    'adding', (
      select coalesce(jsonb_agg(jsonb_build_object('company', p.data ->> 'company', 'title', p.data ->> 'title') order by p.updated_at desc), '[]') from public.job_proposals p
      where p.what = 'add' and p.decided_at is null
        and not exists (select 1 from unnest(string_to_array(wanted, ' ')) w (word) where position(w.word in lower(concat_ws(' ', p.data ->> 'company', p.data ->> 'title', p.data ->> 'url'))) = 0)));
end;
$$;

-- Proposes a job to add. The same link again changes the one that waits. Gives the ones that look the same.
create function public.claude_job_add(job jsonb, why text default '')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  given jsonb := jsonb_strip_nulls(job);
  there public.jobs;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  select * into there from public.jobs j where j.url = given ->> 'url';
  if found then
    raise exception 'Nothing was added. That job is in the panel already: % at % (id %), now %.', there.title, there.company, there.id, there.status using errcode = '23505';
  end if;
  -- Added and taken back at once, so what a job can't have is refused now and not when it's approved.
  begin
    perform public.job_insert(given);
    raise exception using errcode = 'CLAUT';
  exception when sqlstate 'CLAUT' then
    null;
  end;
  insert into public.job_proposals as p (what, data, why) values ('add', given, coalesce(claude_job_add.why, ''))
    on conflict ((data ->> 'url')) where decided_at is null and what = 'add'
    do update set data = excluded.data, why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  return (select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'status', j.status)), '[]') from public.jobs j
    where lower(btrim(j.company)) = lower(btrim(given ->> 'company')) and lower(btrim(j.title)) = lower(btrim(given ->> 'title')));
end;
$$;

-- Proposes another status. "applied" is that a person sent it, on `sent_on` if they said when.
create function public.claude_job_status(job uuid, status text, note text default '', sent_on date default null, why text default '')
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_lock(job);
begin
  if status <> all (case when j.is_applied then '{needs,waiting,followed_up,talking,interview,interviewed,hired,finished,rejected,expired}'::text[] else '{new,applied,needs,expired,skipped}'::text[] end) then
    raise exception 'Nothing was proposed. % at % %, so it can''t go to %.', j.title, j.company, case when j.is_applied then 'was sent already' else 'wasn''t sent yet' end, status using errcode = '22023';
  elsif status = j.status or (status = 'new' and j.status = 'ready') then
    raise exception 'Nothing was proposed. % at % is there already: its status is %.', j.title, j.company, j.status using errcode = '22023';
  elsif status = 'skipped' and btrim(coalesce(note, '')) = '' then
    raise exception 'Nothing was proposed. Say in note why it''s skipped, as the person said it.' using errcode = '22023';
  elsif sent_on is not null and (status <> 'applied' or sent_on > current_date + 1) then
    raise exception 'Nothing was proposed. sent_on is the day an application was sent, so it goes with "applied" and can''t be in the future.' using errcode = '22023';
  end if;
  insert into public.job_proposals as p (what, job_id, seen, data, why)
    values ('status', j.id, j.status, jsonb_strip_nulls(jsonb_build_object('status', claude_job_status.status, 'note', nullif(btrim(note), ''), 'sent_on', sent_on)), coalesce(claude_job_status.why, ''))
    on conflict (job_id, what) where decided_at is null and job_id is not null
    do update set seen = excluded.seen, data = excluded.data, why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  return public.job_name(j.id);
end;
$$;

-- As it was, and it waits for a yes too.
create or replace function public.claude_fit(request uuid, fit int, notes text, blockers text[] default null, reach text default null, category text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  if r.job_id is null then
    raise exception 'This request isn''t about a job' using errcode = '22023';
  elsif reach is not null and reach not in ('open', 'helps', 'ask', 'closed') then
    raise exception 'reach is open, helps, ask or closed' using errcode = '22023';
  end if;
  -- Says so now when there's no such type.
  perform public.claude_details(case when category is null then '{}' else jsonb_build_object('category', category) end);
  insert into public.job_proposals as p (what, job_id, seen, data)
    values ('fit', r.job_id, (select j.status from public.jobs j where j.id = r.job_id),
      jsonb_strip_nulls(jsonb_build_object('fit', fit, 'fit_notes', notes, 'blockers', to_jsonb(blockers), 'reach', reach, 'category', category)))
    on conflict (job_id, what) where decided_at is null and job_id is not null
    do update set seen = excluded.seen, data = p.data || excluded.data, revision = p.revision + 1, author = excluded.author, updated_at = now();
end;
$$;

-- As it was, and that a job's drafts are ready to review waits for a yes too.
create or replace function public.claude_finish(request uuid, summary text, outcome text default 'done')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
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
  if j.status = 'new' and claude_finish.outcome in ('done', 'partly') and public.job_is_drafted(j.id) then
    insert into public.job_proposals as p (what, job_id, seen, data, why) values ('status', j.id, j.status, '{"status": "ready"}', 'Its drafts are done.')
      on conflict (job_id, what) where decided_at is null and job_id is not null
      do update set seen = excluded.seen, data = excluded.data, why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  end if;
  return jsonb_build_object('done', public.claude_done(r.id), 'proposed', public.claude_proposed(r.id));
end;
$$;

-- As it was, and Claude reads the fit it proposed, so it doesn't start over.
alter function public.claude_job(uuid) rename to claude_job_saved;
create function public.claude_job(job uuid)
returns jsonb
language sql
set search_path = ''
as $$
  select s.saved || jsonb_build_object('job', s.saved -> 'job' || coalesce((select p.data from public.job_proposals p where p.job_id = job and p.what = 'fit' and p.decided_at is null), '{}'))
  from (select public.claude_job_saved(job) as saved) s;
$$;

-- As it was, without the ones that Claude already found can't be done, or that someone gave up on, while that waits.
alter function public.claude_jobs() rename to claude_jobs_saved;
create function public.claude_jobs()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(j.job order by j.place), '[]')
  from jsonb_array_elements(public.claude_jobs_saved()) with ordinality as j (job, place)
  where (j.job ->> 'is_asked')::boolean or not exists (
    select 1 from public.job_proposals p where p.job_id = (j.job ->> 'id')::uuid and p.decided_at is null
      and ((p.what = 'status' and p.data ->> 'status' <> 'new') or p.data ->> 'reach' = 'closed'));
$$;

-- What people decide --------------------------------------------------------------------------------------

create function public.job_proposal(proposal uuid, expected int)
returns public.job_proposals
language plpgsql
set search_path = ''
as $$
declare
  p public.job_proposals;
begin
  if public.is_connected_app() or not public.cv_can_use() then
    raise exception 'Only the Owner and Admins decide about this, in the panel' using errcode = '42501';
  end if;
  select * into p from public.job_proposals x where x.id = proposal and x.decided_at is null for update;
  if not found then
    raise exception 'Someone decided about this already' using errcode = 'P0002';
  elsif p.revision <> expected then
    raise exception 'Claude changed this meanwhile. Look at it again first.' using errcode = '55000';
  end if;
  return p;
end;
$$;

-- Makes it so. A status is refused when the job moved since, like when a person moves it.
create function public.job_approve(proposal uuid, expected int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.job_proposals := public.job_proposal(proposal, expected);
  j public.jobs;
  kind jsonb;
begin
  if p.what = 'add' then
    if exists (select 1 from public.jobs x where x.url = p.data ->> 'url') then
      raise exception 'This job is in the panel already, so there''s nothing to add. Discard this one.' using errcode = '23505';
    end if;
    p.job_id := public.job_insert(p.data);
  else
    j := public.job_lock(p.job_id);
    if p.what = 'fit' then
      kind := public.claude_details(case when p.data ->> 'category' is null then '{}' else jsonb_build_object('category', p.data ->> 'category') end);
      update public.jobs x set fit = (p.data ->> 'fit')::int, fit_notes = p.data ->> 'fit_notes', reach = coalesce(p.data ->> 'reach', x.reach), category_id = coalesce((kind ->> 'category')::uuid, x.category_id),
        blockers = case when p.data ? 'blockers' then array(select jsonb_array_elements_text(p.data -> 'blockers')) else x.blockers end
        where x.id = j.id;
      perform public.job_log(j.id, 'fit', jsonb_strip_nulls(jsonb_build_object('fit', p.data -> 'fit', 'reach', p.data -> 'reach')));
    elsif j.status <> p.seen then
      raise exception 'Someone moved this job since Claude proposed this. Discard it, or move the job by hand.' using errcode = '55000';
    elsif p.data ->> 'status' = 'applied' then
      perform public.job_send(j.id, sent_at => coalesce(least((p.data ->> 'sent_on')::date + interval '12 hours', now()), now()));
    else
      perform public.job_set_status(j.id, p.data ->> 'status', p.seen, coalesce(p.data ->> 'note', ''));
    end if;
  end if;
  update public.job_proposals x set decided_at = now(), decided_by = (select auth.uid()), is_approved = true, job_id = p.job_id where x.id = p.id;
end;
$$;

create function public.job_decline(proposal uuid, expected int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.job_proposals := public.job_proposal(proposal, expected);
begin
  update public.job_proposals x set decided_at = now(), decided_by = (select auth.uid()), is_approved = false where x.id = p.id;
end;
$$;

revoke execute on function
  public.job_insert(jsonb), public.job_name(uuid), public.claude_job_find(text, int), public.claude_job_add(jsonb, text), public.claude_job_status(uuid, text, text, date, text),
  public.claude_job(uuid), public.claude_jobs(), public.claude_job_saved(uuid), public.claude_jobs_saved(), public.job_proposal(uuid, int), public.job_approve(uuid, int), public.job_decline(uuid, int)
  from public, anon, authenticated;
grant execute on function
  public.claude_job_find(text, int), public.claude_job_add(jsonb, text), public.claude_job_status(uuid, text, text, date, text), public.claude_jobs(), public.job_approve(uuid, int), public.job_decline(uuid, int)
  to authenticated;
