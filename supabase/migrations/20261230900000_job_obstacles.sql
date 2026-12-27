-- How serious each thing in the way of a job is: high is bad for me, medium is hard but could work out,
-- and low is only good to know. The search and Claude say so, as [{"text", "level"}].

create function public.job_obstacles_ok(obstacles jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select obstacles is null or (jsonb_typeof(obstacles) = 'array' and jsonb_array_length(obstacles) <= 20
    and not jsonb_path_exists(obstacles, '$[*] ? (!(@.text.type() == "string") || !(@.level == "high" || @.level == "medium" || @.level == "low"))'));
$$;

-- A guess for the ones that were only a text, medium when nothing in it says more.
create function public.job_obstacle_level(obstacle text)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when obstacle ~* '\m(plus|bonus|nice to have|preferred|optional)\M|^Only LinkedIn''s title' then 'low'
    when (regexp_match(obstacle, '(\d{1,2})\s*\+?\s*(?:years|yrs)', 'i'))[1]::int > coalesce((select (s.rules ->> 'years')::int from public.job_search s), 4) then 'high'
    when obstacle ~* '\m(visa|sponsor|relocat|(work )?permit|authori[sz]|citizen|resident|on-?site|in[- ]person|hybrid|fluen|native)|\mmust (be|live)\M|^Asks for [A-Z][a-z]+$' then 'high'
    else 'medium' end;
$$;

-- Gives a level to the ones without any.
create function public.job_obstacles(given jsonb)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select case when given is not null then (
    select coalesce(jsonb_agg(case jsonb_typeof(x.one) when 'string' then jsonb_build_object('text', x.one #>> '{}', 'level', public.job_obstacle_level(x.one #>> '{}')) else x.one end order by x.place), '[]')
    from jsonb_array_elements(given) with ordinality x (one, place)) end;
$$;

-- The view goes away while the column changes, and comes back as it was.
drop view public.job_facts;
alter table public.jobs drop constraint jobs_blockers_check;
alter table public.jobs
  alter column blockers drop default,
  alter column blockers type jsonb using public.job_obstacles(to_jsonb(blockers)),
  alter column blockers set default '[]',
  add constraint jobs_blockers_check check (public.job_obstacles_ok(blockers));
create view public.job_facts with (security_invoker = on) as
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
revoke all on public.job_facts from anon, authenticated;
grant select on public.job_facts to authenticated;

update public.job_proposals p set data = p.data || jsonb_build_object('blockers', public.job_obstacles(p.data -> 'blockers'))
  where p.decided_at is null and p.what = 'fit' and p.data ? 'blockers';

-- The rest is as it was, with the levels.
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
        job ->> 'reach', left(coalesce(job ->> 'why', ''), 500), public.job_obstacles(coalesce(job -> 'warnings', '[]')), (job ->> 'isRemote')::boolean, case when (job ->> 'alert')::boolean then now() end)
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

create or replace function public.job_propose_fit(job uuid, fit int, notes text, blockers jsonb, reach text, category text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  -- Says so now when there's no such type.
  type jsonb := public.claude_details(case when category is null then '{}' else jsonb_build_object('category', category) end);
  obstacles jsonb := public.job_obstacles(blockers);
begin
  if fit is null or fit not between 1 and 5 then
    raise exception 'fit goes from 1 to 5' using errcode = '22023';
  elsif reach is not null and reach not in ('open', 'helps', 'ask', 'closed') then
    raise exception 'reach is open, helps, ask or closed' using errcode = '22023';
  elsif not public.job_obstacles_ok(obstacles) then
    raise exception 'blockers is a list of up to 20, each with a text and a level: high, medium or low' using errcode = '22023';
  end if;
  insert into public.job_proposals as p (what, job_id, seen, data)
    values ('fit', job, (select j.status from public.jobs j where j.id = job),
      jsonb_strip_nulls(jsonb_build_object('fit', fit, 'fit_notes', notes, 'blockers', obstacles, 'reach', reach, 'category', type ->> 'category_name')))
    on conflict (job_id, what) where decided_at is null and job_id is not null
    do update set seen = excluded.seen, data = p.data || excluded.data, revision = p.revision + 1, author = excluded.author, updated_at = now();
end;
$$;

drop function public.claude_fit(uuid, int, text, text[], text, text);
create function public.claude_fit(request uuid, fit int, notes text, blockers jsonb default null, reach text default null, category text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  if r.job_id is null then
    raise exception 'This request isn''t about a job' using errcode = '22023';
  end if;
  perform public.job_propose_fit(r.job_id, fit, notes, blockers, reach, category);
end;
$$;

create or replace function public.job_approve(proposal uuid, expected int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.job_proposals := public.job_proposal(proposal, expected);
  j public.jobs;
  kind jsonb;
begin
  if p.what = 'add' then
    if exists (select 1 from public.jobs x where x.url = p.data ->> 'url') then
      raise exception 'This job is in the panel already, so there''s nothing to add. Discard this one.' using errcode = '23505';
    end if;
    p.job_id := public.job_insert(p.data);
  else
    j := public.job_lock(p.job_id);
    if p.what = 'fit' then
      kind := public.claude_details(case when p.data ->> 'category' is null then '{}' else jsonb_build_object('category', p.data ->> 'category') end);
      update public.jobs x set fit = (p.data ->> 'fit')::int, fit_notes = p.data ->> 'fit_notes', reach = coalesce(p.data ->> 'reach', x.reach), category_id = coalesce((kind ->> 'category')::uuid, x.category_id),
        blockers = coalesce(p.data -> 'blockers', x.blockers)
        where x.id = j.id;
      perform public.job_log(j.id, 'fit', jsonb_strip_nulls(jsonb_build_object('fit', p.data -> 'fit', 'reach', p.data -> 'reach')));
    elsif j.status <> p.seen then
      raise exception 'Someone moved this job since Claude proposed this. Discard it, or move the job by hand.' using errcode = '55000';
    elsif p.data ->> 'status' = 'applied' then
      perform public.job_send(j.id, sent_at => coalesce(least((p.data ->> 'sent_on')::date + interval '12 hours', now()), now()));
    else
      perform public.job_set_status(j.id, p.data ->> 'status', p.seen, coalesce(p.data ->> 'note', ''));
    end if;
  end if;
  update public.job_proposals x set decided_at = now(), decided_by = (select auth.uid()), is_approved = true, job_id = p.job_id where x.id = p.id;
end;
$$;

-- The email only has their texts.
create or replace function public.discover_alert(key text)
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
      select jsonb_agg(jsonb_build_object('id', j.id, 'url', j.url, 'title', j.title, 'company', j.company, 'place', j.location, 'pay', j.pay, 'reach', j.reach, 'why', j.reach_why, 'warnings', jsonb_path_query_array(j.blockers, '$[*].text')) order by j.alert_at, j.company, j.title)
      from (select * from public.jobs x where x.alert_at is not null and x.alerted_at is null and x.status = 'new' order by x.alert_at, x.company, x.title limit 40) j) end);
end;
$$;

revoke execute on function public.job_obstacle_level(text), public.job_obstacles(jsonb), public.claude_fit(uuid, int, text, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.claude_fit(uuid, int, text, jsonb, text, text) to authenticated;
