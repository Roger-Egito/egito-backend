-- Favorite jobs, which have a pile of their own in the panel. Everyone who works on the jobs shares
-- them. The view also says how well each job fits, and which system its studio posts on, since that
-- tells where its form is.
alter table public.jobs add column is_favorite boolean not null default false;
grant update (is_favorite) on public.jobs to authenticated;

create or replace view public.job_facts with (security_invoker = on) as
  select j.id, j.company, j.title, j.url, j.location, j.pay, j.found_at, j.posted_at, j.reach, j.reach_why, j.blockers, j.status, j.status_at, j.status_note, j.is_applied, j.applied_at, j.applied_by,
    c.name as category, b.field,
    coalesce((select jsonb_agg(jsonb_build_object('via', f.via, 'url', f.url, 'at', f.found_at) order by f.found_at, f.via) from public.job_finds f where f.job_id = j.id), '[]') as finds,
    r.made_by as rejected_by,
    coalesce((select jsonb_agg(jsonb_build_object('name', p.name, 'role', p.role, 'url', p.url) order by p.name, p.url) from public.job_people p where p.job_id = j.id), '[]') as people,
    j.edited_at, j.fit, j.fit_notes, j.is_favorite, b.system
  from public.jobs j
  left join public.cv_categories c on c.id = j.category_id
  left join public.job_boards b on b.id = j.board_id
  left join lateral (select e.made_by from public.job_events e where j.status = 'skipped' and e.job_id = j.id and e.action = 'moved' and e.details ->> 'to' = 'skipped' order by e.id desc limit 1) r on true;

-- The jobs that didn't match and have these words: how many for each reason, and the newest ones, of one
-- reason or of all. There are thousands, so the panel can't look through them itself.
create function public.job_find_misses(words text default '', reason text default null, many int default 100)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with found as (
    select * from public.job_misses m
    where m.job_id is null and position(lower(btrim(job_find_misses.words)) in lower(m.title || ' ' || m.company || ' ' || m.location)) > 0)
  select jsonb_build_object(
    'counts', (select coalesce(jsonb_object_agg(c.reason, c.jobs), '{}') from (select f.reason, count(*) as jobs from found f group by f.reason) c),
    'misses', (
      select coalesce(jsonb_agg(to_jsonb(shown) order by shown.found_at desc, shown.id desc), '[]') from (
        select f.id, f.via, f.url, f.company, f.title, f.location, f.reason, f.why, f.found_at, f.posted_at, f.edited_at from found f
        where job_find_misses.reason is null or f.reason = job_find_misses.reason
        order by f.found_at desc, f.id desc limit job_find_misses.many) shown));
$$;
revoke execute on function public.job_find_misses(text, text, int) from public, anon;
grant execute on function public.job_find_misses(text, text, int) to authenticated;
