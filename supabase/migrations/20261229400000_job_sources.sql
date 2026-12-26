-- Where each job was found, so the sources can be compared: every one that had it, not only the first,
-- and the jobs that didn't pass the filter. With them come two paid services that sell job posts, which
-- are only used up to what they give for free.

-- Every source that had a job, and the address it had it under. The names are in the panel (jobs/sources.ts).
create table public.job_finds (
  job_id uuid references public.jobs (id) on delete cascade,
  via text not null check (via ~ '^[a-z]{1,20}$'),
  url text check (url ~ '^https?://' and char_length(url) <= 2000),
  found_at timestamptz not null default now(),
  primary key (job_id, via)
);
create index job_finds_url on public.job_finds (url);
insert into public.job_finds (job_id, via, url, found_at)
  select j.id, case j.lane when 'board' then 'studios' when 'email' then 'linkedin' when 'import' then 'import' else 'hand' end, j.url, j.found_at from public.jobs j;

-- The ones a person added. The rest say where they're from themselves (discover_add).
create function public.job_found_by_hand()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.job_finds (job_id, via, url, found_at) values (new.id, new.lane, new.url, new.found_at);
  return null;
end;
$$;
create trigger jobs_found_by_hand after insert on public.jobs for each row when (new.lane in ('hand', 'import')) execute function public.job_found_by_hand();

-- What the filter left out, to see whether it's too strict. Without the post, so a row is small.
create table public.job_misses (
  id bigint generated always as identity primary key,
  via text not null check (via ~ '^[a-z]{1,20}$'),
  url text not null check (url ~ '^https?://' and char_length(url) <= 2000),
  host text generated always as (lower(substring(url from '^https?://([^/?#]+)'))) stored,
  company text not null,
  title text not null,
  location text not null default '',
  -- Its title isn't one I'm looking for, it doesn't say I can take it, or it says I can't.
  reason text not null check (reason in ('title', 'place', 'closed')),
  why text not null default '',
  found_at timestamptz not null default now(),
  -- The job it became, when someone kept it anyway.
  job_id uuid references public.jobs (id) on delete set null,
  unique (via, url)
);
create index job_misses_recent on public.job_misses (found_at desc, id desc);

-- Saving what was read -------------------------------------------------------------------------------

drop function public.discover_save(text, uuid, text, text[], boolean, jsonb);
drop function public.discover_inbox_read(text, jsonb, int, text);
drop function public.discover_add(text, text, uuid, text, jsonb);

-- Saves a job that passed the filter, and says whether it's new. The same one can come in again, by
-- another address, city or source, and stays once, with each source that had it.
create function public.discover_add(via text, source text, board uuid, company text, job jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  seen_at text := coalesce(job ->> 'seenAt', job ->> 'url');
  same uuid;
begin
  -- Two runs can have the same job at the same time.
  perform pg_advisory_xact_lock(hashtext('discover_add'));
  select o.id into same from public.jobs o
    where o.url in (job ->> 'url', seen_at) or o.id in (select f.job_id from public.job_finds f where f.url in (job ->> 'url', seen_at))
      or (lower(btrim(o.company)) = lower(btrim(discover_add.company)) and lower(btrim(o.title)) = lower(btrim(job ->> 'title')) and o.found_at > now() - interval '60 days')
    order by o.found_at limit 1;
  if same is null then
    insert into public.jobs (lane, source, board_id, url, company, title, location, description, pay, posted_at, reach, reach_why, blockers, alert_at)
      values (case via when 'studios' then 'board' when 'linkedin' then 'email' else 'site' end, discover_add.source, board, job ->> 'url', left(btrim(discover_add.company), 120), left(btrim(job ->> 'title'), 200), left(coalesce(job ->> 'place', ''), 300), left(coalesce(job ->> 'text', ''), 100000), left(coalesce(job ->> 'pay', ''), 300), (job ->> 'posted')::timestamptz,
        job ->> 'reach', left(coalesce(job ->> 'why', ''), 500), array(select jsonb_array_elements_text(job -> 'warnings')), case when (job ->> 'alert')::boolean then now() end)
      returning id into same;
    insert into public.job_finds (job_id, via, url) values (same, discover_add.via, seen_at);
    return true;
  end if;
  insert into public.job_finds (job_id, via, url) values (same, discover_add.via, seen_at) on conflict do nothing;
  return false;
end;
$$;

create function public.discover_add_all(via text, source text, board uuid, company text, jobs jsonb, misses jsonb)
returns int
language plpgsql
set search_path = ''
as $$
declare
  j jsonb;
  added int := 0;
begin
  for j in select x.value from jsonb_array_elements(jobs) x loop
    if public.discover_add(via, source, board, coalesce(company, j ->> 'company'), j) then
      added := added + 1;
    end if;
  end loop;
  insert into public.job_misses (via, url, company, title, location, reason, why)
    select discover_add_all.via, m ->> 'url', left(btrim(coalesce(discover_add_all.company, m ->> 'company')), 120), left(btrim(m ->> 'title'), 200), left(coalesce(m ->> 'place', ''), 300), m ->> 'reason', left(coalesce(m ->> 'why', ''), 300)
    from jsonb_array_elements(misses) m where m ->> 'url' ~ '^https?://' and char_length(m ->> 'url') <= 2000
    on conflict do nothing;
  return added;
end;
$$;

-- Saves what a board answered: the jobs it has now, and the new ones. Gives how many were added.
create function public.discover_save(key text, board uuid, etag text, seen text[], is_new boolean, jobs jsonb, misses jsonb)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  b public.job_boards;
begin
  perform public.discover_check(key);
  update public.job_boards x set etag = discover_save.etag, seen = discover_save.seen, is_new = discover_save.is_new, failures = 0, last_error = null
    where x.id = board returning x.* into b;
  if not found then
    return 0;
  end if;
  return public.discover_add_all('studios', b.system, b.id, b.name, jobs, misses);
end;
$$;

create function public.discover_inbox_read(key text, jobs jsonb, misses jsonb, unread int, problem text)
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
  return added;
end;
$$;

-- The services -----------------------------------------------------------------------------------------

create table public.job_services (
  via text primary key,
  -- The name in Vault of its key, which nobody can read back.
  has_key boolean not null default false,
  is_on boolean not null default false,
  -- The jobs it may give each month, inside of what's free. How many it gave this month, and today.
  monthly_limit int not null check (monthly_limit between 0 and 100000),
  used_on date not null default current_date,
  used_month int not null default 0,
  used_today int not null default 0,
  every interval not null,
  -- When each search was last read, to ask only for what came after.
  searched jsonb not null default '{}',
  next_at timestamptz not null default '-infinity',
  read_at timestamptz,
  error text
);
-- TheirStack gives 350 jobs a month. Apify gives 5 dollars: 0.005 for a job of Fantastic Jobs and 0.01
-- for each of 4 searches a day, so 750 jobs (both read on 2026-12-26).
insert into public.job_services (via, monthly_limit, every) values ('theirstack', 350, '3 hours'), ('fantastic', 750, '1 day');

create function public.discover_service_due()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.job_services v, public.job_search s where v.is_on and v.has_key and v.next_at <= now() and s.is_on and s.rules <> '{}');
$$;

create or replace function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.job_alerts_waiting() or public.discover_inbox_due() or public.discover_service_due()
    or exists (select 1 from public.job_search s, public.job_boards b where s.is_on and s.rules <> '{}' and b.is_on and b.next_at <= now()) then
    perform public.discover_call();
  end if;
end;
$$;

-- Hands out a service that's due, or null.
create function public.discover_service(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.job_services;
begin
  perform public.discover_check(key);
  if not public.discover_service_due() then
    return null;
  end if;
  select * into v from public.job_services x where x.is_on and x.has_key and x.next_at <= now() order by x.next_at, x.via limit 1 for update skip locked;
  if not found then
    return null;
  end if;
  update public.job_services x set next_at = now() + x.every - interval '1 minute', used_on = current_date,
      used_today = case when x.used_on = current_date then x.used_today else 0 end,
      used_month = case when date_trunc('month', x.used_on) = date_trunc('month', current_date) then x.used_month else 0 end
    where x.via = v.via returning * into v;
  return jsonb_build_object(
    'via', v.via, 'key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_service_' || v.via),
    'limit', v.monthly_limit, 'usedMonth', v.used_month, 'usedToday', v.used_today, 'searched', v.searched,
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b));
end;
$$;

-- `used` is what it gave, which counts even when something went wrong after.
create function public.discover_service_read(key text, via text, source text, jobs jsonb, misses jsonb, used int, searched jsonb, problem text)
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
      read_at = case when problem is null then now() else x.read_at end, error = left(problem, 500)
    where x.via = discover_service_read.via;
  return added;
end;
$$;

create function public.job_service_connect(via text, key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  secret text := 'job_service_' || via;
  saved uuid := (select d.id from vault.decrypted_secrets d where d.name = secret);
begin
  perform public.job_check_owner();
  if not exists (select 1 from public.job_services x where x.via = job_service_connect.via) then
    raise exception 'There''s no such service' using errcode = 'P0002';
  elsif btrim(key) !~ '^[A-Za-z0-9._-]{20,}$' or char_length(key) > 2000 then
    raise exception 'That doesn''t look like a key' using errcode = '22023';
  end if;
  if saved is null then
    perform vault.create_secret(btrim(key), secret, 'Reads job posts from a service');
  else
    perform vault.update_secret(saved, btrim(key));
  end if;
  update public.job_services x set has_key = true, is_on = true, next_at = '-infinity', error = null where x.via = job_service_connect.via;
end;
$$;

-- For the panel ----------------------------------------------------------------------------------------

-- Keeps a job that the filter left out.
create function public.job_keep_miss(miss bigint)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  m public.job_misses;
  kept uuid;
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the Owner and Admins can keep a job' using errcode = '42501';
  end if;
  select * into m from public.job_misses x where x.id = miss for update;
  if not found then
    raise exception 'This job isn''t there anymore' using errcode = 'P0002';
  end if;
  select j.id into kept from public.jobs j where j.url = m.url or j.id = m.job_id or j.id in (select f.job_id from public.job_finds f where f.url = m.url) limit 1;
  if kept is null then
    insert into public.jobs (lane, source, url, company, title, location, found_at)
      values (case m.via when 'studios' then 'board' when 'linkedin' then 'email' else 'site' end, 'Kept by hand', m.url, m.company, m.title, m.location, m.found_at) returning id into kept;
  end if;
  insert into public.job_finds (job_id, via, url, found_at) values (kept, m.via, m.url, m.found_at) on conflict do nothing;
  update public.job_misses x set job_id = kept where x.id = miss;
  return kept;
end;
$$;

-- One row for each job, with what the lists and the analytics need. Whoever reads them gets what the
-- tables let them see.
create view public.job_facts with (security_invoker = on) as
  select j.id, j.company, j.title, j.url, j.location, j.pay, j.found_at, j.posted_at, j.reach, j.reach_why, j.blockers, j.status, j.status_at, j.status_note, j.is_applied, j.applied_at, j.applied_by,
    c.name as category, b.field,
    coalesce((select jsonb_agg(jsonb_build_object('via', f.via, 'url', f.url, 'at', f.found_at) order by f.found_at, f.via) from public.job_finds f where f.job_id = j.id), '[]') as finds,
    r.made_by as rejected_by
  from public.jobs j
  left join public.cv_categories c on c.id = j.category_id
  left join public.job_boards b on b.id = j.board_id
  left join lateral (select e.made_by from public.job_events e where j.status = 'skipped' and e.job_id = j.id and e.action = 'moved' and e.details ->> 'to' = 'skipped' order by e.id desc limit 1) r on true;

create view public.job_miss_counts with (security_invoker = on) as
  select (m.found_at at time zone 'America/Sao_Paulo')::date as day, m.via, m.host, m.reason, count(*)::int as jobs
  from public.job_misses m where m.job_id is null group by 1, 2, 3, 4;

alter table public.job_finds enable row level security;
alter table public.job_misses enable row level security;
alter table public.job_services enable row level security;
revoke all on public.job_finds, public.job_misses, public.job_services, public.job_facts, public.job_miss_counts from anon, authenticated;
grant select on public.job_finds, public.job_misses, public.job_services, public.job_facts, public.job_miss_counts to authenticated;
grant update (is_on, monthly_limit) on public.job_services to authenticated;
create policy "admins read finds" on public.job_finds for select to authenticated using ((select public.cv_can_use()));
create policy "admins read misses" on public.job_misses for select to authenticated using ((select public.cv_can_use()));
create policy "the owner reads services" on public.job_services for select to authenticated using ((select public.portfolio_my_role()) = 'owner');
create policy "the owner changes services" on public.job_services for update to authenticated using ((select public.portfolio_my_role()) = 'owner') with check ((select public.portfolio_my_role()) = 'owner');
create trigger job_services_announce after update of is_on, monthly_limit, has_key, read_at, error on public.job_services for each statement execute function public.portfolio_announce('search');

revoke execute on function
  public.job_found_by_hand(), public.discover_add(text, text, uuid, text, jsonb), public.discover_add_all(text, text, uuid, text, jsonb, jsonb), public.discover_save(text, uuid, text, text[], boolean, jsonb, jsonb),
  public.discover_inbox_read(text, jsonb, jsonb, int, text), public.discover_service_due(), public.discover_service(text), public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text),
  public.job_service_connect(text, text), public.job_keep_miss(bigint)
  from public, anon, authenticated;
grant execute on function
  public.discover_save(text, uuid, text, text[], boolean, jsonb, jsonb), public.discover_inbox_read(text, jsonb, jsonb, int, text), public.discover_service(text), public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text)
  to service_role;
grant execute on function public.job_service_connect(text, text), public.job_keep_miss(bigint) to authenticated;
