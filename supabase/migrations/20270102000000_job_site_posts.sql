-- Work With Indies agreed to its jobs' pages being read, the ones already in the panel too. Until now only the
-- short text of its feed was. Each of those is opened once, a few in each read of the site. A new job whose page
-- is refused is kept with the short text, and joins them.

-- The addresses of jobs in the panel whose page is still to be read. Ones with a post from elsewhere have it whole.
alter table public.job_services add column again text[] not null default '{}';
update public.job_services s set again = coalesce((
    select array_agg(o.url order by o.is_over, o.found_at desc) from (
      select distinct on (j.id) f.url, j.found_at, j.status in ('hired', 'finished', 'rejected', 'expired', 'skipped') as is_over
      from public.jobs j cross join lateral (select j.url union all select x.url from public.job_finds x where x.job_id = j.id) f
      where f.url ~ '^https://(www\.)?workwithindies\.com/careers/.' and (j.source = 'Work With Indies' or j.lane = 'import' or btrim(j.description) = '')
      order by j.id, f.url <> j.url) o), '{}')
  where s.via = 'workwithindies';

-- Saves posts that were read again. One with no text is gone, and its job stays as it is.
create function public.discover_posts(posts jsonb)
returns void
language plpgsql
set search_path = ''
as $$
declare
  p jsonb;
  j public.jobs;
  is_claudes boolean;
begin
  for p in select x.value from jsonb_array_elements(posts) x where x.value ->> 'text' <> '' loop
    select o.* into j from public.jobs o where o.url = p ->> 'url' or o.id in (select f.job_id from public.job_finds f where f.url = p ->> 'url') order by o.found_at limit 1 for update;
    continue when not found;
    -- What the spreadsheet said about it stays, after the post.
    update public.jobs o set description = left(p ->> 'text' || case when o.lane = 'import' and btrim(o.description) <> '' then E'\n\n' || o.description else '' end, 100000),
        pay = case when o.pay = '' then left(coalesce(p ->> 'pay', ''), 300) else o.pay end, is_remote = coalesce(o.is_remote, (p ->> 'remote')::boolean),
        blockers = jsonb_path_query_array(o.blockers, '$[*] ? (@.text != "Only the short text of the site''s feed was checked, not the post")')
      where o.id = j.id;
    -- Claude's stars were for the short text, so it gives them again. The ones a person gave stay.
    is_claudes := exists (select 1 from public.job_proposals x where x.job_id = j.id and x.what = 'fit' and x.is_approved and (x.data ->> 'fit')::int = j.fit);
    if j.status in ('new', 'ready', 'approved', 'needs') and not j.is_applied and (j.fit is null or is_claudes) then
      delete from public.job_proposals x where x.job_id = j.id and x.what = 'fit';
      update public.jobs o set fit = null, fit_notes = '', blockers = case when is_claudes then '[]' else o.blockers end, alert_at = case when o.alerted_at is not null then o.alert_at end where o.id = j.id;
    end if;
  end loop;
end;
$$;
revoke execute on function public.discover_posts(jsonb) from public, anon, authenticated;

-- As it was, with the pages to read again.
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
    'limit', v.monthly_limit, 'usedMonth', v.used_month, 'usedToday', v.used_today, 'today', today, 'searched', v.searched, 'pending', v.pending, 'seen', to_jsonb(v.seen), 'again', to_jsonb(v.again),
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b));
end;
$$;

drop function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text, text[]);
-- As it was, with the posts that were read again.
create function public.discover_service_read(key text, via text, source text, jobs jsonb, misses jsonb, used int, searched jsonb, problem text, pending jsonb default '[]', note text default null, seen text[] default null, posts jsonb default '[]', unread text[] default '{}')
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
  perform public.discover_posts(posts);
  update public.job_services x set used_month = x.used_month + used, used_today = x.used_today + used, searched = x.searched || discover_service_read.searched,
      seen = coalesce(discover_service_read.seen, x.seen), again = array(select u.url from unnest(x.again) with ordinality u (url, place) where u.url not in (select p ->> 'url' from jsonb_array_elements(posts) p) order by u.place) || unread, pending = discover_service_read.pending, busy_until = case when discover_service_read.pending <> '[]' then now() + interval '1 minute' end,
      read_at = case when problem is null and discover_service_read.pending = '[]' then now() else x.read_at end, error = left(problem, 500)
    where x.via = discover_service_read.via;
  perform public.discover_ended(via, added, discover_service_read.pending = '[]', coalesce(problem, note));
  return added;
end;
$$;
revoke execute on function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text, text[], jsonb, text[]) from public, anon, authenticated;
grant execute on function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text, text[], jsonb, text[]) to service_role;
