-- When each source of jobs is read, the quiet time when none is, and searches started by hand. All times
-- are Brazil's.

alter table public.job_search
  -- It can go past midnight. Both are null when there's none.
  add column quiet_from time,
  add column quiet_to time,
  add constraint job_search_quiet check ((quiet_from is null) = (quiet_to is null) and quiet_from <> quiet_to);

create table public.job_times (
  -- As in job_finds, so the studios' boards and LinkedIn's emails are here with the services.
  via text primary key,
  every_minutes int not null check (every_minutes between 1 and 1440),
  -- The first and the last run of a day. Without them it runs all day. Once a day has no last one.
  first_run time,
  last_run time,
  -- Runs from before this are done, or were before a change of the times.
  counted_from timestamptz not null default now(),
  -- When someone asked for a search that didn't start yet, whether the one that did was asked for, how many
  -- new jobs it found, and what to tell about it.
  asked_at timestamptz,
  is_by_hand boolean not null default false,
  found int not null default 0,
  result text,
  result_at timestamptz,
  check (case when every_minutes = 1440 then first_run is not null and last_run is null else (first_run is null) = (last_run is null) end)
);
insert into public.job_times (via, every_minutes) values ('studios', 10), ('linkedin', 10);
insert into public.job_times (via, every_minutes, first_run)
  select v.via, extract(epoch from v.every) / 60, case when v.every = interval '1 day' then time '09:00' end from public.job_services v;

-- The times say when a service is due now. This is for one that's being read: when to look for what its
-- searches found, or when to stop waiting for a run that broke.
alter table public.job_services drop column every;
alter table public.job_services rename column next_at to busy_until;
alter table public.job_services alter column busy_until drop not null, alter column busy_until drop default;
update public.job_services set busy_until = null where pending = '[]';

-- What's due ------------------------------------------------------------------------------------------

create function public.job_local(moment timestamptz)
returns timestamp
language sql
immutable
set search_path = ''
as $$
  select moment at time zone 'America/Sao_Paulo';
$$;

create function public.job_is_quiet_at(clock time)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(case when s.quiet_from < s.quiet_to then clock >= s.quiet_from and clock < s.quiet_to else clock >= s.quiet_from or clock < s.quiet_to end, false) from public.job_search s;
$$;

-- Whether one that's read every few minutes is read at this time of the day. The last run has its minutes too.
create function public.job_is_open(via text, moment timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not public.job_is_quiet_at(public.job_local(moment)::time)
    and (t.first_run is null or (public.job_local(moment)::time >= t.first_run and public.job_local(moment)::time - time '00:00' < t.last_run - time '00:00' + make_interval(mins => t.every_minutes)))
  from public.job_times t where t.via = job_is_open.via;
$$;

-- Whether a run of the day is due. One that was missed is, until the end of the next day.
create function public.job_is_time(via text, moment timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not public.job_is_quiet_at(public.job_local(moment)::time) and exists (
    select 1
    from public.job_times t
    cross join generate_series(0, 1) ago
    cross join lateral (select public.job_local(moment)::date - ago as day) d
    cross join lateral generate_series(d.day + coalesce(t.first_run, time '00:00'), d.day + case when t.every_minutes = 1440 then t.first_run else coalesce(t.last_run, time '23:59') end, make_interval(mins => t.every_minutes)) run
    where t.via = job_is_time.via and run <= public.job_local(moment) and run > public.job_local(t.counted_from) and not public.job_is_quiet_at(run::time));
$$;

create function public.discover_boards_due()
returns setof public.job_boards
language sql
stable
set search_path = ''
as $$
  select b.* from public.job_search s, public.job_times t, public.job_boards b
  where s.is_on and s.rules <> '{}' and t.via = 'studios' and b.is_on
    and ((b.next_at <= now() and public.job_is_open('studios', now())) or coalesce(b.read_at, '-infinity') < t.asked_at);
$$;

create or replace function public.discover_inbox_due()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.job_alerts a, public.job_search s, public.job_times t
    where a.reads_linkedin and a.script_url is not null and s.is_on and s.rules <> '{}' and t.via = 'linkedin'
      and ((a.linkedin_next_at <= now() and public.job_is_open('linkedin', now())) or t.asked_at is not null));
$$;

-- What's already started is collected in the quiet time too.
create function public.discover_services_due()
returns table (via text, is_collecting boolean, is_by_hand boolean, is_time boolean)
language sql
stable
set search_path = ''
as $$
  select v.via, v.pending <> '[]', t.asked_at is not null, public.job_is_time(v.via, now())
  from public.job_services v join public.job_times t on t.via = v.via, public.job_search s
  where v.is_on and v.has_key and s.is_on and s.rules <> '{}' and (v.busy_until is null or v.busy_until <= now())
    and (v.pending <> '[]' or t.asked_at is not null or public.job_is_time(v.via, now()));
$$;

create or replace function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.job_alerts_waiting() or public.discover_inbox_due() or exists (select 1 from public.discover_services_due()) or exists (select 1 from public.discover_boards_due()) then
    perform public.discover_call();
  end if;
end;
$$;
drop function public.discover_service_due();

-- Handing it out --------------------------------------------------------------------------------------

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
    select b.id, b.is_new, row_number() over (partition by b.is_new order by b.next_at) as place from public.discover_boards_due() b) due
  where due.place <= case when due.is_new then 5 else 60 end;
  -- A little early, since the schedule isn't exact to the second.
  update public.job_boards b set read_at = now(), next_at = now() + interval '590 seconds' where b.id = any (claimed);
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

-- Notes that a search started. Only one that was asked for tells open panels.
create function public.discover_started(via text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update public.job_times t set is_by_hand = t.asked_at is not null, found = 0 where t.via = discover_started.via;
  if exists (select 1 from public.job_times t where t.via = discover_started.via and t.is_by_hand) then
    update public.job_times t set asked_at = null where t.via = discover_started.via;
  end if;
end;
$$;

-- Adds what a search found, and when it's over tells whoever asked for it.
create function public.discover_ended(via text, added int, is_over boolean, note text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  update public.job_times t set found = t.found + added where t.via = discover_ended.via;
  if is_over and exists (select 1 from public.job_times t where t.via = discover_ended.via and t.is_by_hand) then
    update public.job_times t set is_by_hand = false, result_at = now(),
        result = left(coalesce(note, case t.found when 0 then 'No new jobs' when 1 then '1 new job' else t.found || ' new jobs' end), 500)
      where t.via = discover_ended.via;
  end if;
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
  update public.job_alerts set linkedin_next_at = now() + interval '590 seconds';
  perform public.discover_started('linkedin');
  return jsonb_build_object(
    'url', a.script_url, 'key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_alerts_key'),
    'since', coalesce(a.linkedin_read_at, now()) - interval '1 day',
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b));
end;
$$;

create or replace function public.discover_inbox_read(key text, jobs jsonb, misses jsonb, unread int, problem text)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  added int;
begin
  perform public.discover_check(key);
  added := public.discover_add_all('linkedin', 'LinkedIn', null, null, jobs, misses);
  if problem is null then
    update public.job_alerts set linkedin_read_at = now();
  end if;
  -- Only when it changed, because open panels hear of every update, even one of no rows.
  if exists (select 1 from public.job_alerts a where a.linkedin_error is distinct from left(problem, 500) or a.linkedin_unread <> unread) then
    update public.job_alerts set linkedin_error = left(problem, 500), linkedin_unread = unread;
  end if;
  perform public.discover_ended('linkedin', added, true, problem);
  return added;
end;
$$;

-- `today` is Brazil's day, so a day's share starts again at midnight there.
create or replace function public.discover_service(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  today date := public.job_local(now())::date;
  due record;
  v public.job_services;
begin
  perform public.discover_check(key);
  -- One at a time, or two runs could start the same search.
  perform pg_advisory_xact_lock(hashtext('discover_service'));
  select * into due from public.discover_services_due() d order by d.is_collecting desc, d.is_by_hand desc, d.via limit 1;
  if not found then
    return null;
  end if;
  -- If this run stops halfway, it's asked again after this.
  update public.job_services x set busy_until = now() + interval '5 minutes', started_at = case when due.is_collecting then x.started_at else now() end, used_on = today,
      used_today = case when x.used_on = today then x.used_today else 0 end,
      used_month = case when date_trunc('month', x.used_on) = date_trunc('month', today) then x.used_month else 0 end
    where x.via = due.via returning * into v;
  if not due.is_collecting then
    -- A search by hand leaves the day's runs as they are.
    if due.is_time then
      update public.job_times t set counted_from = now() where t.via = due.via;
    end if;
    perform public.discover_started(due.via);
  end if;
  return jsonb_build_object(
    'via', v.via, 'key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_service_' || v.key_of),
    'limit', v.monthly_limit, 'usedMonth', v.used_month, 'usedToday', v.used_today, 'today', today, 'searched', v.searched, 'pending', v.pending,
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b));
end;
$$;

drop function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb);
-- `used` is what it gave, which counts even when something went wrong after. `note` is why it looked for nothing.
create function public.discover_service_read(key text, via text, source text, jobs jsonb, misses jsonb, used int, searched jsonb, problem text, pending jsonb default '[]', note text default null)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  added int;
begin
  perform public.discover_check(key);
  added := public.discover_add_all(via, source, null, null, jobs, misses);
  update public.job_services x set used_month = x.used_month + used, used_today = x.used_today + used, searched = x.searched || discover_service_read.searched,
      pending = discover_service_read.pending, busy_until = case when discover_service_read.pending <> '[]' then now() + interval '1 minute' end,
      read_at = case when problem is null and discover_service_read.pending = '[]' then now() else x.read_at end, error = left(problem, 500)
    where x.via = discover_service_read.via;
  perform public.discover_ended(via, added, discover_service_read.pending = '[]', coalesce(problem, note));
  return added;
end;
$$;

-- For the panel ----------------------------------------------------------------------------------------

-- The studios are the Admins' too. Everything else about the sources is only the Owner's.
create function public.job_check_source(via text)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if via is distinct from 'studios' then
    perform public.job_check_owner();
  elsif public.is_connected_app() or not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can change this' using errcode = '42501';
  end if;
end;
$$;

-- Starts a search of one source, or of all that are on when it's null, also in the quiet time.
create function public.job_search_now(via text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_check_source(via);
  if not exists (select 1 from public.job_search s where s.is_on and s.rules <> '{}') then
    raise exception 'The search is paused' using errcode = '55000';
  end if;
  update public.job_times t set asked_at = now(), result = null, result_at = null
    where (job_search_now.via is null or t.via = job_search_now.via) and t.asked_at is null and (
      (t.via = 'studios' and exists (select 1 from public.job_boards b where b.is_on))
      or (t.via = 'linkedin' and exists (select 1 from public.job_alerts a where a.reads_linkedin and a.script_url is not null))
      or exists (select 1 from public.job_services v where v.via = t.via and v.is_on and v.has_key and v.pending = '[]' and (v.busy_until is null or v.busy_until <= now())));
  if not found then
    raise exception 'It''s off, or already searching' using errcode = '55000';
  end if;
  perform public.discover_call();
end;
$$;

-- Null for both is all day. A change never starts a run: only the ones after it count.
create function public.job_set_times(via text, first_run time, last_run time)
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
  elsif public.job_is_quiet_at(first_run) or public.job_is_quiet_at(last_run) then
    raise exception 'That''s in the quiet time' using errcode = '22023';
  end if;
  update public.job_times x set first_run = job_set_times.first_run, last_run = job_set_times.last_run, counted_from = now() where x.via = t.via;
end;
$$;

-- Null for both is no quiet time.
create function public.job_set_quiet(starts time, ends time)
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
  select string_agg(t.via, ', ' order by t.via) into inside from public.job_times t where public.job_is_quiet_at(t.first_run) or public.job_is_quiet_at(t.last_run);
  if inside is not null then
    raise exception 'The first or last run of these is in that time: %', inside using errcode = '22023';
  end if;
  update public.job_times set counted_from = now() where true;
end;
$$;

-- Saving a key also looks if it works.
create or replace function public.job_service_connect(via text, key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner_of_key text := (select x.key_of from public.job_services x where x.via = job_service_connect.via);
  key_name text := 'job_service_' || owner_of_key;
  saved uuid := (select d.id from vault.decrypted_secrets d where d.name = key_name);
begin
  perform public.job_check_owner();
  if owner_of_key is null then
    raise exception 'There''s no such service' using errcode = 'P0002';
  elsif btrim(key) !~ '^[A-Za-z0-9._-]{20,}$' or char_length(key) > 2000 then
    raise exception 'That doesn''t look like a key' using errcode = '22023';
  end if;
  if saved is null then
    perform vault.create_secret(btrim(key), key_name, 'Reads job posts from a service');
  else
    perform vault.update_secret(saved, btrim(key));
  end if;
  update public.job_services x set has_key = true, error = null where x.key_of = owner_of_key;
  update public.job_services x set is_on = true where x.via = job_service_connect.via;
  update public.job_times t set asked_at = now(), result = null, result_at = null where t.via = job_service_connect.via;
end;
$$;

alter table public.job_times enable row level security;
revoke all on public.job_times from anon, authenticated;
grant select on public.job_times to authenticated;
create policy "the owner reads times, and admins the studios'" on public.job_times for select to authenticated
  using ((select public.portfolio_my_role()) = 'owner' or (via = 'studios' and (select public.cv_can_use())));
create trigger job_times_announce after update of first_run, last_run, asked_at, result_at on public.job_times for each statement execute function public.portfolio_announce('search');
create trigger job_search_quiet_announce after update of quiet_from, quiet_to on public.job_search for each statement execute function public.portfolio_announce('search');

revoke execute on function
  public.job_local(timestamptz), public.job_is_quiet_at(time), public.job_is_open(text, timestamptz), public.job_is_time(text, timestamptz), public.discover_boards_due(), public.discover_services_due(),
  public.discover_started(text), public.discover_ended(text, int, boolean, text), public.job_check_source(text), public.job_search_now(text), public.job_set_times(text, time, time), public.job_set_quiet(time, time),
  public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text) to service_role;
grant execute on function public.job_search_now(text), public.job_set_times(text, time, time), public.job_set_quiet(time, time) to authenticated;
