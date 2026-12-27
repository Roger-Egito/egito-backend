-- Filling in an application's form by hand: what every form asks for, ready to copy, and which board a job
-- is on, which leads to its form when the studio shows its jobs on its own site.

-- One per line, like "Email: someone@example.com".
alter table public.job_search add column details text not null default '' check (char_length(details) <= 4000);
grant update (details) on public.job_search to authenticated;
create trigger job_search_details_announce after update of details on public.job_search for each statement execute function public.portfolio_announce('jobs');

-- As it was, with the board's name in its system.
create or replace view public.job_facts with (security_invoker = on) as
  select j.id, j.company, j.title, j.url, j.location, j.pay, j.found_at, j.posted_at, j.reach, j.reach_why, j.blockers, j.status, j.status_at, j.status_note, j.is_applied, j.applied_at, j.applied_by,
    c.name as category, b.field,
    coalesce((select jsonb_agg(jsonb_build_object('via', f.via, 'url', f.url, 'at', f.found_at) order by f.found_at, f.via) from public.job_finds f where f.job_id = j.id), '[]') as finds,
    r.made_by as rejected_by,
    coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'role', p.role, 'url', p.url, 'state', p.state, 'state_at', p.state_at, 'note', p.note, 'version', p.version) order by p.name, p.url, p.id)
      from public.job_people p where p.job_id = j.id), '[]') as people,
    j.edited_at, j.fit, j.fit_notes, j.is_favorite, b.system, j.is_remote,
    j.next_step, j.next_on, j.next_at, j.follow_up,
    coalesce((select jsonb_agg(h.user_id order by h.helped_at, h.user_id) from public.job_helpers h where h.job_id = j.id and h.removed_at is null), '[]') as helpers,
    b.slug as board
  from public.jobs j
  left join public.cv_categories c on c.id = j.category_id
  left join public.job_boards b on b.id = j.board_id
  left join lateral (select e.made_by from public.job_events e where j.status = 'skipped' and e.job_id = j.id and e.action = 'moved' and e.details ->> 'to' = 'skipped' order by e.id desc limit 1) r on true;

-- As it was, and Claude gets the board, to read the form's own questions.
create or replace function public.claude_job(job uuid)
returns jsonb
language sql
set search_path = ''
as $$
  select s.saved || jsonb_build_object('job', s.saved -> 'job'
    || jsonb_build_object('board', (select jsonb_build_object('system', b.system, 'slug', b.slug) from public.jobs j join public.job_boards b on b.id = j.board_id where j.id = job))
    || coalesce((select p.data from public.job_proposals p where p.job_id = job and p.what = 'fit' and p.decided_at is null), '{}'))
  from (select public.claude_job_saved(job) as saved) s;
$$;
