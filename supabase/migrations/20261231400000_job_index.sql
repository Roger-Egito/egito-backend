-- Games Jobs Index, whose owner agreed to one read a day at a random time. Each day has its own moment in a
-- window of a few hours, and nothing starts a second read: not a search by hand, a change of the times, a
-- run that broke, or turning it off and on.

alter table public.job_times
  -- How long after the first run its moment can be. Null for a source that runs right then.
  add column window_minutes int check (window_minutes between 2 and 720),
  -- What the moments are made from, so a day always has the same one and nobody can guess it.
  add column seed uuid not null default gen_random_uuid(),
  add constraint job_times_window check (window_minutes is null or (every_minutes = 1440 and first_run <= time '24:00' - make_interval(mins => window_minutes)));

-- When it's read on a day, in Brazil's time.
create function public.job_moment(t public.job_times, day date)
returns timestamp
language sql
stable
set search_path = ''
as $$
  select day + t.first_run + make_interval(mins => mod(hashtextextended(t.seed::text || day::text, 0) & 9223372036854775807, t.window_minutes)::int);
$$;

-- Whether any of the window is in the quiet time, which would cut it short.
create function public.job_window_is_quiet(first_run time, window_minutes int)
returns boolean
language sql
stable
set search_path = ''
as $$
  select public.job_is_quiet_at(first_run) or coalesce((select s.quiet_from >= first_run and s.quiet_from - time '00:00' < first_run - time '00:00' + make_interval(mins => window_minutes) from public.job_search s), false);
$$;

-- As it was, for the ones without a window. One with it is only read inside it, and never twice on a day.
create or replace function public.job_is_time(via text, moment timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not public.job_is_quiet_at(public.job_local(moment)::time) and (exists (
    select 1
    from public.job_times t
    cross join generate_series(0, 1) ago
    cross join lateral (select public.job_local(moment)::date - ago as day) d
    cross join lateral generate_series(d.day + coalesce(t.first_run, time '00:00'), d.day + case when t.every_minutes = 1440 then t.first_run else coalesce(t.last_run, time '23:59') end, make_interval(mins => t.every_minutes)) run
    where t.via = job_is_time.via and t.window_minutes is null and run <= public.job_local(moment) and run > public.job_local(t.counted_from) and not public.job_is_quiet_at(run::time))
  or exists (
    select 1
    from public.job_times t
    join public.job_services v on v.via = t.via
    cross join lateral (select public.job_local(moment) as at) l
    where t.via = job_is_time.via and t.window_minutes is not null
      and l.at >= public.job_moment(t, l.at::date) and l.at < l.at::date + t.first_run + make_interval(mins => t.window_minutes)
      and public.job_moment(t, l.at::date) > public.job_local(t.counted_from)
      and coalesce(public.job_local(v.started_at)::date < l.at::date, true)));
$$;

-- As it was, without the ones that have a window.
create or replace function public.job_search_now(via text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_check_source(via);
  if not exists (select 1 from public.job_search s where s.is_on and s.rules <> '{}') then
    raise exception 'The search is paused' using errcode = '55000';
  elsif exists (select 1 from public.job_times t where t.via = job_search_now.via and t.window_minutes is not null) then
    raise exception 'It''s only read once a day, at a random time' using errcode = '55000';
  end if;
  update public.job_times t set asked_at = now(), result = null, result_at = null
    where (job_search_now.via is null or t.via = job_search_now.via) and t.asked_at is null and t.window_minutes is null and (
      (t.via = 'studios' and exists (select 1 from public.job_boards b where b.is_on))
      or (t.via = 'linkedin' and exists (select 1 from public.job_alerts a where a.reads_linkedin and a.script_url is not null))
      or exists (select 1 from public.job_services v where v.via = t.via and v.is_on and v.has_key and v.pending = '[]' and (v.busy_until is null or v.busy_until <= now())));
  if not found then
    raise exception 'It''s off, or already searching' using errcode = '55000';
  end if;
  perform public.discover_call();
end;
$$;

-- As it was, and the whole window has to be in the day and out of the quiet time.
create or replace function public.job_set_times(via text, first_run time, last_run time)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  t public.job_times;
begin
  perform public.job_check_source(via);
  -- One at a time with the quiet time, or each could miss what the other changes.
  perform 1 from public.job_search for update;
  select * into t from public.job_times x where x.via = job_set_times.via for update;
  if not found then
    raise exception 'There''s no such source' using errcode = 'P0002';
  elsif t.every_minutes = 1440 and (first_run is null or last_run is not null) then
    raise exception 'It runs once a day, so it has a first run and no last one' using errcode = '22023';
  elsif t.every_minutes < 1440 and (first_run is null) <> (last_run is null) then
    raise exception 'It needs both a first and a last run' using errcode = '22023';
  elsif last_run <= first_run or mod(extract(epoch from last_run - first_run)::int, t.every_minutes * 60) <> 0 then
    raise exception 'The last run has to be one of the runs after the first' using errcode = '22023';
  elsif first_run > time '24:00' - make_interval(mins => t.window_minutes) then
    raise exception 'The time it can run in has to end on the same day' using errcode = '22023';
  elsif public.job_is_quiet_at(first_run) or public.job_is_quiet_at(last_run) or public.job_window_is_quiet(first_run, t.window_minutes) then
    raise exception 'That''s in the quiet time' using errcode = '22023';
  end if;
  update public.job_times x set first_run = job_set_times.first_run, last_run = job_set_times.last_run, counted_from = now() where x.via = t.via;
end;
$$;

create or replace function public.job_set_quiet(starts time, ends time)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  inside text;
begin
  perform public.job_check_owner();
  update public.job_search set quiet_from = starts, quiet_to = ends where true;
  select string_agg(t.via, ', ' order by t.via) into inside from public.job_times t
    where public.job_is_quiet_at(t.first_run) or public.job_is_quiet_at(t.last_run) or (t.window_minutes is not null and public.job_window_is_quiet(t.first_run, t.window_minutes));
  if inside is not null then
    raise exception 'The first or last run of these is in that time: %', inside using errcode = '22023';
  end if;
  update public.job_times set counted_from = now() where true;
end;
$$;

-- Off until someone turns it on, like the other sites. The Index is rebuilt at 7:00 in the UK, which is 4:00
-- here in its winter and 3:00 in its summer. When that's in the quiet time, it starts as the quiet time ends.
insert into public.job_services (via, has_key, monthly_limit) values ('gamesjobsindex', true, null);
insert into public.job_times (via, every_minutes, window_minutes, first_run)
  select 'gamesjobsindex', 1440, 240, case when public.job_window_is_quiet(time '04:00', 240) then s.quiet_to else time '04:00' end from public.job_search s;

revoke execute on function public.job_moment(public.job_times, date), public.job_window_is_quiet(time, int) from public, anon, authenticated;
