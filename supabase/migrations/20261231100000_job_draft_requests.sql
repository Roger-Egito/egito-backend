-- Claude only drafts the jobs that someone asks for. A person picks one or several on the Jobs page, and each
-- gets a request of its own, so one that fails doesn't stop the others and a chat that ends halfway can go on.

create function public.job_ask_drafts(jobs uuid[], instructions text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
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
    update public.claude_requests r set stopped_at = now() where r.job_id = j.id and r.finished_at is null and r.stopped_at is null;
    insert into public.claude_requests (job_id, instructions) values (j.id, btrim(job_ask_drafts.instructions)) returning id into request;
  end loop;
  -- With the ones asked for before, since Claude gets one list.
  return jsonb_build_object('request', request, 'waiting', jsonb_array_length(public.claude_jobs()));
end;
$$;

-- The jobs this person asked for, or answered Claude about, that aren't done. The ones that fit best go first.
create or replace function public.claude_jobs()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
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
        where r.job_id = j.id and r.asked_by = (select auth.uid()) and r.stopped_at is null and r.settled_at is null and (r.finished_at is null or r.replied_at is not null)
        order by r.asked_at desc limit 1) q on true
      where not j.is_applied
      order by coalesce((p.data ->> 'fit')::int, j.fit) desc nulls last, j.posted_at desc nulls last, j.found_at desc limit 30
    ) shown);
end;
$$;
drop function public.claude_jobs_saved();

-- The last request about each job that isn't over, for the list to say which ones wait for Claude and which for a person.
create function public.job_requests()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown)), '[]') from (
    select distinct on (r.job_id) r.job_id, r.id, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.stopped_at, r.replied_at, r.outcome, d.dismissed_at
    from public.claude_requests r
    left join public.claude_dismissed d on d.request_id = r.id and d.user_id = (select auth.uid())
    where r.job_id is not null and r.settled_at is null and r.stopped_at is null
    order by r.job_id, r.asked_at desc, r.id) shown;
$$;

-- As it was, and says whether it was about a job, whose answer shows on the Jobs page.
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
  return jsonb_build_object('done', public.claude_done(r.id), 'proposed', public.claude_proposed(r.id), 'is_for_job', r.job_id is not null);
end;
$$;

revoke execute on function public.job_ask_drafts(uuid[], text), public.job_requests() from public, anon, authenticated;
grant execute on function public.job_ask_drafts(uuid[], text), public.job_requests() to authenticated;
