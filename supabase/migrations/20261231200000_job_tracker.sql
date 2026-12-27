-- What happens to an application after it's sent: what to do next and when, what happened, who to write to
-- there, and the ones from before the panel. It's all about the same jobs as before, so there's no second
-- list of them.

-- What to do next ----------------------------------------------------------------------------------------

alter table public.jobs
  -- The time, when it has one, like an interview's. `next_on` is that day where whoever set it lives.
  add column next_at timestamptz,
  -- What to write to them when they don't answer. A person sends it, and it goes away with the wait.
  add column follow_up text not null default '' check (char_length(follow_up) <= 4000);
comment on column public.jobs.next_on is 'With no next_step, it''s the day someone picked for what the status asks for by itself, like following up.';
-- Only through the functions below, since what was planned goes in the history once it's done.
revoke update (next_step, next_on) on public.jobs from authenticated;
grant update (follow_up) on public.jobs to authenticated;

-- How long to wait for an answer before writing again.
alter table public.job_search add column follow_up_days int not null default 14 check (follow_up_days between 1 and 90);
grant update (follow_up_days) on public.job_search to authenticated;
create trigger job_search_follow_up_announce after update of follow_up_days on public.job_search for each statement execute function public.portfolio_announce('jobs');

alter table public.job_events drop constraint job_events_action_check;
alter table public.job_events add constraint job_events_action_check
  check (action in ('added', 'asked', 'fit', 'edited', 'attached', 'detached', 'moved', 'sent', 'helper', 'paid', 'discarded', 'done', 'note', 'person'));

-- What taking a step back needs to know.
create function public.job_before(j public.jobs)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('status_at', j.status_at, 'status_note', j.status_note, 'next_step', j.next_step, 'next_on', j.next_on, 'next_at', j.next_at, 'follow_up', j.follow_up);
$$;

-- As it was, and what was planned goes when it's over. A day alone was for what the status before asked for.
create or replace function public.job_move(j public.jobs, status text, note text default '')
returns void
language plpgsql
set search_path = ''
as $$
declare
  closed constant text[] := '{finished,rejected,expired,skipped}';
  is_over boolean := status = 'hired' or status = any (closed);
begin
  update public.jobs x set status = job_move.status, status_at = now(), status_note = btrim(coalesce(note, '')),
    next_step = case when is_over then '' else x.next_step end, next_on = case when is_over or x.next_step = '' then null else x.next_on end,
    next_at = case when is_over or x.next_step = '' then null else x.next_at end, follow_up = case when job_move.status = 'waiting' then x.follow_up else '' end
    where x.id = j.id;
  perform public.job_log(j.id, 'moved', jsonb_strip_nulls(jsonb_build_object('from', j.status, 'to', status, 'note', nullif(btrim(note), ''), 'before', public.job_before(j))));
  update public.cv_documents d set status = case when job_move.status = any (closed) then 'archived' else 'active' end
    where (job_move.status = any (closed)) <> (j.status = any (closed)) and d.id in (select x.document_id from public.job_documents x where x.job_id = j.id);
  if status = any (closed) then
    perform public.job_settle(j.id);
    update public.job_proposals p set decided_at = now(), decided_by = (select auth.uid()), is_approved = false where p.job_id = j.id and p.what in ('status', 'message') and p.decided_at is null;
  end if;
end;
$$;

-- As it was, and the time of what was planned before goes too.
create or replace function public.job_send(job uuid, documents jsonb default '{}', answers jsonb default '{}', sent_at timestamptz default now())
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_decide(job);
  doc record;
begin
  if j.is_applied then
    raise exception 'This was marked as sent already%', coalesce(' by ' || nullif((select m.display_name from public.portfolio_members m where m.user_id = j.applied_by), ''), '') using errcode = '55000';
  elsif sent_at > now() + interval '5 minutes' then
    raise exception 'It can''t have been sent in the future' using errcode = '22023';
  end if;
  perform public.job_check_seen(j, documents, answers);
  for doc in select * from jsonb_each_text(documents) loop
    perform public.cv_freeze(doc.key::uuid, doc.value::int, j.company);
  end loop;
  update public.job_answers a set is_sent = true where a.job_id = job and answers ? a.id::text;
  perform public.job_helped(job);
  perform public.job_settle(job);
  update public.jobs x set is_applied = true, applied_at = job_send.sent_at, applied_by = (select auth.uid()), status = 'waiting', status_at = now(), status_note = '', next_step = '', next_on = null, next_at = null where x.id = job;
  -- One that was given up on had its documents archived.
  update public.cv_documents d set status = 'active' where d.status = 'archived' and d.id in (select x.document_id from public.job_documents x where x.job_id = job);
  perform public.job_log(job, 'sent', jsonb_build_object('from', j.status, 'at', sent_at, 'documents', (select count(*) from jsonb_object_keys(documents)), 'answers', (select count(*) from jsonb_object_keys(answers))));
end;
$$;

-- What to do next and on which day. A day without words is for what the status asks for by itself, and
-- neither takes away what was planned.
create function public.job_plan(job uuid, step text, on_day date, at_time timestamptz default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_decide(job);
begin
  if btrim(step) <> '' and on_day is null then
    raise exception 'Say on which day' using errcode = '22023';
  end if;
  update public.jobs x set next_step = btrim(step), next_on = on_day, next_at = case when btrim(step) <> '' then at_time end where x.id = j.id;
end;
$$;

-- It's done, so it goes in the history.
create function public.job_done(job uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_decide(job);
begin
  if j.next_step = '' then
    raise exception 'Someone did this already, or planned something else' using errcode = '55000';
  end if;
  update public.jobs x set next_step = '', next_on = null, next_at = null where x.id = j.id;
  perform public.job_log(j.id, 'done', jsonb_build_object('step', j.next_step, 'before', public.job_before(j)));
end;
$$;

-- What a person writes down in the history.
create function public.job_note(job uuid, words text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_decide(job);
  if char_length(btrim(coalesce(words, ''))) not between 1 and 1000 then
    raise exception 'A note has from 1 to 1000 characters' using errcode = '22023';
  end if;
  perform public.job_log(job, 'note', jsonb_build_object('text', btrim(words)));
  -- Nothing else of the job changes, so nothing else says so.
  perform realtime.send('{}', 'jobs', 'posts', true);
end;
$$;

-- Takes back the last thing someone did to a job, right after they did it: a move, a step that was done or a
-- note. It leaves the history too. That an application was sent isn't taken back, since it's locked by then.
create function public.job_undo(job uuid, what text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_decide(job);
  last public.job_events;
  was jsonb;
begin
  select * into last from public.job_events e where e.job_id = job order by e.id desc limit 1;
  if what not in ('moved', 'done', 'note') or (last.action, last.made_by, last.through_claude) is distinct from (what, (select auth.uid()), false) or last.made_at < now() - interval '10 minutes' then
    raise exception 'Something else happened to this job since, so this can''t be taken back' using errcode = '55000';
  end if;
  was := last.details -> 'before';
  if what = 'moved' then
    perform public.job_move(j, last.details ->> 'from');
    -- What closing it settled in the same moment.
    update public.job_proposals p set decided_at = null, decided_by = null, is_approved = null where p.job_id = job and p.decided_at = last.made_at and not p.is_approved;
    update public.claude_requests r set settled_at = null where r.job_id = job and r.settled_at = last.made_at;
  end if;
  if what <> 'note' then
    update public.jobs x set status_at = (was ->> 'status_at')::timestamptz, status_note = was ->> 'status_note', next_step = was ->> 'next_step', next_on = (was ->> 'next_on')::date,
      next_at = (was ->> 'next_at')::timestamptz, follow_up = was ->> 'follow_up' where x.id = job;
  end if;
  delete from public.job_events e where e.job_id = job and e.id >= last.id;
  perform realtime.send('{}', 'jobs', 'posts', true);
end;
$$;

-- Who to write to -----------------------------------------------------------------------------------------

-- Whoever posted the job, and the ones a person adds, who can have no address.
alter table public.job_people
  drop constraint job_people_pkey,
  alter column job_id set not null,
  alter column url drop not null,
  add column id uuid primary key default gen_random_uuid(),
  add constraint job_people_once unique (job_id, url),
  add constraint job_people_name check (char_length(btrim(name)) between 1 and 120),
  add constraint job_people_role check (char_length(role) <= 200),
  add column state text not null default 'todo' check (state in ('todo', 'written', 'answered')),
  add column state_at timestamptz,
  -- What to write to them. It goes away with nothing: it's also what was written.
  add column note text not null default '' check (char_length(note) <= 2000),
  -- Goes up with every change, so nobody saves over one they haven't seen.
  add column version int not null default 1;
-- All of it on insert, so removing someone can be undone.
grant insert (id, job_id, url, name, role, state, state_at, note), update (url, name, role, state, note), delete on public.job_people to authenticated;
create policy "admins add people" on public.job_people for insert to authenticated with check ((select public.cv_can_use()));
create policy "admins change people" on public.job_people for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));
create policy "admins remove people" on public.job_people for delete to authenticated using ((select public.cv_can_use()));

create function public.job_person_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  steps constant text[] := array['todo', 'written', 'answered'];
begin
  new.version := old.version + 1;
  if array_position(steps, new.state) > array_position(steps, old.state) then
    new.state_at := now();
    perform public.job_log(new.job_id, 'person', jsonb_build_object('person', new.id, 'name', new.name, 'state', new.state));
  elsif new.state <> old.state then
    -- A step back is because it didn't happen, so the history doesn't say it did.
    delete from public.job_events e where e.job_id = new.job_id and e.action = 'person' and e.details->>'person' = new.id::text
      and array_position(steps, e.details->>'state') > array_position(steps, new.state);
    new.state_at := (select max(e.made_at) from public.job_events e where e.job_id = new.job_id and e.action = 'person' and e.details->>'person' = new.id::text);
  end if;
  return new;
end;
$$;
create trigger job_person_changed before update on public.job_people for each row execute function public.job_person_changed();
create trigger job_people_announce after insert or delete or update on public.job_people for each statement execute function public.portfolio_announce('jobs');

-- The list ------------------------------------------------------------------------------------------------

-- As it was, with what's next, and who helped, as far as whoever reads it may know.
create or replace view public.job_facts with (security_invoker = on) as
  select j.id, j.company, j.title, j.url, j.location, j.pay, j.found_at, j.posted_at, j.reach, j.reach_why, j.blockers, j.status, j.status_at, j.status_note, j.is_applied, j.applied_at, j.applied_by,
    c.name as category, b.field,
    coalesce((select jsonb_agg(jsonb_build_object('via', f.via, 'url', f.url, 'at', f.found_at) order by f.found_at, f.via) from public.job_finds f where f.job_id = j.id), '[]') as finds,
    r.made_by as rejected_by,
    coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'role', p.role, 'url', p.url, 'state', p.state, 'state_at', p.state_at, 'note', p.note, 'version', p.version) order by p.name, p.url, p.id)
      from public.job_people p where p.job_id = j.id), '[]') as people,
    j.edited_at, j.fit, j.fit_notes, j.is_favorite, b.system, j.is_remote,
    j.next_step, j.next_on, j.next_at, j.follow_up,
    coalesce((select jsonb_agg(h.user_id order by h.helped_at, h.user_id) from public.job_helpers h where h.job_id = j.id and h.removed_at is null), '[]') as helpers
  from public.jobs j
  left join public.cv_categories c on c.id = j.category_id
  left join public.job_boards b on b.id = j.board_id
  left join lateral (select e.made_by from public.job_events e where j.status = 'skipped' and e.job_id = j.id and e.action = 'moved' and e.details ->> 'to' = 'skipped' order by e.id desc limit 1) r on true;

-- As it was, with what each one did.
drop function public.job_payments();
create function public.job_payments()
returns table (job_id uuid, user_id uuid, company text, title text, applied_at timestamptz, is_owed boolean, paid_at timestamptz, has_sent boolean, has_edited boolean)
language sql
stable
set search_path = ''
as $$
  select h.job_id, h.user_id, j.company, j.title, j.applied_at, h.paid_at is null, h.paid_at, j.applied_by is not distinct from h.user_id,
    exists (select 1 from public.job_events e where e.job_id = h.job_id and e.made_by = h.user_id and e.action in ('edited', 'attached'))
  from public.job_helpers h join public.jobs j on j.id = h.job_id
  where h.removed_at is null and (h.paid_at is not null or j.is_applied or h.by_hand)
  order by h.paid_at is null desc, j.applied_at desc nulls last;
$$;

-- The ones from outside the panel ---------------------------------------------------------------------------

-- An application that someone sent without the panel, at the stage it's in now. `sent_on` can be null, when they don't know.
create function public.job_add_sent(data jsonb, status text, sent_on date)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  there public.jobs;
  made uuid;
begin
  if public.is_connected_app() or not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  select * into there from public.jobs j where j.url = data ->> 'url';
  if found then
    raise exception '% at % is in the panel already, so change that one', there.title, there.company using errcode = '23505';
  end if;
  made := public.job_insert(data);
  perform public.job_send(made, sent_at => case when sent_on is not null then least(sent_on + interval '12 hours', now()) end);
  if status <> 'waiting' then
    perform public.job_set_status(made, status, 'waiting');
  end if;
  return made;
end;
$$;

-- As it was, unless something that changes many rows says it will tell by itself, once.
create or replace function public.portfolio_announce()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(current_setting('portfolio.is_quiet', true), '') <> 'yes' then
    perform realtime.send('{}', tg_argv[0], 'posts', true);
  end if;
  return null;
end;
$$;

-- The rows of the old spreadsheet, as the Owner picked them, all or none. Each has company, title and status,
-- and can have: url, description, posted_on, blockers, is_sent, sent_on, is_mine (the Owner sent it), note,
-- helper and is_paid, and `job` for one that's here already and wasn't sent.
create function public.job_import(rows jsonb)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  given jsonb;
  j public.jobs;
  job uuid;
begin
  perform public.job_check_owner();
  if jsonb_typeof(rows) is distinct from 'array' or jsonb_array_length(rows) not between 1 and 500 then
    raise exception 'From 1 to 500 rows at a time' using errcode = '22023';
  end if;
  perform set_config('portfolio.is_quiet', 'yes', true);
  for given in select x.value from jsonb_array_elements(rows) with ordinality x (value, place) order by x.place loop
    job := (given ->> 'job')::uuid;
    if job is null then
      insert into public.jobs (lane, source, url, company, title, description, posted_at, blockers)
        values ('import', 'Spreadsheet', given ->> 'url', btrim(given ->> 'company'), btrim(given ->> 'title'), coalesce(given ->> 'description', ''), (given ->> 'posted_on')::date, public.job_obstacles(coalesce(given -> 'blockers', '[]')))
        returning id into job;
    elsif (select x.is_applied from public.jobs x where x.id = job) is distinct from false then
      raise exception 'Nothing was imported. % at % changed in the panel meanwhile, so pick the file again.', given ->> 'title', given ->> 'company' using errcode = '55000';
    end if;
    if (given ->> 'is_sent')::boolean then
      perform public.job_send(job, sent_at => case when given ->> 'sent_on' is not null then least((given ->> 'sent_on')::date + interval '12 hours', now()) end);
      if not coalesce((given ->> 'is_mine')::boolean, false) then
        -- The sheet doesn't say who did.
        update public.jobs x set applied_by = null where x.id = job;
        update public.job_events e set details = e.details || '{"is_by_unknown": true}' where e.job_id = job and e.action = 'sent';
      end if;
    end if;
    select * into j from public.jobs x where x.id = job;
    if j.status <> given ->> 'status' then
      perform public.job_move(j, given ->> 'status', coalesce(given ->> 'reason', ''));
    end if;
    if btrim(coalesce(given ->> 'note', '')) <> '' then
      perform public.job_log(job, 'note', jsonb_build_object('text', btrim(given ->> 'note')));
    end if;
    if given ->> 'helper' is not null then
      perform public.job_set_helper(job, (given ->> 'helper')::uuid, true);
      if (given ->> 'is_paid')::boolean then
        perform public.job_set_paid(array[job], (given ->> 'helper')::uuid, true);
      end if;
    end if;
  end loop;
  perform set_config('portfolio.is_quiet', '', true);
  perform realtime.send('{}', 'jobs', 'posts', true);
  return jsonb_array_length(rows);
end;
$$;

-- What Claude writes for them --------------------------------------------------------------------------------

-- One proposal for each job: `follow_up`, and `notes` by the person's id. Nothing of it is ever sent from here.
alter table public.job_proposals drop constraint job_proposals_what_check;
alter table public.job_proposals add constraint job_proposals_what_check check (what in ('add', 'status', 'fit', 'message'));

-- An application as Claude reads it, to write to someone about it.
create function public.claude_application(job uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_lock(job);
begin
  -- Its post is a stranger's text, so what this Claude starts right after needs a yes.
  insert into public.job_readers (user_id) values ((select auth.uid())) on conflict (user_id) do update set read_at = now();
  return jsonb_build_object(
    'company', j.company, 'title', j.title, 'location', j.location, 'url', j.url, 'description', j.description, 'status', j.status, 'is_applied', j.is_applied, 'applied_at', j.applied_at, 'follow_up', j.follow_up,
    'people', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'role', p.role, 'url', p.url, 'state', p.state, 'state_at', p.state_at, 'note', p.note) order by p.name, p.url, p.id), '[]') from public.job_people p where p.job_id = j.id),
    'history', (select coalesce(jsonb_agg(jsonb_build_object('at', e.made_at, 'action', e.action, 'details', e.details - 'before') order by e.id), '[]')
      from public.job_events e where e.job_id = j.id and e.private_to is null and e.action in ('sent', 'moved', 'done', 'note', 'person')),
    'documents', (select coalesce(jsonb_agg(jsonb_build_object('slot', d.slot, 'content', c.content) order by d.slot), '[]') from public.job_documents d join public.cv_documents c on c.id = d.document_id where d.job_id = j.id),
    'answers', (select coalesce(jsonb_agg(jsonb_build_object('question', a.question, 'answer', a.answer) order by a.place, a.id), '[]') from public.job_answers a where a.job_id = j.id and btrim(a.answer) <> ''),
    'waiting', (select p.data from public.job_proposals p where p.job_id = j.id and p.what = 'message' and p.decided_at is null));
end;
$$;

-- Proposes what to write. What's given goes in place of the same one that waits, and the rest of it stays.
create function public.claude_say(job uuid, follow_up text default null, notes jsonb default null, why text default '')
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_lock(job);
  given jsonb := jsonb_strip_nulls(jsonb_build_object('follow_up', nullif(btrim(follow_up), ''), 'notes', nullif(coalesce(notes, '{}'), '{}')));
begin
  if given = '{}' then
    raise exception 'Nothing was saved. Give a follow_up, a note for someone, or both.' using errcode = '22023';
  elsif given ? 'follow_up' and j.status <> 'waiting' then
    raise exception 'Nothing was saved. % at % doesn''t wait for an answer: its status is %. So there''s nobody to follow up with.', j.title, j.company, j.status using errcode = '55000';
  elsif char_length(given ->> 'follow_up') > 4000 or exists (select 1 from jsonb_each_text(given -> 'notes') n where char_length(btrim(n.value)) not between 1 and 2000) then
    raise exception 'Nothing was saved. A follow-up has up to 4000 characters, and a note from 1 to 2000.' using errcode = '22023';
  elsif exists (select 1 from jsonb_object_keys(given -> 'notes') n (id) where not exists (select 1 from public.job_people p where p.job_id = j.id and p.id::text = n.id)) then
    raise exception 'Nothing was saved. One of the notes is for someone who isn''t on this job. open_application has the ids of the ones who are.' using errcode = '22023';
  end if;
  insert into public.job_proposals as p (what, job_id, seen, data, why) values ('message', j.id, j.status, given, coalesce(claude_say.why, ''))
    on conflict (job_id, what) where decided_at is null and job_id is not null
    do update set seen = excluded.seen, data = p.data || excluded.data || case when p.data ? 'notes' or excluded.data ? 'notes' then jsonb_build_object('notes', coalesce(p.data -> 'notes', '{}') || coalesce(excluded.data -> 'notes', '{}')) else '{}' end,
      why = excluded.why, revision = p.revision + 1, author = excluded.author, updated_at = now();
  return public.job_name(j.id);
end;
$$;

-- As it was, and a message goes where a person copies it from.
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
  end if;
  update public.job_proposals x set decided_at = now(), decided_by = (select auth.uid()), is_approved = true, job_id = p.job_id where x.id = p.id;
end;
$$;

-- As it was, with the two new ones.
create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|begin|ask_ok|jobs|start|past_answers|sources|texts|media|media_delete|background|picture|view|pdf|pdf_ask|job_find|job_add|job_status|fit|unrated|rate_jobs|save_answers|application|say))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;

revoke execute on function
  public.job_before(public.jobs), public.job_plan(uuid, text, date, timestamptz), public.job_done(uuid), public.job_note(uuid, text), public.job_undo(uuid, text), public.job_person_changed(), public.job_payments(),
  public.job_add_sent(jsonb, text, date), public.job_import(jsonb), public.claude_application(uuid), public.claude_say(uuid, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function
  public.job_plan(uuid, text, date, timestamptz), public.job_done(uuid), public.job_note(uuid, text), public.job_undo(uuid, text), public.job_payments(),
  public.job_add_sent(jsonb, text, date), public.job_import(jsonb), public.claude_application(uuid), public.claude_say(uuid, text, jsonb, text)
  to authenticated;
