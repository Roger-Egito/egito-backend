-- One job has several links, like Workable's with and without the studio's name in it, so jobs are compared by
-- what the link leads to. And the list of studios grows by itself: when a games studio that isn't on it has a job I
-- can take, `discover` looks for its board and adds it.

-- Links -----------------------------------------------------------------------------------------------

-- What a link leads to: the number a hiring system gave the job, or else the address without what can vary.
create function public.job_link(url text)
returns text
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    'greenhouse ' || coalesce(substring(url from 'greenhouse\.io/[^?#]*/jobs/(\d+)'), substring(url from '[?&]gh_jid=(\d+)'), substring(url from 'greenhouse\.io/[^#]*[?&]token=(\d+)')),
    'lever ' || substring(lower(url) from '^https?://jobs\.(?:eu\.)?lever\.co/[^/]+/([0-9a-f-]{36})'),
    'ashby ' || substring(lower(url) from '^https?://jobs\.ashbyhq\.com/[^/]+/([0-9a-f-]{36})'),
    'workable ' || upper(substring(url from '^https?://apply\.workable\.com/(?:[^/]+/)?j/([0-9A-Za-z]+)')),
    'smartrecruiters ' || substring(url from '^https?://(?:jobs|careers)\.smartrecruiters\.com/[^/]+/(\d+)'),
    regexp_replace(regexp_replace(url, '^https?://(www\.)?', ''), '/+($|[?#])', '\1'));
$$;
alter table public.jobs add column link text generated always as (public.job_link(url)) stored;
alter table public.job_finds add column link text generated always as (public.job_link(url)) stored;
create index jobs_link on public.jobs (link);
create index job_finds_link on public.job_finds (link);

-- As it was, by what the links lead to.
create or replace function public.job_same(company text, job jsonb)
returns uuid
language sql
stable
set search_path = ''
as $$
  select o.id from public.jobs o, (select array_remove(array[public.job_link(job ->> 'url'), public.job_link(job ->> 'seenAt')], null) as links) l
  where o.link = any (l.links) or o.id in (select f.job_id from public.job_finds f where f.link = any (l.links))
    or (lower(btrim(o.company)) = lower(btrim(job_same.company)) and lower(btrim(o.title)) = lower(btrim(job ->> 'title')) and o.found_at > now() - interval '60 days')
  order by o.found_at limit 1;
$$;

-- Joins the ones that are in the panel twice. Only a copy that nobody did anything with goes away, and the one
-- that stays takes where it was found. So two that both have something of a person's stay apart.
do $$
declare
  copy record;
  merged int := 0;
begin
  for copy in
    with own as (
      select j.*, j.status = 'new' and not j.is_applied and not j.is_favorite and j.folder_id is null and j.next_step = '' and j.next_at is null and j.follow_up = ''
          and (j.fit is null or exists (select 1 from public.job_proposals p where p.job_id = j.id and p.what = 'fit' and p.is_approved and (p.data ->> 'fit')::int = j.fit))
          and not exists (select 1 from public.job_documents x where x.job_id = j.id) and not exists (select 1 from public.job_answers x where x.job_id = j.id)
          and not exists (select 1 from public.job_helpers x where x.job_id = j.id) and not exists (select 1 from public.claude_requests x where x.job_id = j.id)
          and not exists (select 1 from public.job_events x where x.job_id = j.id and x.action not in ('added', 'fit')) as is_untouched
      from public.jobs j where j.url is not null),
    ranked as (
      select o.id, o.is_untouched, first_value(o.id) over same as kept from own o
      window same as (partition by o.link order by o.is_untouched, o.fit is null, char_length(o.description) desc, o.found_at, o.id))
    select r.id, r.kept from ranked r where r.id <> r.kept and r.is_untouched
  loop
    insert into public.job_finds (job_id, via, url, found_at) select copy.kept, f.via, f.url, f.found_at from public.job_finds f where f.job_id = copy.id on conflict do nothing;
    insert into public.job_people (job_id, url, name, role) select copy.kept, p.url, p.name, p.role from public.job_people p where p.job_id = copy.id on conflict do nothing;
    update public.job_misses m set job_id = copy.kept where m.job_id = copy.id;
    update public.jobs k set found_at = least(k.found_at, o.found_at), posted_at = least(k.posted_at, o.posted_at), edited_at = greatest(k.edited_at, o.edited_at),
        category_id = coalesce(k.category_id, o.category_id), is_remote = coalesce(k.is_remote, o.is_remote)
      from public.jobs o where k.id = copy.kept and o.id = copy.id;
    delete from public.jobs j where j.id = copy.id;
    merged := merged + 1;
  end loop;
  raise notice 'Joined % jobs that were there twice', merged;
end;
$$;

-- Studios ---------------------------------------------------------------------------------------------

-- Added by `discover`, not by a person.
alter table public.job_boards add column is_auto boolean not null default false;

-- Boards that a person took off the list, so they aren't added by themselves again.
create table public.job_boards_removed (
  system text not null,
  slug text not null,
  region text not null,
  primary key (system, slug, region)
);
create function public.job_board_removed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.job_boards_removed values (old.system, lower(old.slug), old.region) on conflict do nothing;
  return null;
end;
$$;
create trigger job_board_removed after delete on public.job_boards for each row execute function public.job_board_removed();

-- Jobs at games or AI companies, whose board may not be on the list. Only the ones I can take count, once their
-- whole post was read. With no `next_at`, its board was looked for.
create table public.job_leads (
  job_id uuid primary key references public.jobs (id) on delete cascade,
  field text not null check (field in ('games', 'ai')),
  tries int not null default 0,
  next_at timestamptz default now()
);
create index job_leads_next on public.job_leads (next_at) where next_at is not null;
alter table public.job_boards_removed enable row level security;
alter table public.job_leads enable row level security;
revoke all on public.job_boards_removed, public.job_leads from anon, authenticated;

-- These only have jobs at games companies. The other sources say which are when they find a job.
insert into public.job_leads (job_id, field)
  select j.id, 'games' from public.jobs j where j.lane = 'site' and j.url is not null and j.source in ('Games Jobs Index', 'Remote Game Jobs', 'Work With Indies', 'GameJobs.co');

-- As it was, and a job at a company of a kind I follow can lead to its board.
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
      continue;
    end if;
    if public.discover_add(via, source, board, its_company, j) then
      added := added + 1;
    end if;
    if board is null and j ->> 'kind' in ('games', 'ai') then
      insert into public.job_leads (job_id, field) values (public.job_same(its_company, j), j ->> 'kind') on conflict do nothing;
    end if;
  end loop;
  insert into public.job_misses (via, url, company, title, location, posted_at, edited_at, reason, why)
    select discover_add_all.via, m ->> 'url', left(btrim(coalesce(discover_add_all.company, m ->> 'company')), 120), left(btrim(m ->> 'title'), 200), left(coalesce(m ->> 'place', ''), 300), (m ->> 'posted')::timestamptz, (m ->> 'edited')::timestamptz, m ->> 'reason', left(coalesce(m ->> 'why', ''), 300)
    from jsonb_array_elements(misses) m where m ->> 'url' ~ '^https?://' and char_length(m ->> 'url') <= 2000
    on conflict do nothing;
  return added;
end;
$$;

-- The ones to look at next. None once 300 were added, which is what fits next to the ones people add.
create function public.discover_leads_next()
returns setof uuid
language sql
stable
set search_path = ''
as $$
  select l.job_id from public.job_leads l join public.jobs j on j.id = l.job_id, public.job_search s
  where l.next_at <= now() and j.reach in ('open', 'helps') and j.url is not null and not exists (select 1 from public.job_unread u where u.job_id = l.job_id)
    and s.is_on and s.rules <> '{}' and not public.job_is_quiet_at(public.job_local(now())::time) and (select count(*) from public.job_boards b where b.is_auto) < 300
  order by l.next_at, l.job_id limit 10;
$$;

create function public.discover_leads(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed uuid[];
begin
  perform public.discover_check(key);
  -- One at a time, or two runs could take the same ones.
  perform pg_advisory_xact_lock(hashtext('discover_leads'));
  claimed := array(select public.discover_leads_next());
  if claimed = '{}' then
    return null;
  end if;
  -- If the run stops halfway, they're due again after this.
  update public.job_leads l set tries = l.tries + 1, next_at = now() + interval '10 minutes' where l.job_id = any (claimed);
  return jsonb_build_object(
    'known', (select coalesce(jsonb_agg(b.system || ' ' || lower(b.slug) || ' ' || b.region), '[]') from (select x.system, x.slug, x.region from public.job_boards x union all select x.system, x.slug, x.region from public.job_boards_removed x) b),
    'leads', (select jsonb_agg(jsonb_build_object('id', j.id, 'url', j.url) order by j.id) from public.jobs j where j.id = any (claimed)));
end;
$$;

-- What came of them: a board, nothing, or a site with a problem that's worth trying again.
create function public.discover_leads_read(key text, done jsonb)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  d record;
  added int := 0;
begin
  perform public.discover_check(key);
  for d in select l.job_id, l.field, l.tries, j.company, x."isLater" as is_later, x.board from jsonb_to_recordset(done) as x(id uuid, "isLater" boolean, board jsonb)
      join public.job_leads l on l.job_id = x.id join public.jobs j on j.id = l.job_id loop
    update public.job_leads l set next_at = case when d.is_later and d.tries < 3 then now() + interval '1 hour' end where l.job_id = d.job_id;
    if d.board is not null and not exists (select 1 from public.job_boards_removed r where r.system = d.board ->> 'system' and r.slug = lower(d.board ->> 'slug') and r.region = d.board ->> 'region') then
      insert into public.job_boards (system, slug, region, name, field, is_auto) values (d.board ->> 'system', d.board ->> 'slug', d.board ->> 'region', d.company, d.field, true) on conflict do nothing;
      if found then
        added := added + 1;
      end if;
    end if;
  end loop;
  return added;
end;
$$;

-- As it was, but the boards that were added by themselves are read about once an hour, so many more fit.
create or replace function public.discover_claim(key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed uuid[];
  soon timestamptz := public.job_soon();
begin
  perform public.discover_check(key);
  if not exists (select 1 from public.job_search s where s.is_on) then
    return jsonb_build_object('rules', '{}'::jsonb, 'boards', '[]'::jsonb);
  end if;
  -- One at a time, or two runs could take the same boards.
  perform pg_advisory_xact_lock(hashtext('discover_claim'));
  select array_agg(due.id) into claimed from (
    select b.id, b.is_new, row_number() over (partition by b.is_new order by b.next_at) as place from public.discover_boards_due() b) due
  where due.place <= case when due.is_new then 5 else 60 end;
  update public.job_boards b set read_at = now(), next_at = soon + case when b.is_auto and not b.is_new then interval '50 minutes' else interval '0' end where b.id = any (claimed);
  -- A search by hand takes as many runs as it needs. Open panels hear of the last one.
  if exists (select 1 from public.job_times t where t.via = 'studios' and t.asked_at is not null and not exists (select 1 from public.job_boards b where b.is_on and coalesce(b.read_at, '-infinity') < t.asked_at)) then
    update public.job_times t set asked_at = null where t.via = 'studios';
  end if;
  return jsonb_build_object(
    'rules', (select s.rules from public.job_search s),
    'boards', (select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'system', b.system, 'slug', b.slug, 'region', b.region, 'name', b.name, 'field', b.field, 'isNew', b.is_new, 'etag', b.etag, 'seen', b.seen, 'failures', b.failures, 'datedAt', b.dated_at) order by b.is_new), '[]')
      from public.job_boards b where b.id = any (claimed)));
end;
$$;

-- As it was, and for studios to look for.
create or replace function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.job_alerts_waiting() or public.job_rater_due() or public.discover_inbox_due() or public.discover_unread_due() or exists (select 1 from public.discover_leads_next()) or exists (select 1 from public.discover_services_due()) or exists (select 1 from public.discover_boards_due()) then
    perform public.discover_call();
  end if;
end;
$$;

revoke execute on function public.job_board_removed(), public.discover_leads_next(), public.discover_leads(text), public.discover_leads_read(text, jsonb) from public, anon, authenticated;
grant execute on function public.discover_leads(text), public.discover_leads_read(text, jsonb) to service_role;
