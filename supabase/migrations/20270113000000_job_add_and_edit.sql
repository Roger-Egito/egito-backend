-- A job that a person asks Claude to add is there right away, so its rating, CV, letter and answers are made for
-- it in the same go. Those still wait for a yes. The panel can ask for one from a link, a text or an image, and
-- a person or Claude can change what a job says. Why the Owner changed something is kept, for their Claude to
-- turn into rules, which only count once they approve them.

-- ── asking for a job ─────────────────────────────────────────────────────────────────

-- A request to add one job. It gets that job's id once it's there, and until then it can't change anything else:
-- what it reads is a stranger's text.
alter table public.claude_requests add column adds_job boolean not null default false,
  add constraint claude_requests_adds_job check (not adds_job or num_nonnulls(document_id, game, answer_id) = 0);
grant select (adds_job), insert (adds_job) on public.claude_requests to authenticated;

create or replace function public.claude_check_scope(r public.claude_requests, kind text, item text) returns void
language plpgsql stable set search_path = '' as $$
begin
  if r.adds_job and r.job_id is null then
    raise exception 'Nothing was changed. This request adds a job, so add that one first, with add_job and the id of this request.' using errcode = '42501';
  elsif r.answer_id is not null and (kind, item) is distinct from ('answer', r.answer_id::text) then
    raise exception 'Nothing was changed. This request is about one answer, and can only save that one: %. For anything else, the person has to ask for it.', r.answer_id using errcode = '42501';
  elsif r.job_id is not null and kind not in ('fit', 'context') and not (
    (kind = 'cv' and exists (select 1 from public.job_documents d where d.job_id = r.job_id and d.document_id::text = item))
    or (kind = 'answer' and exists (select 1 from public.job_answers a where a.job_id = r.job_id and a.id::text = item))) then
    raise exception 'Nothing was changed. A request about a job only changes that job''s own CV, letter, email and answers. To start from another CV, copy it: the copy is the job''s.' using errcode = '42501';
  end if;
end;
$$;

drop function public.claude_job_add(jsonb, text);
create function public.claude_job_add(job jsonb, why text default '', request uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  given jsonb := jsonb_strip_nulls(job);
  there public.jobs;
  r public.claude_requests;
  made uuid;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  if request is not null then
    r := public.claude_lock(request);
    if not r.adds_job then
      raise exception 'Nothing was added. This request isn''t for adding a job. If the person asks for one in this chat, leave the request out.' using errcode = '42501';
    elsif r.job_id is not null then
      raise exception 'Nothing was added. This request added its job already: % (id %). Go on with that one.', public.job_name(r.job_id), r.job_id using errcode = '55000';
    end if;
  end if;
  select * into there from public.jobs j where j.link = public.job_link(given ->> 'url') limit 1;
  if found then
    raise exception 'Nothing was added. That job is in the panel already: % at % (id %), now %.', there.title, there.company, there.id, there.status using errcode = '23505';
  end if;
  made := public.job_insert(given);
  update public.job_events e set details = e.details || jsonb_strip_nulls(jsonb_build_object('why', nullif(btrim(claude_job_add.why), ''))) where e.job_id = made and e.action = 'added';
  if request is not null then
    update public.claude_requests q set job_id = made, finished_at = null where q.id = r.id;
    perform public.job_log(made, 'asked', jsonb_build_object('request', r.id));
  end if;
  return jsonb_build_object('id', made, 'same', (
    select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'status', j.status)), '[]') from public.jobs j
    where j.id <> made and lower(btrim(j.company)) = lower(btrim(given ->> 'company')) and lower(btrim(j.title)) = lower(btrim(given ->> 'title'))));
end;
$$;

-- The ones that waited for a yes are there now, as whoever's Claude proposed them.
do $$
declare
  p public.job_proposals;
  made uuid;
begin
  for p in select * from public.job_proposals x where x.what = 'add' and x.decided_at is null order by x.updated_at loop
    select j.id into made from public.jobs j where j.link = public.job_link(p.data ->> 'url') limit 1;
    if made is null then
      made := public.job_insert(case when exists (select 1 from public.cv_categories c where lower(btrim(c.name)) = lower(btrim(p.data ->> 'type'))) then p.data else p.data - 'type' end);
      update public.jobs j set added_by = p.author, found_at = p.updated_at where j.id = made;
      update public.job_events e set made_by = p.author, through_claude = true where e.job_id = made and e.action = 'added';
    end if;
    update public.job_proposals x set decided_at = now(), is_approved = true, job_id = made where x.id = p.id;
  end loop;
end;
$$;
drop index public.job_proposals_url;

create or replace function public.claude_job_find(words text, many int default 20) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  wanted text := lower(btrim(words));
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  return jsonb_build_object('jobs', (
    select coalesce(jsonb_agg(to_jsonb(shown)), '[]') from (
      select j.id, j.company, j.title, j.location, j.url, j.status, j.is_applied, j.applied_at,
        (select p.data ->> 'status' from public.job_proposals p where p.job_id = j.id and p.what = 'status' and p.decided_at is null) as waiting
      from public.jobs j
      where not exists (select 1 from unnest(string_to_array(wanted, ' ')) w (word) where position(w.word in lower(j.company || ' ' || j.title || ' ' || coalesce(j.url, ''))) = 0)
      order by j.status_at desc limit least(many, 50)) shown));
end;
$$;

-- ── what a job says ──────────────────────────────────────────────────────────────────

alter table public.job_events drop constraint job_events_action_check;
alter table public.job_events add constraint job_events_action_check
  check (action in ('added', 'asked', 'fit', 'edited', 'attached', 'detached', 'moved', 'sent', 'helper', 'paid', 'discarded', 'done', 'note', 'person', 'changed'));

-- Why a person added, changed or asked to change a job, in their words. Only the Owner's teach their Claude
-- something, and only what it proposes from them, once they approve it. The panel shows them to whoever wrote them.
create table public.job_reasons (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete cascade,
  what text not null check (what in ('added', 'edited', 'asked')),
  -- {field: {"from", "to"}}, with long texts cut.
  changes jsonb not null default '{}' check (jsonb_typeof(changes) = 'object'),
  why text not null check (char_length(btrim(why)) between 1 and 2000),
  made_by uuid not null default auth.uid() references auth.users (id) on delete cascade,
  made_at timestamptz not null default now(),
  learned_at timestamptz
);
create index job_reasons_waiting on public.job_reasons (made_by, made_at) where learned_at is null;
alter table public.job_reasons enable row level security;
revoke all on public.job_reasons from anon, authenticated;

-- What `given` changes in a job, by field. What a job can't have, or a field that isn't in `allowed`, is refused.
create function public.job_changes(j public.jobs, given jsonb, allowed text[]) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  other text := (select k.name from jsonb_object_keys(given) k (name) where k.name <> all (allowed) limit 1);
  there public.jobs;
begin
  if other is not null then
    raise exception 'A job''s % can''t be changed here', other using errcode = '22023';
  end if;
  select x.* into there from public.jobs x where x.id <> j.id and x.link = public.job_link(nullif(btrim(given ->> 'url'), '')) limit 1;
  if found then
    raise exception 'Another job has that link already: % at %', there.title, there.company using errcode = '23505';
  end if;
  return (select coalesce(jsonb_object_agg(n.key, jsonb_build_object('from', o.value, 'to', n.value)), '{}')
    from jsonb_each(to_jsonb(jsonb_populate_record(j, given || case when given ? 'url' then jsonb_build_object('url', nullif(btrim(given ->> 'url'), '')) else '{}' end))) n
    join jsonb_each(to_jsonb(j)) o on o.key = n.key
    where given ? n.key and n.value is distinct from o.value);
end;
$$;

-- Makes the changes that job_changes() gave.
create function public.job_change(j public.jobs, changes jsonb) returns void
language plpgsql set search_path = '' as $$
declare
  n public.jobs := jsonb_populate_record(j, (select coalesce(jsonb_object_agg(c.key, c.value -> 'to'), '{}') from jsonb_each(changes) c));
begin
  if changes = '{}' then
    return;
  end if;
  update public.jobs x set company = btrim(n.company), title = btrim(n.title), url = n.url, location = n.location, is_remote = n.is_remote, description = n.description, pay = n.pay, posted_at = n.posted_at,
    source = n.source, reach = n.reach, category_id = n.category_id, fit = n.fit, fit_notes = n.fit_notes where x.id = j.id;
  perform public.job_log(j.id, 'changed', jsonb_build_object('fields', (select jsonb_agg(c.key order by c.key) from jsonb_each(changes) c)));
end;
$$;

create function public.job_keep_reason(job uuid, what text, changes jsonb, why text) returns void
language sql set search_path = '' as $$
  insert into public.job_reasons (job_id, what, changes, why)
    select job, what, (select coalesce(jsonb_object_agg(c.key, jsonb_build_object('from', left(c.value ->> 'from', 300), 'to', left(c.value ->> 'to', 300))), '{}') from jsonb_each(changes) c), btrim(why)
    where btrim(coalesce(why, '')) <> '';
$$;

-- A person changes what a job says. `seen` is what each of those fields said on their screen.
create function public.job_edit(job uuid, fields jsonb, seen jsonb, why text default '') returns void
language plpgsql security definer set search_path = '' as $$
declare
  j public.jobs := public.job_decide(job);
  changes jsonb := public.job_changes(j, fields, '{company,title,url,location,is_remote,description,pay,posted_at,source,reach,category_id,fit,fit_notes}');
begin
  if exists (select 1 from jsonb_object_keys(fields) k (name) where to_jsonb(j) -> k.name is distinct from seen -> k.name) then
    raise exception 'Someone changed this job meanwhile. Open it again first.' using errcode = '55000';
  end if;
  perform public.job_change(j, changes);
  perform public.job_keep_reason(j.id, 'edited', changes, why);
end;
$$;

-- A person adds a job by hand, with the same fields.
create function public.job_add(fields jsonb, why text default '') returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  there public.jobs;
  n public.jobs := jsonb_populate_record(null::public.jobs, fields);
  made uuid;
begin
  if public.is_connected_app() or not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  select * into there from public.jobs x where x.link = public.job_link(nullif(btrim(n.url), '')) limit 1;
  if found then
    raise exception '% at % is in the panel already, so change that one', there.title, there.company using errcode = '23505';
  end if;
  insert into public.jobs (lane, source, url, company, title, location, is_remote, description, pay, posted_at, reach, category_id, fit, fit_notes)
    values ('hand', coalesce(n.source, ''), nullif(btrim(n.url), ''), btrim(n.company), btrim(n.title), coalesce(n.location, ''), n.is_remote, coalesce(n.description, ''), coalesce(n.pay, ''), n.posted_at, n.reach, n.category_id, n.fit, coalesce(n.fit_notes, ''))
    returning id into made;
  perform public.job_keep_reason(made, 'added', '{}', why);
  return made;
end;
$$;

-- Asks Claude to change what a job says, and keeps what the person wrote as why. The request is about that job
-- while someone can still apply to it. A request about one that was sent can't be opened, so that one is free.
create function public.job_ask_edit(job uuid, instructions text, why text default '') returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  j public.jobs := public.job_decide(job);
  request uuid;
begin
  if public.claude_at_job(j.id) is not null then
    raise exception 'Claude is working on this job right now. Wait until it''s done.' using errcode = '55000';
  end if;
  insert into public.claude_requests (job_id, instructions) values (case when not j.is_applied then j.id end, btrim(job_ask_edit.instructions)) returning id into request;
  perform public.job_keep_reason(j.id, 'asked', '{}', why);
  return request;
end;
$$;

-- ── Claude changing it ───────────────────────────────────────────────────────────────

alter table public.job_proposals drop constraint job_proposals_what_check;
-- "add" is only in the ones from before, which are all decided.
alter table public.job_proposals add constraint job_proposals_what_check check (what in ('add', 'status', 'fit', 'message', 'edit')),
  add constraint job_proposals_add_is_over check (what <> 'add' or decided_at is not null);

-- Proposes it, on top of what waits already. Its data is {field: {"from", "to"}}.
create function public.claude_job_edit(job uuid, fields jsonb, why text default '') returns text
language plpgsql security definer set search_path = '' as $$
declare
  j public.jobs := public.job_lock(job);
  given jsonb := fields - 'type' || case when fields ? 'type' then jsonb_build_object('category_id', public.claude_details(jsonb_build_object('category', fields ->> 'type')) -> 'category') else '{}' end;
  waiting jsonb := coalesce((select jsonb_object_agg(c.key, c.value -> 'to') from public.job_proposals p cross join lateral jsonb_each(p.data) c where p.job_id = j.id and p.what = 'edit' and p.decided_at is null), '{}');
  changes jsonb := public.job_changes(j, waiting || given, '{company,title,url,location,is_remote,description,pay,posted_at,source,category_id}');
begin
  if changes = '{}' then
    raise exception 'Nothing was proposed, because the job says that already' using errcode = '22023';
  end if;
  -- Made and taken back at once, so what a job can't have is refused now and not when it's approved.
  begin
    perform public.job_change(j, changes);
    raise exception using errcode = 'CLAUT';
  exception when sqlstate 'CLAUT' then
    null;
  end;
  insert into public.job_proposals as p (what, job_id, seen, data, why) values ('edit', j.id, j.status, changes, coalesce(claude_job_edit.why, ''))
    on conflict (job_id, what) where decided_at is null and job_id is not null
    do update set seen = excluded.seen, data = excluded.data, why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  return public.job_name(j.id);
end;
$$;

create or replace function public.job_approve(proposal uuid, expected int) returns void
language plpgsql security definer set search_path = '' as $$
declare
  p public.job_proposals := public.job_proposal(proposal, expected);
  j public.jobs := public.job_lock(p.job_id);
  kind jsonb;
begin
  if p.what = 'fit' then
    kind := public.claude_details(case when p.data ->> 'category' is null then '{}' else jsonb_build_object('category', p.data ->> 'category') end);
    update public.jobs x set fit = (p.data ->> 'fit')::int, fit_notes = p.data ->> 'fit_notes', reach = coalesce(p.data ->> 'reach', x.reach), category_id = coalesce((kind ->> 'category')::uuid, x.category_id),
      blockers = coalesce(p.data -> 'blockers', x.blockers)
      where x.id = j.id;
    perform public.job_log(j.id, 'fit', jsonb_strip_nulls(jsonb_build_object('fit', p.data -> 'fit', 'reach', p.data -> 'reach')));
  elsif p.what = 'edit' then
    if exists (select 1 from jsonb_each(p.data) c where to_jsonb(j) -> c.key is distinct from c.value -> 'from') then
      raise exception 'Someone changed this job since Claude proposed this. Discard it, or change the job by hand.' using errcode = '55000';
    end if;
    perform public.job_change(j, p.data);
  elsif p.what = 'message' then
    if p.data ? 'follow_up' then
      if j.status <> 'waiting' then
        raise exception 'This job doesn''t wait for an answer anymore, so there''s nobody to follow up with. Discard this.' using errcode = '55000';
      end if;
      update public.jobs x set follow_up = p.data ->> 'follow_up' where x.id = j.id;
    end if;
    update public.job_people o set note = p.data -> 'notes' ->> o.id::text where o.job_id = j.id and p.data -> 'notes' ? o.id::text;
  elsif j.status <> p.seen then
    raise exception 'Someone moved this job since Claude proposed this. Discard it, or move the job by hand.' using errcode = '55000';
  elsif p.data ->> 'status' = 'applied' then
    perform public.job_send(j.id, sent_at => coalesce(least((p.data ->> 'sent_on')::date + interval '12 hours', now()), now()));
  else
    perform public.job_set_status(j.id, p.data ->> 'status', p.seen, coalesce(p.data ->> 'note', ''));
  end if;
  update public.job_proposals x set decided_at = now(), decided_by = (select auth.uid()), is_approved = true where x.id = p.id;
end;
$$;

-- ── learning from why ────────────────────────────────────────────────────────────────

-- The Owner's own reasons that their Claude didn't look at yet, the oldest first. Empty for anyone else.
create function public.claude_reasons() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'company', x.company, 'title', x.title, 'what', x.what, 'changes', x.changes, 'why', x.why) order by x.made_at, x.id), '[]') from (
    select s.*, j.company, j.title from public.job_reasons s join public.jobs j on j.id = s.job_id
    where public.portfolio_my_role() = 'owner' and s.made_by = (select auth.uid()) and s.learned_at is null order by s.made_at, s.id limit 30) x;
$$;
create function public.claude_reasons_learned(ids uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.claude_check_owner();
  update public.job_reasons s set learned_at = now() where s.id = any (ids) and s.made_by = (select auth.uid()) and s.learned_at is null;
end;
$$;

-- ── opening the request ──────────────────────────────────────────────────────────────

alter function public.claude_open(uuid) rename to claude_open_texts;
create function public.claude_open(request uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  opened jsonb := public.claude_open_texts(request);
  adds boolean := (select r.adds_job and r.job_id is null from public.claude_requests r where r.id = request);
begin
  if adds then
    -- What it reads is a stranger's text, so what this Claude starts by itself right after needs a yes.
    insert into public.job_readers (user_id) values ((select auth.uid())) on conflict (user_id) do update set read_at = now();
  end if;
  return opened || jsonb_build_object('adds_job', adds);
end;
$$;

create or replace function public.check_connected_app() returns void
language plpgsql stable set search_path = '' as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|begin|ask_ok|jobs|start|past_answers|sources|texts|media|media_delete|background|picture|view|pdf|pdf_ask|job_find|job_add|job_edit|job_status|fit|unrated|rate_jobs|answers|save_answers|application|say|to_learn|drafts|learned|lessons|reasons|reasons_learned))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;

-- As it was, and it says what became of the job itself: that it was added, and what waits for a yes about it.
create or replace function public.claude_finish(request uuid, summary text, outcome text default 'done') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
  j public.jobs;
begin
  -- Only what was there when it was read. Nothing was looked at when Claude couldn't do it.
  if claude_finish.outcome in ('done', 'partly') then
    update public.job_hand_edits h set checked_at = now() where h.made_at <= r.opened_at and h.id in (select u.id from public.claude_unchecked(r.id) u);
  end if;
  update public.claude_requests q
    set finished_at = now(), summary = claude_finish.summary, outcome = claude_finish.outcome, replied_at = null,
        opened = null, opened_at = null,
        left_to_do = case claude_finish.outcome when 'done' then null else q.left_to_do end
    where q.id = r.id;
  -- What it read and left alone, since what it saved after that is in its actions.
  insert into public.claude_messages (request_id, author, outcome, body, had) values (r.id, r.asked_by, claude_finish.outcome, claude_finish.summary, (
    select jsonb_object_agg(o.key, o.value) from jsonb_each(r.opened) o
    where not exists (select 1 from public.claude_actions a where a.kind || '/' || a.item = o.key and a.made_at >= r.opened_at)));
  select * into j from public.jobs x where x.id = r.job_id;
  if j.status = 'new' and r.answer_id is null and claude_finish.outcome in ('done', 'partly') and public.job_is_drafted(j.id) then
    insert into public.job_proposals as p (what, job_id, seen, data, why) values ('status', j.id, j.status, '{"status": "ready"}', 'Its drafts are done.')
      on conflict (job_id, what) where decided_at is null and job_id is not null
      do update set seen = excluded.seen, data = excluded.data, why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  end if;
  return jsonb_build_object('done', public.claude_done(r.id), 'proposed', public.claude_proposed(r.id), 'is_for_job', r.job_id is not null,
    'job', (select jsonb_build_object('id', j.id, 'name', public.job_name(j.id), 'is_new', r.adds_job, 'waiting', (
      select coalesce(jsonb_agg(p.what order by p.what), '[]') from public.job_proposals p
      where p.job_id = j.id and p.what in ('fit', 'edit') and p.author = r.asked_by and p.decided_at is null and p.updated_at >= r.asked_at)) where j.id is not null));
end;
$$;

-- As it was, but a job that was only added needs nothing from anyone: it's in the list, and what Claude said is in its window.
create or replace function public.job_reviews() returns uuid[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(j.id order by j.status_at desc, j.id), '{}') from public.jobs j
  where not j.is_applied and j.status not in ('skipped', 'expired') and (
    exists (select 1 from public.claude_requests r where r.job_id = j.id and r.settled_at is null and (r.saves > 0
      or (r.asked_by = (select auth.uid()) and r.finished_at is not null and not (r.adds_job and r.outcome = 'done')
        and not exists (select 1 from public.claude_dismissed d where d.request_id = r.id and d.user_id = r.asked_by and d.dismissed_at >= r.finished_at))))
    or exists (select 1 from public.job_proposals p where p.job_id = j.id and p.decided_at is null and p.what = 'status' and p.data ->> 'status' = 'ready'));
$$;

revoke execute on function
  public.claude_job_add(jsonb, text, uuid), public.job_changes(public.jobs, jsonb, text[]), public.job_change(public.jobs, jsonb), public.job_keep_reason(uuid, text, jsonb, text),
  public.job_edit(uuid, jsonb, jsonb, text), public.job_add(jsonb, text), public.job_ask_edit(uuid, text, text), public.claude_job_edit(uuid, jsonb, text), public.claude_reasons(), public.claude_reasons_learned(uuid[]),
  public.claude_open_texts(uuid), public.claude_open(uuid)
  from public, anon, authenticated;
grant execute on function
  public.claude_job_add(jsonb, text, uuid), public.job_edit(uuid, jsonb, jsonb, text), public.job_add(jsonb, text), public.job_ask_edit(uuid, text, text), public.claude_job_edit(uuid, jsonb, text),
  public.claude_reasons(), public.claude_reasons_learned(uuid[]), public.claude_open(uuid)
  to authenticated;
