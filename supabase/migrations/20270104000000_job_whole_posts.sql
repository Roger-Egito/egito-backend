-- Some sources only have the start of a job's post. Each of those now waits here until `discover` reads the whole
-- post from the job's own link, and only then goes through the filter for good and reaches the panel. So Claude
-- rates the whole post, once. It's for any source: the job only has to say that its text is short.

create table public.job_unread (
  id bigint generated always as identity primary key,
  url text not null unique check (url ~ '^https://' and char_length(url) <= 2000),
  -- A new one, as its source had it.
  via text,
  source text,
  job jsonb,
  -- Or one that was in the panel already.
  job_id uuid unique references public.jobs (id) on delete cascade,
  tries int not null default 0,
  next_at timestamptz not null default now(),
  constraint job_unread_one check ((job is null) <> (job_id is null) and (job is null) = (via is null))
);
create index job_unread_next on public.job_unread (next_at);
alter table public.job_unread enable row level security;
revoke all on public.job_unread from anon, authenticated;

-- The open ones in the panel with only the start of their post, and Breezy's, whose text stopped arriving. The
-- Index's start has up to 200 letters.
insert into public.job_unread (url, job_id)
  select j.url, j.id from public.jobs j
  where (j.source = 'Games Jobs Index' or j.lane = 'board') and char_length(btrim(j.description)) <= 210 and j.status in ('new', 'ready', 'approved', 'needs') and not j.is_applied
    and j.url ~ '^https://[^#]+$' and char_length(j.url) <= 2000;

-- When its whole post came in, for one that was in the panel already. Claude rates it again after that.
alter table public.jobs add column post_at timestamptz;

-- As it was, but a post that was read again counts like a new job.
create or replace function public.job_rater_due()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.job_rater r, public.job_search s, (select count(*) as many, max(greatest(j.found_at, j.post_at)) as newest from public.job_unrated() j) u
    where r.fire_url is not null and r.wait_until <= now() and s.is_on and not public.job_is_quiet_at(public.job_local(now())::time) and u.many > 0 and u.newest <= now() - interval '4 minutes'
      and (r.started_at is null or u.newest > r.started_at or u.many < r.left_then or r.started_at < now() - interval '1 day'));
$$;

-- Saving ----------------------------------------------------------------------------------------------

-- The job of the panel that's the same as one that was found, by its address, or its company and title.
create function public.job_same(company text, job jsonb)
returns uuid
language sql
stable
set search_path = ''
as $$
  select o.id from public.jobs o
  where o.url in (job ->> 'url', job ->> 'seenAt') or o.id in (select f.job_id from public.job_finds f where f.url in (job ->> 'url', job ->> 'seenAt'))
    or (lower(btrim(o.company)) = lower(btrim(job_same.company)) and lower(btrim(o.title)) = lower(btrim(job ->> 'title')) and o.found_at > now() - interval '60 days')
  order by o.found_at limit 1;
$$;

-- What a source says when it didn't have the whole post.
create function public.job_is_short_note(note text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select note in ('Only the start of the post was checked', 'The post wasn''t checked', 'Only the short text of the site''s feed was checked, not the post', 'Only LinkedIn''s title and place were checked, not the post');
$$;

-- As it was, and also what the filter says about the whole post, and its dates. `id` finds the job by itself.
create or replace function public.discover_posts(posts jsonb)
returns void
language plpgsql
set search_path = ''
as $$
declare
  p jsonb;
  j public.jobs;
  is_claudes boolean;
begin
  for p in select x.value from jsonb_array_elements(posts) x where x.value ->> 'text' <> '' loop
    select o.* into j from public.jobs o where case when p ? 'id' then o.id = (p ->> 'id')::uuid else o.url = p ->> 'url' or o.id in (select f.job_id from public.job_finds f where f.url = p ->> 'url') end order by o.found_at limit 1 for update;
    continue when not found;
    -- What the spreadsheet said about it stays, after the post.
    update public.jobs o set description = left(p ->> 'text' || case when o.lane = 'import' and btrim(o.description) <> '' then E'\n\n' || o.description else '' end, 100000),
        pay = case when o.pay = '' then left(coalesce(p ->> 'pay', ''), 300) else o.pay end, is_remote = coalesce(o.is_remote, (p ->> 'remote')::boolean),
        reach = coalesce(p ->> 'reach', o.reach), reach_why = left(coalesce(p ->> 'why', o.reach_why), 500),
        blockers = (select coalesce(jsonb_agg(b.one order by b.place), '[]') from jsonb_array_elements(o.blockers) with ordinality b (one, place) where not public.job_is_short_note(b.one ->> 'text'))
      where o.id = j.id;
    perform public.discover_job_dates(jsonb_build_array(jsonb_build_object('id', j.id, 'posted', p -> 'posted', 'edited', p -> 'edited')));
    delete from public.job_unread u where u.job_id = j.id;
    -- Claude's stars were for the short text, so it gives them again. The ones a person gave stay.
    is_claudes := exists (select 1 from public.job_proposals x where x.job_id = j.id and x.what = 'fit' and x.is_approved and (x.data ->> 'fit')::int = j.fit);
    if j.status in ('new', 'ready', 'approved', 'needs') and not j.is_applied and (j.fit is null or is_claudes) then
      delete from public.job_proposals x where x.job_id = j.id and x.what = 'fit';
      update public.jobs o set fit = null, fit_notes = '', post_at = now(), blockers = case when p ? 'warnings' then public.job_obstacles(p -> 'warnings') when is_claudes then '[]' else o.blockers end,
          alert_at = case when o.alerted_at is not null then o.alert_at end where o.id = j.id;
    end if;
  end loop;
end;
$$;

-- As it was, but one whose post was short takes the whole one from any source that has it.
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
  same := public.job_same(company, job);
  is_new := same is null;
  if is_new then
    insert into public.jobs (lane, source, board_id, url, company, title, location, description, pay, posted_at, edited_at, reach, reach_why, blockers, is_remote)
      values (case via when 'studios' then 'board' when 'linkedin' then 'email' else 'site' end, discover_add.source, board, job ->> 'url', left(btrim(discover_add.company), 120), left(btrim(job ->> 'title'), 200), left(coalesce(job ->> 'place', ''), 300), left(coalesce(job ->> 'text', ''), 100000), left(coalesce(job ->> 'pay', ''), 300), (job ->> 'posted')::timestamptz, (job ->> 'edited')::timestamptz,
        job ->> 'reach', left(coalesce(job ->> 'why', ''), 500), public.job_obstacles(coalesce(job -> 'warnings', '[]')), (job ->> 'isRemote')::boolean)
      returning id into same;
  else
    -- One source can say it's remote where another says nothing.
    update public.jobs o set is_remote = coalesce(o.is_remote, false) or (job ->> 'isRemote')::boolean where o.id = same and job ->> 'isRemote' is not null;
    if char_length(job ->> 'text') > 210 and exists (select 1 from public.jobs o where o.id = same and o.lane <> 'import' and char_length(btrim(o.description)) <= 210) then
      perform public.discover_posts(jsonb_build_array(job || jsonb_build_object('id', same)));
    else
      perform public.discover_job_dates(jsonb_build_array(jsonb_build_object('id', same, 'posted', job -> 'posted', 'edited', job -> 'edited')));
    end if;
  end if;
  insert into public.job_finds (job_id, via, url) values (same, discover_add.via, seen_at) on conflict do nothing;
  insert into public.job_people (job_id, url, name, role)
    select same, p ->> 'url', left(btrim(p ->> 'name'), 120), left(coalesce(btrim(p ->> 'role'), ''), 200)
    from jsonb_array_elements(coalesce(job -> 'people', '[]')) p where p ->> 'url' ~ '^https://' and char_length(p ->> 'url') <= 500 and btrim(p ->> 'name') <> ''
    on conflict do nothing;
  return is_new;
end;
$$;

-- As it was, but a new one with a short post waits to be read. It counts as added.
create or replace function public.discover_add_all(via text, source text, board uuid, company text, jobs jsonb, misses jsonb)
returns int
language plpgsql
set search_path = ''
as $$
declare
  j jsonb;
  its_company text;
  added int := 0;
begin
  for j in select x.value from jsonb_array_elements(jobs) x loop
    its_company := coalesce(company, j ->> 'company');
    if (j ->> 'isShort')::boolean and public.job_same(its_company, j) is null then
      insert into public.job_unread (url, via, source, job) values (j ->> 'url', discover_add_all.via, discover_add_all.source, j || jsonb_build_object('company', its_company)) on conflict do nothing;
      if found then
        added := added + 1;
      end if;
    elsif public.discover_add(via, source, board, its_company, j) then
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

-- As it was, for what the Index left out too.
create or replace function public.discover_dates(dates jsonb)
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
    where m.via in ('studios', 'gamesjobsindex') and m.url = d.url;
end;
$$;

drop function public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text, text[], jsonb, text[]);
-- As it was, with the dates of jobs from before.
create function public.discover_service_read(key text, via text, source text, jobs jsonb, misses jsonb, used int, searched jsonb, problem text, pending jsonb default '[]', note text default null, seen text[] default null, posts jsonb default '[]', unread text[] default '{}', dates jsonb default '[]')
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  added int;
begin
  perform public.discover_check(key);
  added := public.discover_add_all(via, source, null, null, jobs, misses);
  perform public.discover_posts(posts);
  if dates <> '[]' then
    perform public.discover_dates(dates);
  end if;
  update public.job_services x set used_month = x.used_month + used, used_today = x.used_today + used, searched = x.searched || discover_service_read.searched,
      seen = coalesce(discover_service_read.seen, x.seen), again = array(select u.url from unnest(x.again) with ordinality u (url, place) where u.url not in (select p ->> 'url' from jsonb_array_elements(posts) p) order by u.place) || unread, pending = discover_service_read.pending, busy_until = case when discover_service_read.pending <> '[]' then now() + interval '1 minute' end,
      read_at = case when problem is null and discover_service_read.pending = '[]' then now() else x.read_at end, error = left(problem, 500)
    where x.via = discover_service_read.via;
  perform public.discover_ended(via, added, discover_service_read.pending = '[]', coalesce(problem, note));
  return added;
end;
$$;

-- Reading ---------------------------------------------------------------------------------------------

create function public.discover_unread_due()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.job_unread u, public.job_search s where u.next_at <= now() and s.is_on and s.rules <> '{}' and not public.job_is_quiet_at(public.job_local(now())::time));
$$;

-- The next ones to read, new ones first. If the run stops halfway, they're due again after this.
create function public.discover_unread(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed bigint[];
begin
  perform public.discover_check(key);
  if not public.discover_unread_due() then
    return null;
  end if;
  with due as (select u.id from public.job_unread u where u.next_at <= now() order by u.job is null, u.next_at, u.id limit 10 for update skip locked),
    taken as (update public.job_unread u set tries = u.tries + 1, next_at = now() + interval '10 minutes' from due where u.id = due.id returning u.id)
    select array_agg(t.id) into claimed from taken t;
  return jsonb_build_object(
    'rules', (select s.rules from public.job_search s),
    'fields', (select coalesce(jsonb_object_agg(lower(btrim(b.name)), b.field), '{}') from public.job_boards b),
    'jobs', (select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'url', u.url, 'job', coalesce(u.job, jsonb_build_object('title', j.title, 'company', j.company, 'url', j.url, 'place', j.location, 'kind', 'games', 'remote', j.is_remote, 'posted', j.posted_at, 'edited', j.edited_at, 'pay', j.pay, 'text', j.description))) order by u.id), '[]')
      from public.job_unread u left join public.jobs j on j.id = u.job_id where u.id = any (claimed)));
end;
$$;

-- What came of them. One that can't be read whole goes on with what its source had, and says so. One in the
-- panel is never taken out: what the filter has against it is on its card, and a person decides.
create function public.discover_unread_read(key text, done jsonb)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  r jsonb;
  u public.job_unread;
  added int := 0;
begin
  perform public.discover_check(key);
  for r in select x.value from jsonb_array_elements(done) x loop
    select x.* into u from public.job_unread x where x.id = (r ->> 'id')::bigint for update;
    continue when not found;
    if (r ->> 'isLater')::boolean and u.tries < 3 then
      update public.job_unread x set next_at = now() + case u.tries when 1 then interval '10 minutes' else interval '1 hour' end where x.id = u.id;
      continue;
    end if;
    delete from public.job_unread x where x.id = u.id;
    if u.job_id is not null then
      if r ? 'post' then
        perform public.discover_posts(jsonb_build_array((r -> 'post') || jsonb_build_object('id', u.job_id)));
      elsif (r ->> 'isGone')::boolean then
        update public.jobs j set blockers = j.blockers || public.job_obstacles('[{"text": "Its page is gone, so it may be closed", "level": "high"}]') where j.id = u.job_id;
      end if;
    elsif r ? 'miss' then
      perform public.discover_add_all(u.via, u.source, null, null, '[]', jsonb_build_array(r -> 'miss'));
    elsif (r ->> 'isGone')::boolean then
      perform public.discover_add_all(u.via, u.source, null, null, '[]', jsonb_build_array(u.job || '{"reason": "closed", "why": "Its page is gone"}'));
    else
      added := added + public.discover_add_all(u.via, u.source, null, null, jsonb_build_array(coalesce(r -> 'job', u.job) - 'isShort'), '[]');
    end if;
  end loop;
  return added;
end;
$$;

-- As it was, and for posts to read.
create or replace function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.job_alerts_waiting() or public.job_rater_due() or public.discover_inbox_due() or public.discover_unread_due() or exists (select 1 from public.discover_services_due()) or exists (select 1 from public.discover_boards_due()) then
    perform public.discover_call();
  end if;
end;
$$;

revoke execute on function public.job_same(text, jsonb), public.job_is_short_note(text), public.discover_unread_due(), public.discover_unread(text), public.discover_unread_read(text, jsonb),
  public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text, text[], jsonb, text[], jsonb) from public, anon, authenticated;
grant execute on function public.discover_unread(text), public.discover_unread_read(text, jsonb), public.discover_service_read(text, text, text, jsonb, jsonb, int, jsonb, text, jsonb, text, text[], jsonb, text[], jsonb) to service_role;
