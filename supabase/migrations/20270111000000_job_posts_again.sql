-- Most of the studios' own pages have the post only as text, and until now those came in with just its start.
-- `discover` reads the text too (`textFrom`), so the open ones that stayed short are read once more here. From now
-- on, a job whose site had a problem is also tried again once a day for a week, after it's in the panel.

insert into public.job_unread (url, job_id)
  select j.url, j.id from public.jobs j
  where (j.source = 'Games Jobs Index' or j.lane = 'board') and char_length(btrim(j.description)) <= 210 and j.status in ('new', 'ready', 'approved', 'needs') and not j.is_applied
    and j.url ~ '^https://[^#]+$' and char_length(j.url) <= 2000
  on conflict do nothing;

-- As it was, and it lets go of the jobs that nobody will apply to anymore.
create or replace function public.discover_unread(key text)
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
  delete from public.job_unread u using public.jobs j where j.id = u.job_id and (j.is_applied or j.status not in ('new', 'ready', 'approved', 'needs'));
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

-- As it was, but after three tries a site with a problem gets seven more, one a day. By then the job is in the
-- panel with what its source had.
create or replace function public.discover_unread_read(key text, done jsonb)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  r jsonb;
  u public.job_unread;
  is_later boolean;
  added int := 0;
begin
  perform public.discover_check(key);
  for r in select x.value from jsonb_array_elements(done) x loop
    select x.* into u from public.job_unread x where x.id = (r ->> 'id')::bigint for update;
    continue when not found;
    is_later := coalesce((r ->> 'isLater')::boolean, false) and u.tries < 10;
    if is_later and (u.tries < 3 or u.job_id is not null) then
      update public.job_unread x set next_at = now() + case u.tries when 1 then interval '10 minutes' when 2 then interval '1 hour' else interval '1 day' end where x.id = u.id;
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
      if is_later then
        insert into public.job_unread (url, job_id, tries, next_at)
          select u.url, s.id, u.tries, now() + interval '1 day' from (select public.job_same(u.job ->> 'company', u.job) as id) s where s.id is not null
          on conflict do nothing;
      end if;
    end if;
  end loop;
  return added;
end;
$$;

-- As it was, but a studio doesn't wait a week for a post that's hard to read.
create or replace function public.discover_leads_next()
returns setof uuid
language sql
stable
set search_path = ''
as $$
  select l.job_id from public.job_leads l join public.jobs j on j.id = l.job_id, public.job_search s
  where l.next_at <= now() and j.reach in ('open', 'helps') and j.url is not null and not exists (select 1 from public.job_unread u where u.job_id = l.job_id and u.tries < 3)
    and s.is_on and s.rules <> '{}' and not public.job_is_quiet_at(public.job_local(now())::time) and (select count(*) from public.job_boards b where b.is_auto) < 300
  order by l.next_at, l.job_id limit 10;
$$;
