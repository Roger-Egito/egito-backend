-- Who posted each job, to write to them, and a second tool on Apify. Both of Apify's take the same key
-- and share the same 5 dollars a month.

create table public.job_people (
  job_id uuid references public.jobs (id) on delete cascade,
  url text check (url ~ '^https://' and char_length(url) <= 500),
  name text not null,
  role text not null default '',
  primary key (job_id, url)
);
alter table public.job_people enable row level security;
revoke all on public.job_people from anon, authenticated;
grant select on public.job_people to authenticated;
create policy "admins read people" on public.job_people for select to authenticated using ((select public.cv_can_use()));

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
    insert into public.jobs (lane, source, board_id, url, company, title, location, description, pay, posted_at, reach, reach_why, blockers, alert_at)
      values (case via when 'studios' then 'board' when 'linkedin' then 'email' else 'site' end, discover_add.source, board, job ->> 'url', left(btrim(discover_add.company), 120), left(btrim(job ->> 'title'), 200), left(coalesce(job ->> 'place', ''), 300), left(coalesce(job ->> 'text', ''), 100000), left(coalesce(job ->> 'pay', ''), 300), (job ->> 'posted')::timestamptz,
        job ->> 'reach', left(coalesce(job ->> 'why', ''), 500), array(select jsonb_array_elements_text(job -> 'warnings')), case when (job ->> 'alert')::boolean then now() end)
      returning id into same;
  end if;
  insert into public.job_finds (job_id, via, url) values (same, discover_add.via, seen_at) on conflict do nothing;
  insert into public.job_people (job_id, url, name, role)
    select same, p ->> 'url', left(btrim(p ->> 'name'), 120), left(coalesce(btrim(p ->> 'role'), ''), 200)
    from jsonb_array_elements(coalesce(job -> 'people', '[]')) p where p ->> 'url' ~ '^https://' and char_length(p ->> 'url') <= 500 and btrim(p ->> 'name') <> ''
    on conflict do nothing;
  return is_new;
end;
$$;

create or replace view public.job_facts with (security_invoker = on) as
  select j.id, j.company, j.title, j.url, j.location, j.pay, j.found_at, j.posted_at, j.reach, j.reach_why, j.blockers, j.status, j.status_at, j.status_note, j.is_applied, j.applied_at, j.applied_by,
    c.name as category, b.field,
    coalesce((select jsonb_agg(jsonb_build_object('via', f.via, 'url', f.url, 'at', f.found_at) order by f.found_at, f.via) from public.job_finds f where f.job_id = j.id), '[]') as finds,
    r.made_by as rejected_by,
    coalesce((select jsonb_agg(jsonb_build_object('name', p.name, 'role', p.role, 'url', p.url) order by p.name, p.url) from public.job_people p where p.job_id = j.id), '[]') as people
  from public.jobs j
  left join public.cv_categories c on c.id = j.category_id
  left join public.job_boards b on b.id = j.board_id
  left join lateral (select e.made_by from public.job_events e where j.status = 'skipped' and e.job_id = j.id and e.action = 'moved' and e.details ->> 'to' = 'skipped' order by e.id desc limit 1) r on true;

-- The services -----------------------------------------------------------------------------------------

alter table public.job_services
  -- The service whose key it uses, which is its own unless they're on the same account.
  add column key_of text references public.job_services (via),
  add column started_at timestamptz,
  -- The searches that were started and not collected yet: the name, the run and when.
  add column pending jsonb not null default '[]';
update public.job_services set key_of = via;
alter table public.job_services alter column key_of set not null;

-- What a job costs on Apify's free plan, read on 2026-12-26: 0.005 for Fantastic Jobs, which looks for
-- titles, and 0.01 for each of its searches. 0.0015 for the LinkedIn Jobs Scraper, which gets every job
-- of games companies. 300 of one, with two searches a day, and 1800 of the other are 4.82 dollars at most.
update public.job_services set monthly_limit = 300 where via = 'fantastic' and monthly_limit = 750;
insert into public.job_services (via, key_of, has_key, monthly_limit, every)
  select 'bebity', 'fantastic', f.has_key, 1800, '1 day' from public.job_services f where f.via = 'fantastic';

create or replace function public.discover_service(key text)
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
  -- One that's only collecting is asked again soon if this run stops halfway.
  update public.job_services x set next_at = case when x.pending = '[]' then now() + x.every - interval '1 minute' else now() + interval '5 minutes' end,
      started_at = case when x.pending = '[]' then now() else x.started_at end, used_on = current_date,
      used_today = case when x.used_on = current_date then x.used_today else 0 end,
      used_month = case when date_trunc('month', x.used_on) = date_trunc('month', current_date) then x.used_month else 0 end
    where x.via = v.via returning * into v;
  return jsonb_build_object(
    'via', v.via, 'key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_service_' || v.key_of),
    'limit', v.monthly_limit, 'usedMonth', v.used_month, 'usedToday', v.used_today, 'searched', v.searched, 'pending', v.pending,
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b));
end;
$$;

drop function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text);
-- `used` is what it gave, which counts even when something went wrong after.
create function public.discover_service_read(key text, via text, source text, jobs jsonb, misses jsonb, used int, searched jsonb, problem text, pending jsonb default '[]')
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
      pending = discover_service_read.pending,
      -- The next search counts from the last one's start, however long it took to collect.
      next_at = case when discover_service_read.pending <> '[]' then now() + interval '1 minute' when x.pending <> '[]' then x.started_at + x.every - interval '1 minute' else x.next_at end,
      read_at = case when problem is null and discover_service_read.pending = '[]' then now() else x.read_at end, error = left(problem, 500)
    where x.via = discover_service_read.via;
  return added;
end;
$$;

create or replace function public.job_service_connect(via text, key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner_of_key text := (select x.key_of from public.job_services x where x.via = job_service_connect.via);
  secret text := 'job_service_' || owner_of_key;
  saved uuid := (select d.id from vault.decrypted_secrets d where d.name = secret);
begin
  perform public.job_check_owner();
  if owner_of_key is null then
    raise exception 'There''s no such service' using errcode = 'P0002';
  elsif btrim(key) !~ '^[A-Za-z0-9._-]{20,}$' or char_length(key) > 2000 then
    raise exception 'That doesn''t look like a key' using errcode = '22023';
  end if;
  if saved is null then
    perform vault.create_secret(btrim(key), secret, 'Reads job posts from a service');
  else
    perform vault.update_secret(saved, btrim(key));
  end if;
  update public.job_services x set has_key = true, error = null where x.key_of = owner_of_key;
  update public.job_services x set is_on = true, next_at = '-infinity' where x.via = job_service_connect.via;
end;
$$;

revoke execute on function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb) from public, anon, authenticated;
grant execute on function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb) to service_role;
