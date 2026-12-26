-- When each post was posted and last edited, as far as its sources say. A job found by a source that
-- doesn't know gets its dates from the next one that does.

alter table public.jobs add column edited_at timestamptz;
alter table public.job_misses add column posted_at timestamptz, add column edited_at timestamptz;
-- The last edit among a board's posts that was saved. Null until the dates of its posts were read once.
alter table public.job_boards add column dated_at timestamptz;

-- Saves the dates of jobs, by their id. A post is as old as its first date, and was edited at its last.
create function public.discover_job_dates(dates jsonb)
returns void
language plpgsql
set search_path = ''
as $$
declare
  changed uuid[];
begin
  select array_agg(j.id) into changed
    from jsonb_to_recordset(dates) as d(id uuid, posted timestamptz, edited timestamptz) join public.jobs j on j.id = d.id
    where j.posted_at is distinct from least(j.posted_at, d.posted) or j.edited_at is distinct from greatest(j.edited_at, d.edited);
  -- Open panels hear of every update, even one of no rows.
  if changed is not null then
    update public.jobs j set posted_at = least(j.posted_at, d.posted), edited_at = greatest(j.edited_at, d.edited)
      from (select x.id, min(x.posted) as posted, max(x.edited) as edited from jsonb_to_recordset(dates) as x(id uuid, posted timestamptz, edited timestamptz) group by x.id) d
      where j.id = d.id and j.id = any (changed);
  end if;
end;
$$;

-- The dates of what a studio's board lists, by the address of each post.
create function public.discover_dates(dates jsonb)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform public.discover_job_dates(coalesce(jsonb_agg(jsonb_build_object('id', found.id, 'posted', found.posted, 'edited', found.edited)), '[]')) from (
    select j.id, d.posted, d.edited from jsonb_to_recordset(discover_dates.dates) as d(url text, posted timestamptz, edited timestamptz) join public.jobs j on j.url = d.url
    union
    select f.job_id, d.posted, d.edited from jsonb_to_recordset(discover_dates.dates) as d(url text, posted timestamptz, edited timestamptz) join public.job_finds f on f.url = d.url) found;
  update public.job_misses m set posted_at = least(m.posted_at, d.posted), edited_at = greatest(m.edited_at, d.edited)
    from (select x.url, min(x.posted) as posted, max(x.edited) as edited from jsonb_to_recordset(discover_dates.dates) as x(url text, posted timestamptz, edited timestamptz) group by x.url) d
    where m.via = 'studios' and m.url = d.url;
end;
$$;

create or replace function public.discover_claim(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed uuid[];
begin
  perform public.discover_check(key);
  if not exists (select 1 from public.job_search s where s.is_on) then
    return jsonb_build_object('rules', '{}'::jsonb, 'boards', '[]'::jsonb);
  end if;
  -- One at a time, or two runs could take the same boards.
  perform pg_advisory_xact_lock(hashtext('discover_claim'));
  select array_agg(due.id) into claimed from (
    select b.id, b.is_new, row_number() over (partition by b.is_new order by b.next_at) as place
    from public.job_boards b where b.is_on and b.next_at <= now()) due
  where due.place <= case when due.is_new then 5 else 60 end;
  -- A little early, since the schedule isn't exact to the second.
  update public.job_boards b set read_at = now(), next_at = now() + interval '590 seconds' where b.id = any (claimed);
  return jsonb_build_object(
    'rules', (select s.rules from public.job_search s),
    'boards', (select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'system', b.system, 'slug', b.slug, 'region', b.region, 'name', b.name, 'field', b.field, 'isNew', b.is_new, 'etag', b.etag, 'seen', b.seen, 'failures', b.failures, 'datedAt', b.dated_at) order by b.is_new), '[]')
      from public.job_boards b where b.id = any (claimed)));
end;
$$;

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
    insert into public.jobs (lane, source, board_id, url, company, title, location, description, pay, posted_at, edited_at, reach, reach_why, blockers, alert_at)
      values (case via when 'studios' then 'board' when 'linkedin' then 'email' else 'site' end, discover_add.source, board, job ->> 'url', left(btrim(discover_add.company), 120), left(btrim(job ->> 'title'), 200), left(coalesce(job ->> 'place', ''), 300), left(coalesce(job ->> 'text', ''), 100000), left(coalesce(job ->> 'pay', ''), 300), (job ->> 'posted')::timestamptz, (job ->> 'edited')::timestamptz,
        job ->> 'reach', left(coalesce(job ->> 'why', ''), 500), array(select jsonb_array_elements_text(job -> 'warnings')), case when (job ->> 'alert')::boolean then now() end)
      returning id into same;
  else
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

create or replace function public.discover_add_all(via text, source text, board uuid, company text, jobs jsonb, misses jsonb)
returns int
language plpgsql
set search_path = ''
as $$
declare
  j jsonb;
  added int := 0;
begin
  for j in select x.value from jsonb_array_elements(jobs) x loop
    if public.discover_add(via, source, board, coalesce(company, j ->> 'company'), j) then
      added := added + 1;
    end if;
  end loop;
  insert into public.job_misses (via, url, company, title, location, posted_at, edited_at, reason, why)
    select discover_add_all.via, m ->> 'url', left(btrim(coalesce(discover_add_all.company, m ->> 'company')), 120), left(btrim(m ->> 'title'), 200), left(coalesce(m ->> 'place', ''), 300), (m ->> 'posted')::timestamptz, (m ->> 'edited')::timestamptz, m ->> 'reason', left(coalesce(m ->> 'why', ''), 300)
    from jsonb_array_elements(misses) m where m ->> 'url' ~ '^https?://' and char_length(m ->> 'url') <= 2000
    on conflict do nothing;
  return added;
end;
$$;

drop function public.discover_save(text, uuid, text, text[], boolean, jsonb, jsonb);
create function public.discover_save(key text, board uuid, etag text, seen text[], is_new boolean, jobs jsonb, misses jsonb, dates jsonb default '[]', dated_at timestamptz default null)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  b public.job_boards;
  added int;
begin
  perform public.discover_check(key);
  update public.job_boards x set etag = discover_save.etag, seen = discover_save.seen, is_new = discover_save.is_new, failures = 0, last_error = null, dated_at = coalesce(discover_save.dated_at, x.dated_at)
    where x.id = board returning x.* into b;
  if not found then
    return 0;
  end if;
  added := public.discover_add_all('studios', b.system, b.id, b.name, jobs, misses);
  perform public.discover_dates(dates);
  return added;
end;
$$;

create or replace function public.job_keep_miss(miss bigint)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  m public.job_misses;
  kept uuid;
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the Owner and Admins can keep a job' using errcode = '42501';
  end if;
  select * into m from public.job_misses x where x.id = miss for update;
  if not found then
    raise exception 'This job isn''t there anymore' using errcode = 'P0002';
  end if;
  select j.id into kept from public.jobs j where j.url = m.url or j.id = m.job_id or j.id in (select f.job_id from public.job_finds f where f.url = m.url) limit 1;
  if kept is null then
    insert into public.jobs (lane, source, url, company, title, location, posted_at, edited_at, found_at)
      values (case m.via when 'studios' then 'board' when 'linkedin' then 'email' else 'site' end, 'Kept by hand', m.url, m.company, m.title, m.location, m.posted_at, m.edited_at, m.found_at) returning id into kept;
  end if;
  insert into public.job_finds (job_id, via, url, found_at) values (kept, m.via, m.url, m.found_at) on conflict do nothing;
  update public.job_misses x set job_id = kept where x.id = miss;
  return kept;
end;
$$;

create or replace view public.job_facts with (security_invoker = on) as
  select j.id, j.company, j.title, j.url, j.location, j.pay, j.found_at, j.posted_at, j.reach, j.reach_why, j.blockers, j.status, j.status_at, j.status_note, j.is_applied, j.applied_at, j.applied_by,
    c.name as category, b.field,
    coalesce((select jsonb_agg(jsonb_build_object('via', f.via, 'url', f.url, 'at', f.found_at) order by f.found_at, f.via) from public.job_finds f where f.job_id = j.id), '[]') as finds,
    r.made_by as rejected_by,
    coalesce((select jsonb_agg(jsonb_build_object('name', p.name, 'role', p.role, 'url', p.url) order by p.name, p.url) from public.job_people p where p.job_id = j.id), '[]') as people,
    j.edited_at
  from public.jobs j
  left join public.cv_categories c on c.id = j.category_id
  left join public.job_boards b on b.id = j.board_id
  left join lateral (select e.made_by from public.job_events e where j.status = 'skipped' and e.job_id = j.id and e.action = 'moved' and e.details ->> 'to' = 'skipped' order by e.id desc limit 1) r on true;

revoke execute on function public.discover_job_dates(jsonb), public.discover_dates(jsonb), public.discover_save(text, uuid, text, text[], boolean, jsonb, jsonb, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.discover_save(text, uuid, text, text[], boolean, jsonb, jsonb, jsonb, timestamptz) to service_role;
