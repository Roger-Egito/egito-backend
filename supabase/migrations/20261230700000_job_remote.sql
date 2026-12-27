-- What the jobs' list shows about each one before it's opened: whether it's remote, which the search
-- worked out and didn't keep, and its category while that still waits for a yes.

alter table public.jobs add column is_remote boolean;
comment on column public.jobs.is_remote is 'Null when nobody knows';

-- The ones from before, from what the search wrote down and what the post says. A post that says something
-- about remote work without being clear stays unknown.
update public.jobs j set is_remote = case
  when j.reach_why like 'Remote%' or j.location || ' ' || j.title ~* '\m(remote|remotely|remoto|remota|home.?office|teletrabalho|work from home|distributed)\M' then true
  when j.reach_why like 'On-site%' then false
  -- The search only takes a line of the post as proof for a remote job, or for help with moving.
  when j.reach = 'open' and j.reach_why <> '' and j.reach_why not like 'It''s in %' and j.reach_why <> 'The title says so' and j.reach_why !~* '(visa|relocat|sponsor|immigration|permit|moving)' then true
  when j.description ~* '\m(hybrid|h[ií]brido|office-first|on-?site only)\M' then false
  when j.description ~* '\m((fully|100%|completely|entirely) remote|remote[- ](first|only|role|position)|(this|the) (role|position|job) is (fully )?remote|trabalho (100% )?remoto)\M' then true
  when j.description <> '' and j.description !~* '\m(remote|remotely|remoto|remota|home.?office|teletrabalho|work from home)\M' then false
end;

-- As it was, with whether it's remote.
create or replace view public.job_facts with (security_invoker = on) as
  select j.id, j.company, j.title, j.url, j.location, j.pay, j.found_at, j.posted_at, j.reach, j.reach_why, j.blockers, j.status, j.status_at, j.status_note, j.is_applied, j.applied_at, j.applied_by,
    c.name as category, b.field,
    coalesce((select jsonb_agg(jsonb_build_object('via', f.via, 'url', f.url, 'at', f.found_at) order by f.found_at, f.via) from public.job_finds f where f.job_id = j.id), '[]') as finds,
    r.made_by as rejected_by,
    coalesce((select jsonb_agg(jsonb_build_object('name', p.name, 'role', p.role, 'url', p.url) order by p.name, p.url) from public.job_people p where p.job_id = j.id), '[]') as people,
    j.edited_at, j.fit, j.fit_notes, j.is_favorite, b.system, j.is_remote
  from public.jobs j
  left join public.cv_categories c on c.id = j.category_id
  left join public.job_boards b on b.id = j.board_id
  left join lateral (select e.made_by from public.job_events e where j.status = 'skipped' and e.job_id = j.id and e.action = 'moved' and e.details ->> 'to' = 'skipped' order by e.id desc limit 1) r on true;

-- As it was, with the same.
create or replace function public.discover_add(via text, source text, board uuid, company text, job jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  seen_at text := coalesce(job ->> 'seenAt', job ->> 'url');
  same uuid;
  is_new boolean;
begin
  -- Two runs can have the same job at the same time.
  perform pg_advisory_xact_lock(hashtext('discover_add'));
  select o.id into same from public.jobs o
    where o.url in (job ->> 'url', seen_at) or o.id in (select f.job_id from public.job_finds f where f.url in (job ->> 'url', seen_at))
      or (lower(btrim(o.company)) = lower(btrim(discover_add.company)) and lower(btrim(o.title)) = lower(btrim(job ->> 'title')) and o.found_at > now() - interval '60 days')
    order by o.found_at limit 1;
  is_new := same is null;
  if is_new then
    insert into public.jobs (lane, source, board_id, url, company, title, location, description, pay, posted_at, edited_at, reach, reach_why, blockers, is_remote, alert_at)
      values (case via when 'studios' then 'board' when 'linkedin' then 'email' else 'site' end, discover_add.source, board, job ->> 'url', left(btrim(discover_add.company), 120), left(btrim(job ->> 'title'), 200), left(coalesce(job ->> 'place', ''), 300), left(coalesce(job ->> 'text', ''), 100000), left(coalesce(job ->> 'pay', ''), 300), (job ->> 'posted')::timestamptz, (job ->> 'edited')::timestamptz,
        job ->> 'reach', left(coalesce(job ->> 'why', ''), 500), array(select jsonb_array_elements_text(job -> 'warnings')), (job ->> 'isRemote')::boolean, case when (job ->> 'alert')::boolean then now() end)
      returning id into same;
  else
    -- One source can say it's remote where another says nothing.
    update public.jobs o set is_remote = coalesce(o.is_remote, false) or (job ->> 'isRemote')::boolean where o.id = same and job ->> 'isRemote' is not null;
    perform public.discover_job_dates(jsonb_build_array(jsonb_build_object('id', same, 'posted', job -> 'posted', 'edited', job -> 'edited')));
  end if;
  insert into public.job_finds (job_id, via, url) values (same, discover_add.via, seen_at) on conflict do nothing;
  insert into public.job_people (job_id, url, name, role)
    select same, p ->> 'url', left(btrim(p ->> 'name'), 120), left(coalesce(btrim(p ->> 'role'), ''), 200)
    from jsonb_array_elements(coalesce(job -> 'people', '[]')) p where p ->> 'url' ~ '^https://' and char_length(p ->> 'url') <= 500 and btrim(p ->> 'name') <> ''
    on conflict do nothing;
  return is_new;
end;
$$;

-- As it was, but the type is saved by the name it has in the panel, however Claude wrote it.
create or replace function public.job_propose_fit(job uuid, fit int, notes text, blockers jsonb, reach text, category text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  -- Says so now when there's no such type.
  type jsonb := public.claude_details(case when category is null then '{}' else jsonb_build_object('category', category) end);
begin
  if fit is null or fit not between 1 and 5 then
    raise exception 'fit goes from 1 to 5' using errcode = '22023';
  elsif reach is not null and reach not in ('open', 'helps', 'ask', 'closed') then
    raise exception 'reach is open, helps, ask or closed' using errcode = '22023';
  end if;
  insert into public.job_proposals as p (what, job_id, seen, data)
    values ('fit', job, (select j.status from public.jobs j where j.id = job),
      jsonb_strip_nulls(jsonb_build_object('fit', fit, 'fit_notes', notes, 'blockers', blockers, 'reach', reach, 'category', type ->> 'category_name')))
    on conflict (job_id, what) where decided_at is null and job_id is not null
    do update set seen = excluded.seen, data = p.data || excluded.data, revision = p.revision + 1, author = excluded.author, updated_at = now();
end;
$$;

-- As it was, with the same.
create or replace function public.claude_job_add(job jsonb, why text default '')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  given jsonb := jsonb_strip_nulls(job);
  there public.jobs;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  select * into there from public.jobs j where j.url = given ->> 'url';
  if found then
    raise exception 'Nothing was added. That job is in the panel already: % at % (id %), now %.', there.title, there.company, there.id, there.status using errcode = '23505';
  end if;
  -- Added and taken back at once, so what a job can't have is refused now and not when it's approved.
  begin
    perform public.job_insert(given);
    raise exception using errcode = 'CLAUT';
  exception when sqlstate 'CLAUT' then
    null;
  end;
  if given ? 'type' then
    given := jsonb_strip_nulls(given || jsonb_build_object('type', public.claude_details(jsonb_build_object('category', given ->> 'type')) ->> 'category_name'));
  end if;
  insert into public.job_proposals as p (what, data, why) values ('add', given, coalesce(claude_job_add.why, ''))
    on conflict ((data ->> 'url')) where decided_at is null and what = 'add'
    do update set data = excluded.data, why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  return (select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'status', j.status)), '[]') from public.jobs j
    where lower(btrim(j.company)) = lower(btrim(given ->> 'company')) and lower(btrim(j.title)) = lower(btrim(given ->> 'title')));
end;
$$;

update public.job_proposals p set data = p.data || jsonb_build_object('category', c.name) from public.cv_categories c
  where p.decided_at is null and p.what = 'fit' and lower(btrim(p.data ->> 'category')) = lower(btrim(c.name)) and p.data ->> 'category' <> c.name;
update public.job_proposals p set data = p.data || jsonb_build_object('type', c.name) from public.cv_categories c
  where p.decided_at is null and p.what = 'add' and lower(btrim(p.data ->> 'type')) = lower(btrim(c.name)) and p.data ->> 'type' <> c.name;
