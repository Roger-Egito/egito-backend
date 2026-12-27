-- Three job sites with a public feed, and the subreddits where people hire. They go through the same
-- schedule, filter and record of sources as the services.

alter table public.job_services
  -- A site has no key and no limit, since its feed is free and open.
  alter column key_of drop not null,
  alter column monthly_limit drop not null,
  -- What a site's feed had last time, to only look at what's new.
  add column seen text[] not null default '{}',
  add constraint job_services_free check ((key_of is null) = (monthly_limit is null));

-- Off until someone turns them on, so none is read before the function that can is there.
insert into public.job_services (via, has_key, monthly_limit) values ('remotegamejobs', true, null), ('workwithindies', true, null), ('gamejobs', true, null);
insert into public.job_times (via, every_minutes) values ('remotegamejobs', 60), ('workwithindies', 60), ('gamejobs', 60);

-- Reddit is on the same Apify account as Fantastic Jobs, whose 5 dollars a month are for both. At the prices
-- of 2026-12-27, 1000 posts and a run a day are 1.25 dollars, and 600 jobs with two searches a day 3.62.
insert into public.job_services (via, key_of, has_key, monthly_limit)
  select 'reddit', 'fantastic', f.has_key, 1000 from public.job_services f where f.via = 'fantastic';
insert into public.job_times (via, every_minutes, first_run) select 'reddit', 1440, t.first_run from public.job_times t where t.via = 'fantastic';
update public.job_services set monthly_limit = 600 where via = 'fantastic' and monthly_limit > 600;

-- As it was, with what a site's feed had.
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
    'limit', v.monthly_limit, 'usedMonth', v.used_month, 'usedToday', v.used_today, 'today', today, 'searched', v.searched, 'pending', v.pending, 'seen', to_jsonb(v.seen),
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b));
end;
$$;

drop function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text);
-- As it was, with the same. Null leaves it as it is.
create function public.discover_service_read(key text, via text, source text, jobs jsonb, misses jsonb, used int, searched jsonb, problem text, pending jsonb default '[]', note text default null, seen text[] default null)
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
      seen = coalesce(discover_service_read.seen, x.seen), pending = discover_service_read.pending, busy_until = case when discover_service_read.pending <> '[]' then now() + interval '1 minute' end,
      read_at = case when problem is null and discover_service_read.pending = '[]' then now() else x.read_at end, error = left(problem, 500)
    where x.via = discover_service_read.via;
  perform public.discover_ended(via, added, discover_service_read.pending = '[]', coalesce(problem, note));
  return added;
end;
$$;
revoke execute on function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text, text[]) from public, anon, authenticated;
grant execute on function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text, text[]) to service_role;
