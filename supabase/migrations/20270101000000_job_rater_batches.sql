-- Claude's rating of the new jobs starts a few minutes after they're found, and at most once every two hours,
-- so more of them share a run and it uses less of the Claude plan. It used to start 10 minutes past the hour,
-- when all the searches were on the full hour.

-- As it was, and only once 4 minutes went by without a new job, since what's read together takes a few.
create or replace function public.job_rater_due()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.job_rater r, public.job_search s, (select count(*) as many, max(j.found_at) as newest from public.job_unrated() j) u
    where r.fire_url is not null and r.wait_until <= now() and s.is_on and not public.job_is_quiet_at(public.job_local(now())::time) and u.many > 0 and u.newest <= now() - interval '4 minutes'
      and (r.started_at is null or u.newest > r.started_at or u.many < r.left_then or r.started_at < now() - interval '1 day'));
$$;
drop function public.job_is_rating_time(timestamptz);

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
  -- A little early, since the schedule isn't exact to the second.
  update public.job_rater set started_at = now(), left_then = (select count(*) from public.job_unrated()), wait_until = now() + interval '119 minutes' where true;
  return jsonb_build_object('url', r.fire_url, 'token', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'job_rater_token'));
end;
$$;

-- Says how the start went. One that failed used nothing, so the next try is in half an hour.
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
    update public.job_rater set error = left(problem, 500), started_at = null, wait_until = now() + interval '30 minutes' where true;
  end if;
end;
$$;
