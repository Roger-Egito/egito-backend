-- Claude rates the new jobs by itself, and only the ones it gives 4 or 5 stars go out by email. The database
-- starts a cloud task of the Owner's Claude account when there's something new to rate, at most once an hour
-- and never in the quiet time. The stars still wait for a person's yes on the Changes page.

-- The task it starts. One row.
create table public.job_rater (
  id boolean primary key default true check (id),
  -- Only a Claude task's address, because its token is sent there.
  fire_url text check (fire_url ~ '^https://api\.anthropic\.com/v1/claude_code/routines/trig_[A-Za-z0-9]{1,100}/fire$'),
  -- The last start that worked, and how many jobs had no stars then.
  started_at timestamptz,
  left_then int not null default 0,
  -- Nothing is started before this.
  wait_until timestamptz not null default '-infinity',
  error text
);
insert into public.job_rater default values;

-- A run that couldn't rate some jobs isn't repeated every hour for them. They wait for the next new job, for
-- another run that got through some, or for a day.
create function public.job_rater_due()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.job_rater r, public.job_search s, (select count(*) as many, max(j.found_at) as newest from public.job_unrated() j) u
    where r.fire_url is not null and r.wait_until <= now() and s.is_on and not public.job_is_quiet_at(public.job_local(now())::time) and u.many > 0
      and (r.started_at is null or u.newest > r.started_at or u.many < r.left_then or r.started_at < now() - interval '1 day'));
$$;

-- Hands out the task to start, or null with nothing to rate.
create function public.discover_rater(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.job_rater;
begin
  perform public.discover_check(key);
  -- One at a time, or two runs could both start it.
  select * into r from public.job_rater for update;
  if not public.job_rater_due() then
    return null;
  end if;
  -- A little early, since the schedule isn't exact to the second.
  update public.job_rater set started_at = now(), left_then = (select count(*) from public.job_unrated()), wait_until = now() + interval '59 minutes' where true;
  return jsonb_build_object('url', r.fire_url, 'token', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_rater_token'));
end;
$$;

-- Says how the start went. After a problem, the next try is in 10 minutes.
create function public.discover_rated(key text, problem text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.discover_check(key);
  if problem is null then
    update public.job_rater set error = null where error is not null;
  else
    update public.job_rater set error = left(problem, 500), started_at = null, wait_until = now() + interval '10 minutes' where true;
  end if;
end;
$$;

-- The task's address and its token, always together. The token goes to Vault, and nobody can read it back.
create function public.job_rater_connect(address text, token text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  saved uuid;
begin
  perform public.job_check_owner();
  if token is null or token !~ '^sk-ant-oat01-[A-Za-z0-9_-]{20,}$' then
    raise exception 'That isn''t the token of a task' using errcode = '22023';
  end if;
  update public.job_rater set fire_url = address, started_at = null, wait_until = '-infinity', error = null where true;
  select d.id into saved from vault.decrypted_secrets d where d.name = 'job_rater_token';
  if saved is null then
    perform vault.create_secret(token, 'job_rater_token', 'Starts the Claude task that rates new jobs');
  else
    perform vault.update_secret(saved, token);
  end if;
end;
$$;

-- As it was, and it also runs to start the ratings.
create or replace function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.job_alerts_waiting() or public.job_rater_due() or public.discover_inbox_due() or exists (select 1 from public.discover_services_due()) or exists (select 1 from public.discover_boards_due()) then
    perform public.discover_call();
  end if;
end;
$$;

-- The emails --------------------------------------------------------------------------------------------

-- The filter queued these before anyone had rated them.
update public.jobs set alert_at = null where alert_at is not null and alerted_at is null;

-- As it was, and 4 or 5 stars queue a job for the email. Rated lower before it went out, it's off again.
create or replace function public.claude_rate_jobs(ratings jsonb)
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
    update public.jobs x set alert_at = case when (given ->> 'fit')::int >= 4 then now() end
      where x.id = j.id and x.alerted_at is null and (x.alert_at is not null) <> ((given ->> 'fit')::int >= 4);
  end loop;
  return (select count(*) from public.job_unrated());
end;
$$;

-- The jobs for the next email, with the stars that wait for a yes or the ones that got it. A job that someone
-- already moved on from isn't news, and neither is one whose stars were discarded.
create function public.job_alerts_next()
returns table (id uuid, alert_at timestamptz, fit int, notes text, reach text, blockers jsonb, is_waiting boolean)
language sql
stable
set search_path = ''
as $$
  select j.id, j.alert_at, coalesce((p.data ->> 'fit')::int, j.fit), coalesce(p.data ->> 'fit_notes', j.fit_notes, ''), coalesce(p.data ->> 'reach', j.reach), coalesce(p.data -> 'blockers', j.blockers), p.id is not null
  from public.jobs j left join public.job_proposals p on p.job_id = j.id and p.what = 'fit' and p.decided_at is null
  where j.alert_at is not null and j.alerted_at is null and j.status = 'new' and coalesce((p.data ->> 'fit')::int, j.fit) >= 4;
$$;

-- As it was, with those. Claude rates in batches, so the email waits until 10 minutes went by without a new one.
create or replace function public.job_alerts_waiting()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.job_alerts a, public.job_search s
    where a.script_url is not null and a.send_to <> '{}' and a.wait_until <= now()
      and (a.test_asked_at is not null or (s.is_on and (select max(n.alert_at) from public.job_alerts_next() n) <= now() - interval '10 minutes')));
$$;

-- As it was, with the stars and why, the best first.
create or replace function public.discover_alert(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.job_alerts;
begin
  perform public.discover_check(key);
  -- One at a time, or two runs could send the same jobs.
  select * into a from public.job_alerts for update;
  if not public.job_alerts_waiting() then
    return null;
  end if;
  update public.job_alerts set wait_until = now() + interval '3 minutes';
  return jsonb_build_object(
    'url', a.script_url, 'key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_alerts_key'), 'to', a.send_to, 'isTest', a.test_asked_at is not null,
    'jobs', case when a.test_asked_at is not null then '[]' else (
      select jsonb_agg(jsonb_build_object('id', j.id, 'url', j.url, 'title', j.title, 'company', j.company, 'place', j.location, 'pay', j.pay, 'fit', n.fit, 'notes', n.notes, 'isWaiting', n.is_waiting,
          'reach', n.reach, 'why', j.reach_why, 'warnings', jsonb_path_query_array(n.blockers, '$[*].text')) order by n.fit desc, n.alert_at, j.company, j.title)
      from (select * from public.job_alerts_next() x order by x.fit desc, x.alert_at, x.id limit 40) n join public.jobs j on j.id = n.id) end);
end;
$$;

-- As it was, without queueing an email. Only the stars do that.
create or replace function public.discover_add(via text, source text, board uuid, company text, job jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  seen_at text := coalesce(job ->> 'seenAt', job ->> 'url');
  same uuid;
  is_new boolean;
begin
  -- Two runs can have the same job at the same time.
  perform pg_advisory_xact_lock(hashtext('discover_add'));
  select o.id into same from public.jobs o
    where o.url in (job ->> 'url', seen_at) or o.id in (select f.job_id from public.job_finds f where f.url in (job ->> 'url', seen_at))
      or (lower(btrim(o.company)) = lower(btrim(discover_add.company)) and lower(btrim(o.title)) = lower(btrim(job ->> 'title')) and o.found_at > now() - interval '60 days')
    order by o.found_at limit 1;
  is_new := same is null;
  if is_new then
    insert into public.jobs (lane, source, board_id, url, company, title, location, description, pay, posted_at, edited_at, reach, reach_why, blockers, is_remote)
      values (case via when 'studios' then 'board' when 'linkedin' then 'email' else 'site' end, discover_add.source, board, job ->> 'url', left(btrim(discover_add.company), 120), left(btrim(job ->> 'title'), 200), left(coalesce(job ->> 'place', ''), 300), left(coalesce(job ->> 'text', ''), 100000), left(coalesce(job ->> 'pay', ''), 300), (job ->> 'posted')::timestamptz, (job ->> 'edited')::timestamptz,
        job ->> 'reach', left(coalesce(job ->> 'why', ''), 500), public.job_obstacles(coalesce(job -> 'warnings', '[]')), (job ->> 'isRemote')::boolean)
      returning id into same;
  else
    -- One source can say it's remote where another says nothing.
    update public.jobs o set is_remote = coalesce(o.is_remote, false) or (job ->> 'isRemote')::boolean where o.id = same and job ->> 'isRemote' is not null;
    perform public.discover_job_dates(jsonb_build_array(jsonb_build_object('id', same, 'posted', job -> 'posted', 'edited', job -> 'edited')));
  end if;
  insert into public.job_finds (job_id, via, url) values (same, discover_add.via, seen_at) on conflict do nothing;
  insert into public.job_people (job_id, url, name, role)
    select same, p ->> 'url', left(btrim(p ->> 'name'), 120), left(coalesce(btrim(p ->> 'role'), ''), 200)
    from jsonb_array_elements(coalesce(job -> 'people', '[]')) p where p ->> 'url' ~ '^https://' and char_length(p ->> 'url') <= 500 and btrim(p ->> 'name') <> ''
    on conflict do nothing;
  return is_new;
end;
$$;

alter table public.job_rater enable row level security;
revoke all on public.job_rater from anon, authenticated;
grant select on public.job_rater to authenticated;
create policy "the owner reads the rater" on public.job_rater for select to authenticated using ((select public.portfolio_my_role()) = 'owner');
create trigger job_rater_announce after update of fire_url, started_at, error on public.job_rater for each statement execute function public.portfolio_announce('search');

revoke execute on function
  public.job_rater_due(), public.discover_rater(text), public.discover_rated(text, text), public.job_rater_connect(text, text), public.job_alerts_next()
  from public, anon, authenticated;
grant execute on function public.discover_rater(text), public.discover_rated(text, text) to service_role;
grant execute on function public.job_rater_connect(text, text) to authenticated;
