-- Emails about the new jobs. The matches that `discover_save` queued (jobs.alert_at) go out together at
-- the end of each run, through a script in a Google account of ours (alert-mail/Code.js). Only the
-- Owner sees or changes who gets them and how, because it has people's email addresses.

create function public.job_emails_ok(emails text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select cardinality(emails) <= 10 and not exists (select 1 from unnest(emails) e where e is null or char_length(e) > 254 or e !~ '^[^[:space:]@,;<>"]+@[^[:space:]@,;<>"]+\.[^[:space:]@,;<>"]+$');
$$;

-- Where they go and how the last one went. One row.
create table public.job_alerts (
  id boolean primary key default true check (id),
  -- Only a Google script's address, because its key is sent there.
  script_url text check (script_url ~ '^https://script\.google\.com/macros/s/[A-Za-z0-9_-]+/exec$'),
  send_to text[] not null default '{}' check (public.job_emails_ok(send_to)),
  -- Someone asked for a test that hasn't gone out yet.
  test_asked_at timestamptz,
  -- Nothing is sent before this: another run is sending, or the last try failed.
  wait_until timestamptz not null default '-infinity',
  sent_at timestamptz,
  error text
);
insert into public.job_alerts default values;

create function public.job_alerts_waiting()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.job_alerts a, public.job_search s
    where a.script_url is not null and a.send_to <> '{}' and a.wait_until <= now()
      and (a.test_asked_at is not null or (s.is_on and exists (select 1 from public.jobs j where j.alert_at is not null and j.alerted_at is null and j.status = 'new'))));
$$;

create function public.discover_call()
returns void
language sql
set search_path = ''
as $$
  select net.http_post(url := s.function_url, timeout_milliseconds := 10000,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-discover-key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'discover_key')))
  from public.job_search s where s.function_url is not null;
$$;

-- What the schedule runs. With nothing to read or send, nothing is called.
create or replace function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.job_alerts_waiting() or exists (select 1 from public.job_search s, public.job_boards b where s.is_on and s.rules <> '{}' and b.is_on and b.next_at <= now()) then
    perform public.discover_call();
  end if;
end;
$$;

-- Hands out the next email, or null with none to send. A job that someone already moved on from isn't news.
create function public.discover_alert(key text)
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
      select jsonb_agg(jsonb_build_object('id', j.id, 'url', j.url, 'title', j.title, 'company', j.company, 'place', j.location, 'pay', j.pay, 'reach', j.reach, 'why', j.reach_why, 'warnings', j.blockers) order by j.alert_at, j.company, j.title)
      from (select * from public.jobs x where x.alert_at is not null and x.alerted_at is null and x.status = 'new' order by x.alert_at, x.company, x.title limit 40) j) end);
end;
$$;

-- Says how it went: the jobs that were in it, or what went wrong. After a problem, the next try is in 10 minutes.
create function public.discover_alerted(key text, sent uuid[], problem text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.discover_check(key);
  if problem is null then
    update public.jobs j set alerted_at = now() where j.id = any (sent);
    update public.job_alerts set sent_at = now(), error = null, test_asked_at = null, wait_until = '-infinity';
  else
    update public.job_alerts set error = left(problem, 500), test_asked_at = null, wait_until = now() + interval '10 minutes';
  end if;
end;
$$;

-- The script's address and its key, always together, so the key is never sent to an address it isn't
-- from. The key goes to Vault, and nobody can read it back.
create function public.job_alerts_connect(address text, key text)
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
  update public.job_alerts set script_url = address, error = null, wait_until = '-infinity';
  select d.id into saved from vault.decrypted_secrets d where d.name = 'job_alerts_key';
  if saved is null then
    perform vault.create_secret(key, 'job_alerts_key', 'Lets the discover function send email through the alert script');
  else
    perform vault.update_secret(saved, key);
  end if;
end;
$$;

-- Sends a test right away.
create function public.job_alerts_test()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_check_owner();
  if not exists (select 1 from public.job_search s where s.function_url is not null) then
    raise exception 'The first list isn''t loaded yet' using errcode = '55000';
  end if;
  update public.job_alerts set test_asked_at = now(), error = null, wait_until = '-infinity' where script_url is not null and send_to <> '{}';
  if not found then
    raise exception 'It needs the script and an address first' using errcode = '55000';
  end if;
  perform public.discover_call();
end;
$$;

alter table public.job_alerts enable row level security;
revoke all on public.job_alerts from anon, authenticated;
grant select, update (send_to) on public.job_alerts to authenticated;
create policy "the owner reads the alerts" on public.job_alerts for select to authenticated using ((select public.portfolio_my_role()) = 'owner');
create policy "the owner changes the alerts" on public.job_alerts for update to authenticated using ((select public.portfolio_my_role()) = 'owner') with check ((select public.portfolio_my_role()) = 'owner');
create trigger job_alerts_announce after update of script_url, send_to, sent_at, error, test_asked_at on public.job_alerts for each statement execute function public.portfolio_announce('search');

revoke execute on function
  public.job_alerts_waiting(), public.discover_call(), public.discover_alert(text), public.discover_alerted(text, uuid[], text), public.job_alerts_connect(text, text), public.job_alerts_test()
  from public, anon, authenticated;
grant execute on function public.discover_alert(text), public.discover_alerted(text, uuid[], text) to service_role;
grant execute on function public.job_alerts_connect(text, text), public.job_alerts_test() to authenticated;
