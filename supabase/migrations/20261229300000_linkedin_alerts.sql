-- LinkedIn's own job alerts. They arrive in the Google account that sends ours, whose script hands them
-- over every 10 minutes (alert-mail/Code.js). Nothing of ours opens LinkedIn.

alter table public.job_alerts
  add column reads_linkedin boolean not null default false,
  add column linkedin_next_at timestamptz not null default '-infinity',
  -- The last time it worked.
  add column linkedin_read_at timestamptz,
  add column linkedin_error text,
  -- Jobs in the last day's emails that couldn't be read.
  add column linkedin_unread int not null default 0;
grant update (reads_linkedin) on public.job_alerts to authenticated;
create trigger job_alerts_linkedin_announce after update of reads_linkedin, linkedin_error, linkedin_unread on public.job_alerts for each statement execute function public.portfolio_announce('search');

create function public.discover_inbox_due()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.job_alerts a, public.job_search s
    where a.reads_linkedin and a.script_url is not null and a.linkedin_next_at <= now() and s.is_on and s.rules <> '{}');
$$;

create or replace function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.job_alerts_waiting() or public.discover_inbox_due() or exists (select 1 from public.job_search s, public.job_boards b where s.is_on and s.rules <> '{}' and b.is_on and b.next_at <= now()) then
    perform public.discover_call();
  end if;
end;
$$;

-- Hands out the reading of LinkedIn's emails when it's due, or null. It goes back a day from the last
-- time that worked, since an email can arrive late, and a job that's already here isn't saved again.
create function public.discover_inbox(key text)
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
  return jsonb_build_object(
    'url', a.script_url, 'key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_alerts_key'),
    'since', coalesce(a.linkedin_read_at, now()) - interval '1 day',
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b));
end;
$$;

create function public.discover_inbox_read(key text, jobs jsonb, unread int, problem text)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  j jsonb;
  added int := 0;
begin
  perform public.discover_check(key);
  for j in select x.value from jsonb_array_elements(jobs) x loop
    if public.discover_add('email', 'LinkedIn', null, j ->> 'company', j) then
      added := added + 1;
    end if;
  end loop;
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

revoke execute on function public.discover_inbox_due(), public.discover_inbox(text), public.discover_inbox_read(text, jsonb, int, text) from public, anon, authenticated;
grant execute on function public.discover_inbox(text), public.discover_inbox_read(text, jsonb, int, text) to service_role;
