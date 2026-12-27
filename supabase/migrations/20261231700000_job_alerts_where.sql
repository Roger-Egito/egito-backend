-- Supabase refuses an update without a where when it comes through the Data API, inside a function too, so
-- connecting the account, sending the emails and reading LinkedIn's all failed. The functions are as they
-- were, and now say which rows they change. job_alerts only has one.

create or replace function public.job_alerts_connect(address text, key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  saved uuid;
begin
  perform public.job_check_owner();
  if key is null or key !~ '^[0-9a-f]{64}$' then
    raise exception 'That isn''t a key from the script' using errcode = '22023';
  end if;
  update public.job_alerts set script_url = address, error = null, wait_until = '-infinity' where true;
  select d.id into saved from vault.decrypted_secrets d where d.name = 'job_alerts_key';
  if saved is null then
    perform vault.create_secret(key, 'job_alerts_key', 'Lets the discover function send email through the alert script');
  else
    perform vault.update_secret(saved, key);
  end if;
end;
$$;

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
  update public.job_alerts set wait_until = now() + interval '3 minutes' where true;
  return jsonb_build_object(
    'url', a.script_url, 'key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_alerts_key'), 'to', a.send_to, 'isTest', a.test_asked_at is not null,
    'jobs', case when a.test_asked_at is not null then '[]' else (
      select jsonb_agg(jsonb_build_object('id', j.id, 'url', j.url, 'title', j.title, 'company', j.company, 'place', j.location, 'pay', j.pay, 'fit', n.fit, 'notes', n.notes, 'isWaiting', n.is_waiting,
          'reach', n.reach, 'why', j.reach_why, 'warnings', jsonb_path_query_array(n.blockers, '$[*].text')) order by n.fit desc, n.alert_at, j.company, j.title)
      from (select * from public.job_alerts_next() x order by x.fit desc, x.alert_at, x.id limit 40) n join public.jobs j on j.id = n.id) end);
end;
$$;

create or replace function public.discover_alerted(key text, sent uuid[], problem text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.discover_check(key);
  if problem is null then
    update public.jobs j set alerted_at = now() where j.id = any (sent);
    update public.job_alerts set sent_at = now(), error = null, test_asked_at = null, wait_until = '-infinity' where true;
  else
    update public.job_alerts set error = left(problem, 500), test_asked_at = null, wait_until = now() + interval '10 minutes' where true;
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
  update public.job_alerts set linkedin_next_at = now() + interval '590 seconds' where true;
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
    update public.job_alerts set linkedin_read_at = now() where true;
  end if;
  -- Only when it changed, because open panels hear of every update, even one of no rows.
  if exists (select 1 from public.job_alerts a where a.linkedin_error is distinct from left(problem, 500) or a.linkedin_unread <> unread) then
    update public.job_alerts set linkedin_error = left(problem, 500), linkedin_unread = unread where true;
  end if;
  perform public.discover_ended('linkedin', added, true, problem);
  return added;
end;
$$;
