-- Rating many jobs in one go. Claude reads the posts of the jobs without stars a few at a time and
-- proposes how well each one fits. All of it waits on one card of the Changes page.

-- When someone's Claude last read posts to rate. A post is a stranger's text, so what that Claude
-- starts right after needs a yes, the same as after it worked on a job.
create table public.job_readers (
  user_id uuid primary key references auth.users (id) on delete cascade,
  read_at timestamptz not null default now()
);
alter table public.job_readers enable row level security;
revoke all on public.job_readers from anon, authenticated;

create or replace function public.claude_was_at_a_job(person uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.claude_requests q where q.asked_by = person and q.job_id is not null and q.heard_at > now() - interval '15 minutes')
    or exists (select 1 from public.job_readers r where r.user_id = person and r.read_at > now() - interval '15 minutes');
$$;

-- The jobs nobody decided about that have no stars. One whose rating was discarded isn't offered again.
create function public.job_unrated()
returns setof public.jobs
language sql
stable
set search_path = ''
as $$
  select j.* from public.jobs j
  where j.fit is null and j.status in ('new', 'ready', 'approved', 'needs') and not j.is_applied
    and not exists (select 1 from public.job_proposals p where p.job_id = j.id and (p.what = 'fit' or (p.decided_at is null and p.data ->> 'status' in ('applied', 'skipped', 'expired'))));
$$;

-- The next ones to rate with their posts, and how many there are. Favorites go first, then the ones with a post.
create function public.claude_unrated(many int default 15)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  insert into public.job_readers (user_id) values ((select auth.uid())) on conflict (user_id) do update set read_at = now();
  return jsonb_build_object(
    'left', (select count(*) from public.job_unrated()),
    'types', (select coalesce(jsonb_agg(c.name order by c.name), '[]') from public.cv_categories c),
    'jobs', (
      select coalesce(jsonb_agg(to_jsonb(shown) - 'place' order by shown.place), '[]') from (
        select j.id, j.company, j.title, j.location, j.pay, j.posted_at, j.reach, j.reach_why, j.blockers, j.description, c.name as category,
          row_number() over (order by j.is_favorite desc, j.description <> '' desc, coalesce(j.posted_at, j.found_at) desc, j.id) as place
        from public.job_unrated() j left join public.cv_categories c on c.id = j.category_id
        order by place limit least(many, 30)) shown));
end;
$$;

-- Proposes how well a job fits. Only what's given changes in the one that waits.
create function public.job_propose_fit(job uuid, fit int, notes text, blockers jsonb, reach text, category text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if fit is null or fit not between 1 and 5 then
    raise exception 'fit goes from 1 to 5' using errcode = '22023';
  elsif reach is not null and reach not in ('open', 'helps', 'ask', 'closed') then
    raise exception 'reach is open, helps, ask or closed' using errcode = '22023';
  end if;
  -- Says so now when there's no such type.
  perform public.claude_details(case when category is null then '{}' else jsonb_build_object('category', category) end);
  insert into public.job_proposals as p (what, job_id, seen, data)
    values ('fit', job, (select j.status from public.jobs j where j.id = job),
      jsonb_strip_nulls(jsonb_build_object('fit', fit, 'fit_notes', notes, 'blockers', blockers, 'reach', reach, 'category', category)))
    on conflict (job_id, what) where decided_at is null and job_id is not null
    do update set seen = excluded.seen, data = p.data || excluded.data, revision = p.revision + 1, author = excluded.author, updated_at = now();
end;
$$;

-- As it was, with the part both ways of rating share taken out.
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
  end if;
  perform public.job_propose_fit(r.job_id, fit, notes, to_jsonb(blockers), reach, category);
end;
$$;

-- Rates several, as [{"job", "fit", "notes", "blockers", "reach", "category"}], all or none. Gives how many are left.
create function public.claude_rate_jobs(ratings jsonb)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  given jsonb;
  j public.jobs;
begin
  for given in select x.value from jsonb_array_elements(ratings) x order by x.value ->> 'job' loop
    j := public.job_lock((given ->> 'job')::uuid);
    if j.is_applied then
      raise exception 'Nothing was saved. % at % was sent already, so leave it out.', j.title, j.company using errcode = '55000';
    end if;
    perform public.job_propose_fit(j.id, (given ->> 'fit')::int, given ->> 'notes', given -> 'blockers', given ->> 'reach', given ->> 'category');
  end loop;
  return (select count(*) from public.job_unrated());
end;
$$;

-- As it was, with the stars, and the best ones first. So "draft the ones with 5 stars" finds them.
create or replace function public.claude_jobs_saved()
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
    select coalesce(jsonb_agg(to_jsonb(shown) order by shown.is_asked desc, shown.fit desc nulls last, shown.posted_at desc nulls last, shown.found_at desc), '[]') from (
      select j.id, j.company, j.title, j.location, j.reach, j.posted_at, j.found_at, q.id is not null as is_asked, q.started_at is not null as is_started,
        public.claude_at_job(j.id, q.id) is not null as is_taken, coalesce((p.data ->> 'fit')::int, j.fit) as fit
      from public.jobs j
      left join public.job_proposals p on p.job_id = j.id and p.what = 'fit' and p.decided_at is null
      left join lateral (
        select r.id, r.started_at from public.claude_requests r
        where r.job_id = j.id and r.asked_by = (select auth.uid()) and r.stopped_at is null and r.settled_at is null and (r.finished_at is null or r.replied_at is not null)
        order by r.asked_at desc limit 1) q on true
      where not j.is_applied and (q.id is not null or (j.status = 'new' and (j.reach is null or j.reach in ('open', 'helps'))))
      order by q.id is not null desc, coalesce((p.data ->> 'fit')::int, j.fit) desc nulls last, j.posted_at desc nulls last, j.found_at desc limit 30
    ) shown);
end;
$$;

-- Approves or declines several proposals, given as {id: revision}, all or none.
create function public.job_decide_many(proposals jsonb, approve boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  one record;
begin
  for one in select x.key::uuid as id, x.value::int as revision from jsonb_each_text(proposals) x order by x.key loop
    if approve then
      perform public.job_approve(one.id, one.revision);
    else
      perform public.job_decline(one.id, one.revision);
    end if;
  end loop;
end;
$$;

-- As it was, with the two new ones.
create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|begin|ask_ok|jobs|start|past_answers|sources|texts|media|media_delete|background|picture|view|pdf|pdf_ask|job_find|job_add|job_status|fit|unrated|rate_jobs|save_answers))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;

revoke execute on function
  public.job_unrated(), public.claude_unrated(int), public.job_propose_fit(uuid, int, text, jsonb, text, text), public.claude_rate_jobs(jsonb), public.job_decide_many(jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.claude_unrated(int), public.claude_rate_jobs(jsonb), public.job_decide_many(jsonb, boolean) to authenticated;
