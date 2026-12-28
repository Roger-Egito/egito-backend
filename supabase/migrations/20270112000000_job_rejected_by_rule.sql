-- Some new jobs are rejected by themselves, before Claude rates them or an email goes out: an on-site one abroad whose
-- post doesn't mention a visa or a work permit, and any post older than a month. It's only for what the search
-- found and nobody did anything with, and only once, so a job that a person puts back stays.

create function public.job_reject_by_rule()
returns void
language plpgsql
set search_path = ''
as $$
declare
  j public.jobs;
  why text;
begin
  for j in
    select x.* from public.jobs x
    where x.status = 'new' and not x.is_applied and x.added_by is null and not x.is_favorite and x.next_step = '' and not public.job_is_drafted(x.id)
      and not exists (select 1 from public.job_events e where e.job_id = x.id and e.action = 'moved')
      and not exists (select 1 from public.claude_requests r where r.job_id = x.id)
      and not exists (select 1 from public.job_proposals p where p.job_id = x.id and p.what = 'status' and p.decided_at is null)
    for update skip locked
  loop
    why := case
      -- With no place, or only the start of the post, nobody knows what the rest says.
      when j.reach = 'ask' and not j.is_remote and btrim(j.location) <> '' and char_length(btrim(j.description)) > 210
        and not exists (select 1 from jsonb_array_elements(j.blockers) b where public.job_is_short_note(b ->> 'text'))
        and j.description !~* '\m(visas?|work[- ]permits?|work authori[sz]ations?|immigration|relocat\w*)\M'
        -- Claude can have read in it that they help, in a rating that still waits.
        and not exists (select 1 from public.job_proposals p where p.job_id = j.id and p.what = 'fit' and p.decided_at is null and p.data ->> 'reach' <> 'ask') then 'The place or the visa'
      -- One with no date was posted by the day it was found.
      when least(j.posted_at, j.found_at) < now() - interval '1 month' then 'Too old'
    end;
    if why is not null then
      perform public.job_move(j, 'skipped', why);
    end if;
  end loop;
end;
$$;

-- As it was, and it rejects first, so nothing is read, rated or sent for those.
create or replace function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_reject_by_rule();
  if public.job_alerts_waiting() or public.job_rater_due() or public.discover_inbox_due() or public.discover_unread_due() or exists (select 1 from public.discover_leads_next()) or exists (select 1 from public.discover_services_due()) or exists (select 1 from public.discover_boards_due()) then
    perform public.discover_call();
  end if;
end;
$$;

revoke execute on function public.job_reject_by_rule() from public, anon, authenticated;
