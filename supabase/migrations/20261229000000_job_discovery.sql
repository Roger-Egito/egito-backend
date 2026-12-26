-- Jobs that come in by themselves. Each job board is read every 10 minutes, some of them each time the
-- `discover` function runs. It keeps the new jobs that pass the first filter and queues the good ones for an alert.
-- Which studios are read and what counts as a match is private, so it's only in these tables.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- The filter goes by `Rules` in supabase/functions/discover/filter.ts. The panel edits it, so its shape is
-- checked here: a missing list would stop the reading, and a word with no letter would match every title.
create function public.job_words_ok(words jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case when jsonb_typeof(words) = 'array' then jsonb_array_length(words) <= 500 and not exists (
    select 1 from jsonb_array_elements(words) w where jsonb_typeof(w.value) <> 'string' or char_length(w.value #>> '{}') > 80 or (w.value #>> '{}') !~ '[[:alnum:]]')
    else false end;
$$;
create function public.job_rules_ok(rules jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select public.job_words_ok(rules -> 'home') and public.job_words_ok(rules -> 'core') and public.job_words_ok(rules -> 'senior') and public.job_words_ok(rules -> 'high')
    and coalesce(jsonb_typeof(rules -> 'years') = 'number' and (rules ->> 'years') ~ '^[0-9]{1,2}$', false)
    and coalesce(jsonb_typeof(rules -> 'fields') = 'object', false)
    and not exists (
      select 1 from (values ('games'), ('ai'), ('other')) f (kind)
      where not (public.job_words_ok(rules #> array['fields', f.kind, 'titles']) and public.job_words_ok(rules #> array['fields', f.kind, 'not'])
        and coalesce(jsonb_typeof(rules #> array['fields', f.kind, 'unsure']) = 'boolean', false)));
$$;

-- What I look for. One row.
create table public.job_search (
  id boolean primary key default true check (id),
  -- Empty until the first list is loaded.
  rules jsonb not null default '{}' check (rules = '{}' or public.job_rules_ok(rules)),
  -- The address of the function. Null until it's set, and nothing is read before that.
  function_url text check (function_url ~ '^https://'),
  is_on boolean not null default true,
  -- Goes up with each change to the rules, so nobody saves over one they haven't seen.
  version int not null default 1
);
insert into public.job_search default values;

create function public.job_search_changed()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.version := old.version + 1;
  return new;
end;
$$;
create trigger job_search_changed before update on public.job_search for each row execute function public.job_search_changed();

create table public.job_boards (
  id uuid primary key default gen_random_uuid(),
  -- The system it runs on, its name there, and its region where the system keeps them apart.
  system text not null check (system in ('greenhouse', 'lever', 'ashby', 'workable', 'smartrecruiters', 'teamtailor', 'recruitee', 'bamboohr', 'breezy', 'phenom')),
  slug text not null check (slug ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'),
  region text not null default '' check (region in ('', 'us', 'eu')),
  -- The company, as a job shows it.
  name text not null check (char_length(btrim(name)) between 1 and 120),
  -- The kind of company, which has its own part of the rules.
  field text not null default 'games' check (field in ('games', 'ai')),
  is_on boolean not null default true,
  -- Its jobs from before I followed it never alert. True until all of them were looked at.
  is_new boolean not null default true,
  -- What it answered last, to ask only for what changed, and the jobs it had then.
  etag text,
  seen text[] not null default '{}',
  next_at timestamptz not null default now(),
  read_at timestamptz,
  failures int not null default 0,
  last_error text,
  added_at timestamptz not null default now()
);
create unique index job_boards_place on public.job_boards (system, lower(slug), region);

alter table public.jobs
  add column board_id uuid references public.job_boards (id) on delete set null,
  -- The line of the post that says whether it can be done from here.
  add column reach_why text not null default '' check (char_length(reach_why) <= 500),
  -- When it was queued for an alert, and when that went out.
  add column alert_at timestamptz,
  add column alerted_at timestamptz;
create index jobs_alerts on public.jobs (alert_at) where alert_at is not null and alerted_at is null;
create index jobs_board on public.jobs (board_id);

-- The key between the schedule and the function. It's made here and never leaves the project.
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'discover_key', 'Lets the schedule start the discover function');

create function public.discover_check(key text)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if key is null or key is distinct from (select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'discover_key') then
    raise exception 'That isn''t the key' using errcode = '42501';
  end if;
end;
$$;

-- What the schedule runs. With nothing to read, nothing is called.
create function public.discover_start()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.job_search;
begin
  select * into s from public.job_search;
  if s.is_on and s.function_url is not null and s.rules <> '{}' and exists (select 1 from public.job_boards b where b.is_on and b.next_at <= now()) then
    perform net.http_post(url := s.function_url, timeout_milliseconds := 10000,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-discover-key', (select d.decrypted_secret from vault.decrypted_secrets d where d.name = 'discover_key')));
  end if;
end;
$$;

-- Hands out the boards that are due, the ones that waited longest first, and sets when each is due
-- again. A free function gets 2 seconds of processing and 256 MB each time, so a run takes 60 at most
-- and the rest go in the next one. With a run every 2 minutes, that's 300 boards every 10. A board's first read looks at all of its jobs, so only 5 of those.
create function public.discover_claim(key text)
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
    'boards', (select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'system', b.system, 'slug', b.slug, 'region', b.region, 'name', b.name, 'field', b.field, 'isNew', b.is_new, 'etag', b.etag, 'seen', b.seen, 'failures', b.failures) order by b.is_new), '[]')
      from public.job_boards b where b.id = any (claimed)));
end;
$$;

-- Saves a job that passed the filter, and says whether it's new. The same one can come in twice, by
-- another address or another city, and stays once.
create function public.discover_add(lane text, source text, board uuid, company text, job jsonb)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.jobs o
    where o.url = job ->> 'url' or (lower(btrim(o.company)) = lower(btrim(discover_add.company)) and lower(btrim(o.title)) = lower(btrim(job ->> 'title')) and o.found_at > now() - interval '60 days')) then
    return false;
  end if;
  insert into public.jobs (lane, source, board_id, url, company, title, location, description, pay, posted_at, reach, reach_why, blockers, status, status_note, alert_at)
    values (discover_add.lane, discover_add.source, board, job ->> 'url', left(btrim(discover_add.company), 120), left(btrim(job ->> 'title'), 200), left(coalesce(job ->> 'place', ''), 300), left(coalesce(job ->> 'text', ''), 100000), left(coalesce(job ->> 'pay', ''), 300), (job ->> 'posted')::timestamptz,
      job ->> 'reach', left(coalesce(job ->> 'why', ''), 500), array(select jsonb_array_elements_text(job -> 'warnings')),
      case when job ->> 'reach' = 'closed' then 'skipped' else 'new' end, case when job ->> 'reach' = 'closed' then left('Ruled out by the post: ' || (job ->> 'why'), 1000) else '' end,
      case when (job ->> 'alert')::boolean then now() end);
  return true;
end;
$$;

-- Saves what a board answered: the jobs it has now, and the new ones that passed the filter. Gives how many were new.
create function public.discover_save(key text, board uuid, etag text, seen text[], is_new boolean, jobs jsonb)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  b public.job_boards;
  j jsonb;
  added int := 0;
begin
  perform public.discover_check(key);
  update public.job_boards x set etag = discover_save.etag, seen = discover_save.seen, is_new = discover_save.is_new, failures = 0, last_error = null
    where x.id = board returning x.* into b;
  if not found then
    return 0;
  end if;
  for j in select x.value from jsonb_array_elements(jobs) x loop
    if public.discover_add('board', b.system, b.id, b.name, j) then
      added := added + 1;
    end if;
  end loop;
  return added;
end;
$$;

-- A board that didn't answer waits longer each time, up to a day.
create function public.discover_fail(key text, board uuid, problem text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.discover_check(key);
  update public.job_boards b set failures = b.failures + 1, last_error = left(problem, 500), next_at = now() + least(interval '10 minutes' * power(2, least(b.failures, 10)), interval '1 day') where b.id = board;
end;
$$;

-- Who can do what -------------------------------------------------------------------------------------

alter table public.job_search enable row level security;
alter table public.job_boards enable row level security;
revoke all on public.job_search, public.job_boards from anon, authenticated;
-- The address isn't for the panel to change, because the key is sent to it.
grant select, update (rules, is_on) on public.job_search to authenticated;
create policy "admins read the search" on public.job_search for select to authenticated using ((select public.cv_can_use()));
create policy "admins change the search" on public.job_search for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));
grant select, delete, insert (system, slug, region, name, field), update (name, field, is_on) on public.job_boards to authenticated;
create policy "admins manage boards" on public.job_boards for all to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));

-- Only what a person changes. The reading itself touches the boards all day.
create trigger job_search_announce after update of rules, is_on on public.job_search for each statement execute function public.portfolio_announce('search');
create trigger job_boards_announce after insert or delete or update of name, field, is_on on public.job_boards for each statement execute function public.portfolio_announce('search');

revoke execute on function
  public.job_search_changed(), public.discover_check(text), public.discover_start(), public.discover_claim(text), public.discover_add(text, text, uuid, text, jsonb), public.discover_save(text, uuid, text, text[], boolean, jsonb), public.discover_fail(text, uuid, text)
  from public, anon, authenticated;
grant execute on function
  public.discover_claim(text), public.discover_save(text, uuid, text, text[], boolean, jsonb), public.discover_fail(text, uuid, text)
  to service_role;

select cron.schedule('discover-jobs', '*/2 * * * *', 'select public.discover_start()');
-- The schedule writes down every run, 720 a day, and never deletes them itself.
select cron.schedule('forget-old-runs', '17 4 * * *', $$delete from cron.job_run_details where end_time < now() - interval '3 days'$$);
