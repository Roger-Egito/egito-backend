-- A job's CV, its letter and its answers are part of its application. Discarding that on the Changes page
-- throws all of it away: the documents go to the library's trash, and the answers are deleted. A document the
-- person wants to keep becomes one of the library's own. The job stays, without drafts.

alter table public.job_events drop constraint job_events_action_check;
alter table public.job_events add constraint job_events_action_check
  check (action in ('added', 'asked', 'fit', 'edited', 'attached', 'detached', 'moved', 'sent', 'helper', 'paid', 'discarded'));

create function public.job_discard(j public.jobs, keep uuid[] default '{}')
returns void
language plpgsql
set search_path = ''
as $$
declare
  docs uuid[];
  answers int;
begin
  perform public.job_check_open(j);
  -- A Claude that's still at it would save to what's gone.
  update public.claude_requests r set stopped_at = now() where r.job_id = j.id and r.finished_at is null and r.stopped_at is null;
  perform public.job_settle(j.id);
  delete from public.job_answers a where a.job_id = j.id;
  get diagnostics answers = row_count;
  with gone as (delete from public.job_documents d where d.job_id = j.id returning d.document_id)
    select coalesce(array_agg(g.document_id), '{}') into docs from gone g;
  -- Keeping one is a person's yes to it, so it doesn't come back to the Changes page as something new.
  update public.cv_documents d set for_job = false, approved_version = d.version where d.id = any (docs) and d.id = any (keep);
  update public.cv_documents d set for_job = false, status = 'trashed' where d.id = any (docs) and d.id <> all (keep);
  -- Its folder was made for them. One where someone keeps something else stays.
  delete from public.cv_folders f where f.id = j.folder_id
    and not exists (select 1 from public.cv_documents d where d.folder_id = f.id and (d.id <> all (docs) or d.id = any (keep)))
    and not exists (select 1 from public.cv_folders inside where inside.parent_id = f.id);
  perform public.job_log(j.id, 'discarded', jsonb_build_object('documents', docs, 'kept', (select coalesce(jsonb_agg(x.id), '[]') from unnest(docs) x (id) where x.id = any (keep)), 'answers', answers));
end;
$$;

-- As it was, and discarding "the drafts are ready" discards the drafts. Not once someone moved the job: what's
-- in it is that person's business then.
drop function public.job_decline(uuid, int);
create function public.job_decline(proposal uuid, expected int, keep uuid[] default '{}')
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.job_proposals := public.job_proposal(proposal, expected);
  j public.jobs;
begin
  if p.what = 'status' and p.data ->> 'status' = 'ready' then
    j := public.job_lock(p.job_id);
    if j.status = p.seen then
      perform public.job_discard(j, keep);
    end if;
  end if;
  update public.job_proposals x set decided_at = now(), decided_by = (select auth.uid()), is_approved = false where x.id = p.id;
end;
$$;

-- As it was, and closing a job takes the status that waits for it off the Changes page. When that's the one being
-- approved, job_approve says so right after.
create or replace function public.job_move(j public.jobs, status text, note text default '')
returns void
language plpgsql
set search_path = ''
as $$
declare
  closed constant text[] := '{finished,rejected,expired,skipped}';
begin
  update public.jobs x set status = job_move.status, status_at = now(), status_note = btrim(coalesce(note, '')) where x.id = j.id;
  perform public.job_log(j.id, 'moved', jsonb_strip_nulls(jsonb_build_object('from', j.status, 'to', status, 'note', nullif(btrim(note), ''))));
  update public.cv_documents d set status = case when job_move.status = any (closed) then 'archived' else 'active' end
    where (job_move.status = any (closed)) <> (j.status = any (closed)) and d.id in (select x.document_id from public.job_documents x where x.job_id = j.id);
  if status = any (closed) then
    perform public.job_settle(j.id);
    update public.job_proposals p set decided_at = now(), decided_by = (select auth.uid()), is_approved = false where p.job_id = j.id and p.what = 'status' and p.decided_at is null;
  end if;
end;
$$;

-- As it was, without the ones whose drafts were discarded, unless someone asks for those.
create or replace function public.claude_jobs()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(j.job order by j.place), '[]')
  from jsonb_array_elements(public.claude_jobs_saved()) with ordinality as j (job, place)
  where (j.job ->> 'is_asked')::boolean or not exists (
    select 1 from public.job_proposals p where p.job_id = (j.job ->> 'id')::uuid
      and case when p.decided_at is null then (p.what = 'status' and p.data ->> 'status' <> 'new') or p.data ->> 'reach' = 'closed'
        else p.what = 'status' and p.data ->> 'status' = 'ready' and not p.is_approved end);
$$;

revoke execute on function public.job_discard(public.jobs, uuid[]), public.job_decline(uuid, int, uuid[]) from public, anon, authenticated;
grant execute on function public.job_decline(uuid, int, uuid[]) to authenticated;

-- The drafts that were discarded before this, and nobody went back to.
do $$
declare
  j public.jobs;
begin
  for j in
    select x.* from public.jobs x
      join lateral (select p.is_approved, p.decided_at from public.job_proposals p where p.job_id = x.id and p.what = 'status' and p.data ->> 'status' = 'ready' order by p.updated_at desc limit 1) last on true
      where x.status = 'new' and not x.is_applied and not last.is_approved and public.job_is_drafted(x.id)
        and not exists (select 1 from public.claude_requests r where r.job_id = x.id and coalesce(r.heard_at, r.asked_at) > last.decided_at)
      for update of x
  loop
    perform public.job_discard(j);
  end loop;
end;
$$;
