-- The studios' boards and every job site are read twice a day at most, together, each time at a random moment.
-- GameJobs.co and Remote Game Jobs were read every hour, and the boards every 10 minutes. What's left as it was:
-- the services with a key, and my own LinkedIn emails.

-- They take the times of Work With Indies. Nothing starts because of this.
update public.job_times t set every_minutes = w.every_minutes, window_minutes = w.window_minutes, first_run = w.first_run, last_run = w.last_run, counted_from = now()
  from public.job_times w where w.via = 'workwithindies' and t.via in ('gamejobs', 'remotegamejobs', 'studios');

alter table public.job_boards
  -- When it's due comes from the shared times, so it has none of its own.
  drop column next_at,
  -- How many runs in a row took it without getting to its end.
  add column tries smallint not null default 0;

-- The last run there was of one, if it's still to be done. The quiet time isn't looked at.
create function public.job_last_run(via text, moment timestamptz)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select max(run) at time zone 'America/Sao_Paulo'
  from public.job_times t
  cross join lateral (select public.job_local(moment) as at) l
  cross join generate_series(0, 1) ago
  cross join lateral public.job_runs(t, l.at::date - ago) run
  where t.via = job_last_run.via and t.window_minutes is not null and run <= l.at and run > public.job_local(t.counted_from);
$$;

-- A new one is read as soon as it can. One that a run didn't get to the end of is taken again after 10 minutes,
-- up to 3 times, or it would wait for half a day.
create or replace function public.discover_boards_due()
returns setof public.job_boards
language sql
stable
set search_path = ''
as $$
  select b.*
  from public.job_search s, public.job_times t, (select public.job_last_run('studios', now()) as at offset 0) run, public.job_boards b
  where s.is_on and s.rules <> '{}' and t.via = 'studios' and b.is_on
    and (coalesce(b.read_at, '-infinity') < t.asked_at
      or (not public.job_is_quiet_at(public.job_local(now())::time) and (b.read_at is null or b.read_at < run.at or (b.tries between 1 and 3 and b.read_at < now() - interval '10 minutes'))));
$$;

create or replace function public.discover_claim(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed uuid[];
begin
  perform public.discover_check(key);
  if not exists (select 1 from public.job_search s where s.is_on) then
    return jsonb_build_object('rules', '{}'::jsonb, 'boards', '[]'::jsonb);
  end if;
  -- One at a time, or two runs could take the same boards.
  perform pg_advisory_xact_lock(hashtext('discover_claim'));
  select array_agg(due.id) into claimed from (
    select b.id, b.is_new, row_number() over (partition by b.is_new order by b.read_at nulls first, b.id) as place from public.discover_boards_due() b) due
  where due.place <= case when due.is_new then 5 else 60 end;
  -- The ones of a new round start from their first try.
  update public.job_boards b set read_at = now(), tries = case when b.tries > 0 and b.read_at >= coalesce(public.job_last_run('studios', now()), '-infinity') then least(b.tries, 3) + 1 else 1 end where b.id = any (claimed);
  -- With no board left, the run is done.
  if not exists (select 1 from public.discover_boards_due()) then
    update public.job_times t set counted_from = now() where t.via = 'studios' and public.job_last_run('studios', now()) is not null and not public.job_is_quiet_at(public.job_local(now())::time);
  end if;
  -- A search by hand takes as many runs as it needs. Open panels hear of the last one.
  if exists (select 1 from public.job_times t where t.via = 'studios' and t.asked_at is not null and not exists (select 1 from public.job_boards b where b.is_on and coalesce(b.read_at, '-infinity') < t.asked_at)) then
    update public.job_times t set asked_at = null where t.via = 'studios';
  end if;
  return jsonb_build_object(
    'rules', (select s.rules from public.job_search s),
    'boards', (select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'system', b.system, 'slug', b.slug, 'region', b.region, 'name', b.name, 'field', b.field, 'isNew', b.is_new, 'etag', b.etag, 'seen', b.seen, 'failures', b.failures, 'datedAt', b.dated_at) order by b.is_new), '[]')
      from public.job_boards b where b.id = any (claimed)));
end;
$$;

-- The boards a run got to the end of.
create function public.discover_done(key text, boards uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.discover_check(key);
  update public.job_boards b set tries = 0 where b.id = any (boards);
end;
$$;

-- One that doesn't answer waits for the next round, like the others.
create or replace function public.discover_fail(key text, board uuid, problem text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.discover_check(key);
  update public.job_boards b set failures = b.failures + 1, last_error = left(problem, 500) where b.id = board;
end;
$$;

-- As it was, without a time of their own for the studios, which have none planned when all are paused.
create or replace function public.job_next_reads()
returns table (via text, next_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with days as (select public.job_local(now())::date + n as day from generate_series(0, 2) n)
  select t.via, case when t.window_minutes is null then (
      select c.at from (
        select greatest(now(), a.linkedin_next_at) as at from public.job_alerts a
        union all
        select (d.day + starts) at time zone 'America/Sao_Paulo' from days d, public.job_search s, unnest(array[s.quiet_to, t.first_run, time '00:00']) starts where starts is not null
        order by at offset 0) c
      where c.at >= greatest(now(), (select a.linkedin_next_at from public.job_alerts a)) and public.job_is_open(t.via, c.at) limit 1)
    when t.via <> 'studios' or exists (select 1 from public.job_boards b where b.is_on) then (
      select c.at from (
        select now() as at
        union all
        select (d.day + s.quiet_to) at time zone 'America/Sao_Paulo' from days d, public.job_search s where s.quiet_to is not null
        union all
        select run at time zone 'America/Sao_Paulo' from days d, public.job_runs(t, d.day) run
        order by at offset 0) c
      where c.at >= now() and public.job_is_time(t.via, c.at) limit 1) end
  from public.job_times t
  where public.portfolio_my_role() = 'owner' or (t.via = 'studios' and public.cv_can_use());
$$;

-- As it was, but only the Owner's, since the studios' times are now the ones of the Owner's sources too.
create or replace function public.job_set_times(via text, first_run time, last_run time)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  t public.job_times;
  is_daily boolean;
begin
  perform public.job_check_owner();
  -- One at a time with the quiet time, or each could miss what the other changes.
  perform 1 from public.job_search for update;
  select * into t from public.job_times x where x.via = job_set_times.via;
  if not found then
    raise exception 'There''s no such source' using errcode = 'P0002';
  end if;
  is_daily := coalesce(t.window_minutes > 60, false);
  if is_daily and (first_run is null or last_run is not null) then
    raise exception 'It''s read once or twice a day, so it has a first run and no last one' using errcode = '22023';
  elsif not is_daily and (first_run is null) <> (last_run is null) then
    raise exception 'It needs both a first and a last run' using errcode = '22023';
  elsif t.window_minutes is not null and first_run <> date_trunc('hour', first_run)::time then
    raise exception 'It has to start on the hour' using errcode = '22023';
  elsif last_run <= first_run or mod(extract(epoch from last_run - first_run)::int, t.every_minutes * 60) <> 0 then
    raise exception 'The last run has to be one of the runs after the first' using errcode = '22023';
  elsif is_daily and first_run > time '12:00' then
    raise exception 'It has to start by 12:00, so the second read of the day fits' using errcode = '22023';
  end if;
  update public.job_times x set first_run = job_set_times.first_run, last_run = case when x.every_minutes = 480 then job_set_times.first_run + interval '8 hours' else job_set_times.last_run end, counted_from = now()
    where x.via = t.via or (t.window_minutes is not null and (x.every_minutes = t.every_minutes or (is_daily and x.window_minutes > 60)));
  if exists (select 1 from public.job_times x where public.job_is_blocked(x) and (x.via = t.via or (is_daily and x.window_minutes > 60))) then
    raise exception 'That''s in the quiet time' using errcode = '22023';
  end if;
end;
$$;

revoke execute on function public.job_last_run(text, timestamptz), public.discover_done(text, uuid[]) from public, anon, authenticated;
grant execute on function public.discover_done(text, uuid[]) to service_role;
