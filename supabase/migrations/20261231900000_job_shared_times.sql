-- Every source is read at times that change, and together: the ones read once a day share one random moment of
-- the day, and the others share a random minute of each hour. Work With Indies goes from every hour to twice a
-- day, the first time with the daily ones. Each day's times are known ahead, so the panel can tell the next.

alter table public.job_search
  -- What the times are made from, so they stay the same all day and nobody can guess them.
  add column seed uuid not null default gen_random_uuid();

alter table public.job_times
  drop constraint job_times_window,
  drop column seed,
  -- Its owner agreed to one read a day, so nothing starts a second one.
  add column is_limited boolean not null default false;
comment on column public.job_times.window_minutes is 'How long after its time a run can be. Null for the ones read every few minutes.';

update public.job_times set is_limited = true where via = 'gamesjobsindex';
update public.job_times set every_minutes = 480 where via = 'workwithindies';
update public.job_times set window_minutes = case when every_minutes in (480, 1440) then 240 else 60 end where every_minutes >= 60;
-- They start on the hour. The daily ones take the time of the Index, which starts right after it's rebuilt, and
-- the ones of every hour take one of theirs. Nothing starts because of this.
update public.job_times t set first_run = f.at, last_run = case when t.every_minutes = 480 then f.at + interval '8 hours' end
  from (select least(date_trunc('hour', x.first_run + interval '59 minutes')::time, time '12:00') as at from public.job_times x where x.via = 'gamesjobsindex') f
  where t.window_minutes = 240;
update public.job_times t set first_run = date_trunc('hour', f.first_run)::time, last_run = date_trunc('hour', f.last_run)::time
  from public.job_times f
  where t.window_minutes = 60 and f.via = case t.every_minutes when 60 then 'remotegamejobs' else t.via end;
update public.job_times set counted_from = now() where true;

alter table public.job_times
  add constraint job_times_window check ((window_minutes is null) = (every_minutes < 60) and coalesce(last_run, first_run) <= time '24:00' - make_interval(mins => window_minutes));

-- When it runs -----------------------------------------------------------------------------------------

-- One of this many, always the same one for a name.
create function public.job_pick(name text, options int)
returns int
language sql
stable
set search_path = ''
as $$
  select mod(hashtextextended(s.seed::text || name, 0) & 9223372036854775807, options)::int from public.job_search s;
$$;

-- An hour of the window and that hour's own minute, so all that's read in an hour is read together. The
-- minutes are even, like the ones the schedule looks at. All of it is in Brazil's time.
drop function public.job_moment(public.job_times, date);
create function public.job_moment(starts timestamp, window_minutes int)
returns timestamp
language sql
stable
set search_path = ''
as $$
  select h.at + make_interval(mins => 2 * public.job_pick('minute ' || h.at, 30))
  from (select starts + make_interval(hours => public.job_pick('hour ' || starts, window_minutes / 60)) as at) h;
$$;

-- The runs of a day, without the ones in the quiet time.
create function public.job_runs(t public.job_times, day date)
returns setof timestamp
language sql
stable
set search_path = ''
as $$
  select r.at
  from generate_series(day + coalesce(t.first_run, time '00:00'), day + case when t.every_minutes = 1440 then t.first_run else coalesce(t.last_run, time '23:59') end, make_interval(mins => t.every_minutes)) starts
  cross join lateral (select public.job_moment(starts, t.window_minutes) as at) r
  where not public.job_is_quiet_at(r.at::time);
$$;

-- Whether a run of the day is due. One that was missed is, until the end of the next day. One that's limited
-- only is for an hour, and never twice on a day.
create or replace function public.job_is_time(via text, moment timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not public.job_is_quiet_at(public.job_local(moment)::time) and exists (
    select 1
    from public.job_times t
    cross join lateral (select public.job_local(moment) as at) l
    cross join generate_series(0, 1) ago
    cross join lateral public.job_runs(t, l.at::date - ago) run
    where t.via = job_is_time.via and t.window_minutes is not null and run <= l.at and run > public.job_local(t.counted_from)
      and (not t.is_limited or (ago = 0 and run > l.at - interval '1 hour'
        and not exists (select 1 from public.job_services v where v.via = t.via and public.job_local(v.started_at)::date = l.at::date))));
$$;

-- For the ones read every 10 minutes, which are read after 8, 10 or 12. A little early, since the schedule
-- isn't exact to the second.
create function public.job_soon()
returns timestamptz
language sql
volatile
set search_path = ''
as $$
  select now() + interval '470 seconds' + floor(random() * 3) * interval '2 minutes';
$$;

create or replace function public.discover_claim(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed uuid[];
  soon timestamptz := public.job_soon();
begin
  perform public.discover_check(key);
  if not exists (select 1 from public.job_search s where s.is_on) then
    return jsonb_build_object('rules', '{}'::jsonb, 'boards', '[]'::jsonb);
  end if;
  -- One at a time, or two runs could take the same boards.
  perform pg_advisory_xact_lock(hashtext('discover_claim'));
  select array_agg(due.id) into claimed from (
    select b.id, b.is_new, row_number() over (partition by b.is_new order by b.next_at) as place from public.discover_boards_due() b) due
  where due.place <= case when due.is_new then 5 else 60 end;
  update public.job_boards b set read_at = now(), next_at = soon where b.id = any (claimed);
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

create or replace function public.discover_inbox(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.job_alerts;
begin
  perform public.discover_check(key);
  select * into a from public.job_alerts for update;
  if not public.discover_inbox_due() then
    return null;
  end if;
  update public.job_alerts set linkedin_next_at = public.job_soon() where true;
  perform public.discover_started('linkedin');
  return jsonb_build_object(
    'url', a.script_url, 'key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_alerts_key'),
    'since', coalesce(a.linkedin_read_at, now()) - interval '1 day',
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b));
end;
$$;

-- For the panel ----------------------------------------------------------------------------------------

-- When each source is next read: the first moment from now on that it's due.
create function public.job_next_reads()
returns table (via text, next_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with days as (select public.job_local(now())::date + n as day from generate_series(0, 2) n)
  select t.via, case when t.window_minutes is null then (
      select c.at from (
        select greatest(now(), f.at) as at
        union all
        select (d.day + starts) at time zone 'America/Sao_Paulo' from days d, public.job_search s, unnest(array[s.quiet_to, t.first_run, time '00:00']) starts where starts is not null
        order by at offset 0) c
      where c.at >= greatest(now(), f.at) and public.job_is_open(t.via, c.at) limit 1)
    else (
      select c.at from (
        select now() as at
        union all
        select (d.day + s.quiet_to) at time zone 'America/Sao_Paulo' from days d, public.job_search s where s.quiet_to is not null
        union all
        select run at time zone 'America/Sao_Paulo' from days d, public.job_runs(t, d.day) run
        order by at offset 0) c
      where c.at >= now() and public.job_is_time(t.via, c.at) limit 1) end
  from public.job_times t
  left join lateral (
    select case t.via when 'studios' then (select min(b.next_at) from public.job_boards b where b.is_on) when 'linkedin' then (select a.linkedin_next_at from public.job_alerts a) end as at) f on true
  where public.portfolio_my_role() = 'owner' or (t.via = 'studios' and public.cv_can_use());
$$;

-- As it was, without the ones that are limited.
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
  elsif exists (select 1 from public.job_times t where t.via = job_search_now.via and t.is_limited) then
    raise exception 'It''s only read once a day, at a random time' using errcode = '55000';
  end if;
  update public.job_times t set asked_at = now(), result = null, result_at = null
    where (job_search_now.via is null or t.via = job_search_now.via) and t.asked_at is null and not t.is_limited and (
      (t.via = 'studios' and exists (select 1 from public.job_boards b where b.is_on))
      or (t.via = 'linkedin' and exists (select 1 from public.job_alerts a where a.reads_linkedin and a.script_url is not null))
      or exists (select 1 from public.job_services v where v.via = t.via and v.is_on and v.has_key and v.pending = '[]' and (v.busy_until is null or v.busy_until <= now())));
  if not found then
    raise exception 'It''s off, or already searching' using errcode = '55000';
  end if;
  perform public.discover_call();
end;
$$;

-- Whether the first or the last run of one is in the quiet time, or any of a window of hours.
create function public.job_is_blocked(t public.job_times)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(case when t.window_minutes > 60 then public.job_window_is_quiet(t.first_run, t.window_minutes) or (t.last_run is not null and public.job_window_is_quiet(t.last_run, t.window_minutes))
    else public.job_is_quiet_at(t.first_run) or public.job_is_quiet_at(t.last_run) end, false);
$$;

-- Null for both is all day. The ones read once or twice a day only have a first run, and it's the same for all of
-- them. The ones read as often as each other have the same times too. A change never starts a run: only the ones
-- after it count.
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
  perform public.job_check_source(via);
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

-- Null for both is no quiet time.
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
  select string_agg(t.via, ', ' order by t.via) into inside from public.job_times t where public.job_is_blocked(t);
  if inside is not null then
    raise exception 'The first or last run of these is in that time: %', inside using errcode = '22023';
  end if;
  update public.job_times set counted_from = now() where true;
end;
$$;

revoke execute on function
  public.job_pick(text, int), public.job_moment(timestamp, int), public.job_runs(public.job_times, date), public.job_soon(), public.job_is_blocked(public.job_times), public.job_next_reads()
  from public, anon, authenticated;
grant execute on function public.job_next_reads() to authenticated;
