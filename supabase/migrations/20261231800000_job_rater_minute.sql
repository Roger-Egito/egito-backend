-- Claude's rating of the new jobs starts 10 minutes past the hour, like 18:10 and 19:10, and never at another
-- time. The searches start on the full hour, so what they find is rated in the same hour. That goes for the
-- next try after a problem too.

-- From 10 minutes past. The schedule's run at that time first reads what's due, for up to two and a half minutes.
create function public.job_is_rating_time(moment timestamptz)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select extract(minute from moment) >= 10 and extract(minute from moment) < 15;
$$;
revoke execute on function public.job_is_rating_time(timestamptz) from public, anon, authenticated;

-- As it was, and only at that time.
create or replace function public.job_rater_due()
returns boolean
language sql
stable
set search_path = ''
as $$
  select public.job_is_rating_time(now()) and exists (
    select 1 from public.job_rater r, public.job_search s, (select count(*) as many, max(j.found_at) as newest from public.job_unrated() j) u
    where r.fire_url is not null and r.wait_until <= now() and s.is_on and not public.job_is_quiet_at(public.job_local(now())::time) and u.many > 0
      and (r.started_at is null or u.newest > r.started_at or u.many < r.left_then or r.started_at < now() - interval '1 day'));
$$;

create or replace function public.discover_rater(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.job_rater;
begin
  perform public.discover_check(key);
  -- One at a time, or two runs could both start it.
  select * into r from public.job_rater for update;
  if not public.job_rater_due() then
    return null;
  end if;
  -- Past this hour's time, and before the next one's.
  update public.job_rater set started_at = now(), left_then = (select count(*) from public.job_unrated()), wait_until = now() + interval '30 minutes' where true;
  return jsonb_build_object('url', r.fire_url, 'token', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_rater_token'));
end;
$$;

-- Says how the start went. After a problem, the next try is 10 past the next hour.
create or replace function public.discover_rated(key text, problem text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.discover_check(key);
  if problem is null then
    update public.job_rater set error = null where error is not null;
  else
    update public.job_rater set error = left(problem, 500), started_at = null where true;
  end if;
end;
$$;
