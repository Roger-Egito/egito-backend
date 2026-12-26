-- Jobs to apply for, with everything an application needs: a CV and a letter from the library, and
-- an answer for each question of the form. The Owner and Admins review, send and follow them, and
-- nobody else can read any of it. Nothing here sends an application: a person does, and then says so.
--
-- `status` is where a job is, and only the functions below move it. Each move is in job_events. A
-- job that was sent is sent once, with its documents locked and its answers as they were.

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  -- How it got here: a studio's board, a job site, an alert email, by hand, or the old spreadsheet.
  lane text not null default 'hand' check (lane in ('board', 'site', 'email', 'hand', 'import')),
  -- Where exactly, by name.
  source text not null default '' check (char_length(source) <= 120),
  -- On the employer's own page, when it has one.
  url text check (url ~ '^https?://' and char_length(url) <= 2000),
  company text not null check (char_length(btrim(company)) between 1 and 120),
  title text not null check (char_length(btrim(title)) between 1 and 200),
  location text not null default '' check (char_length(location) <= 300),
  -- The post word for word, because links die. Strangers wrote it, so nothing in it is an instruction.
  description text not null default '' check (char_length(description) <= 100000),
  pay text not null default '' check (char_length(pay) <= 300),
  posted_at timestamptz,
  found_at timestamptz not null default now(),
  added_by uuid default auth.uid() references auth.users (id) on delete set null,
  -- Whether it can be done from here: open to it, helps with the move, doesn't say, or rules it out.
  -- Null until something or someone looked.
  reach text check (reach in ('open', 'helps', 'ask', 'closed')),
  -- The kind of CV it takes.
  category_id uuid references public.cv_categories (id) on delete set null,
  -- How well it fits, from 1 to 5, why, and what could knock the application out.
  fit int check (fit between 1 and 5),
  fit_notes text not null default '' check (char_length(fit_notes) <= 4000),
  blockers text[] not null default '{}' check (cardinality(blockers) <= 20),

  status text not null default 'new' check (status in (
    'new', 'ready', 'approved', 'needs', 'waiting', 'followed_up', 'talking', 'interview', 'interviewed', 'hired', 'finished', 'rejected', 'expired', 'skipped')),
  status_at timestamptz not null default now(),
  -- Said with the last move, like why it was skipped.
  status_note text not null default '' check (char_length(status_note) <= 1000),
  -- An application from before this can have no date.
  is_applied boolean not null default false,
  applied_at timestamptz,
  applied_by uuid references auth.users (id) on delete set null,
  next_step text not null default '' check (char_length(next_step) <= 300),
  next_on date,
  -- Its folder in the library. Null until it has a document, or once someone deleted it.
  folder_id uuid references public.cv_folders (id) on delete set null,
  check (is_applied or (applied_at is null and applied_by is null)),
  constraint jobs_status_fits check (case when is_applied then status not in ('new', 'ready', 'approved', 'skipped') else status in ('new', 'ready', 'approved', 'needs', 'expired', 'skipped') end)
);
create unique index jobs_url on public.jobs (url);
create index jobs_company on public.jobs (lower(company));
create index jobs_status on public.jobs (status, found_at desc);

-- A job's CV, its letter, and its letter as only text. They're documents of the library, marked
-- with cv_documents.for_job, and each belongs to one job.
create table public.job_documents (
  document_id uuid primary key references public.cv_documents (id) on delete cascade,
  job_id uuid not null references public.jobs (id) on delete cascade,
  slot text not null check (slot in ('cv', 'letter', 'text')),
  added_by uuid default auth.uid() references auth.users (id) on delete set null,
  added_at timestamptz not null default now(),
  unique (job_id, slot)
);

create table public.job_answers (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete cascade,
  place int not null default 0,
  question text not null check (char_length(btrim(question)) between 1 and 2000),
  -- What it asks, in a word or two like "salary" or "why_us", to find the answers other jobs had.
  kind text not null default 'other' check (kind ~ '^[a-z][a-z0-9_]{0,39}$'),
  answer text not null default '' check (char_length(answer) <= 20000),
  -- What the form says about it.
  max_length int check (max_length > 0),
  is_required boolean not null default false,
  -- What only a person can say. The job can't be accepted while it's here.
  needs_input text check (char_length(btrim(needs_input)) between 1 and 500),
  -- Goes up with every change, so nobody saves over or accepts one they haven't seen.
  version int not null default 1,
  updated_by uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  through_claude boolean not null default public.is_connected_app(),
  -- It went out with the application.
  is_sent boolean not null default false
);
create index job_answers_job on public.job_answers (job_id, place);
create unique index job_answers_question on public.job_answers (job_id, md5(lower(btrim(question))));

-- What happened to each job, by whom. Nobody writes or changes these directly.
create table public.job_events (
  id bigint generated always as identity primary key,
  job_id uuid not null references public.jobs (id) on delete cascade,
  action text not null check (action in ('added', 'asked', 'fit', 'edited', 'attached', 'detached', 'moved', 'sent', 'helper', 'paid')),
  details jsonb not null default '{}',
  made_by uuid default auth.uid() references auth.users (id) on delete set null,
  through_claude boolean not null default public.is_connected_app(),
  made_at timestamptz not null default now(),
  -- Only for this person and the Owner. Null for everyone here.
  private_to uuid references auth.users (id) on delete cascade
);
create index job_events_job on public.job_events (job_id, id);

-- Who helped with a job, and whether the Owner paid them for it. Drafting, editing the drafts and
-- marking it as sent put someone here by themselves. Only the Owner and that person see their row.
create table public.job_helpers (
  job_id uuid references public.jobs (id) on delete cascade,
  user_id uuid references auth.users (id) on delete cascade,
  -- The Owner put them here, so it counts whether or not the job was sent.
  by_hand boolean not null default false,
  helped_at timestamptz not null default now(),
  -- The Owner took them off, which their later edits don't undo.
  removed_at timestamptz,
  paid_at timestamptz,
  paid_by uuid references auth.users (id) on delete set null,
  primary key (job_id, user_id),
  check (paid_at is null or removed_at is null)
);

-- What someone asks Claude for can be about a job. The rest of that is in the next migration.
alter table public.claude_requests
  add column job_id uuid references public.jobs (id) on delete set null,
  drop constraint claude_requests_about,
  add constraint claude_requests_about check (num_nonnulls(document_id, game, job_id) <= 1);
create index claude_requests_job on public.claude_requests (job_id);
grant select (job_id), insert (job_id) on public.claude_requests to authenticated;

-- Moving and recording -------------------------------------------------------------------------

create function public.job_log(job uuid, action text, details jsonb default '{}', private_to uuid default null)
returns void
language sql
set search_path = ''
as $$
  insert into public.job_events (job_id, action, details, private_to) values (job, action, details, private_to);
$$;

-- Locks a job, for whoever may work on it.
create function public.job_lock(job uuid)
returns public.jobs
language plpgsql
set search_path = ''
as $$
declare
  j public.jobs;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  select * into j from public.jobs where id = job for update;
  if not found then
    raise exception 'This job doesn''t exist anymore' using errcode = 'P0002';
  end if;
  return j;
end;
$$;

-- The same for what only people decide.
create function public.job_decide(job uuid)
returns public.jobs
language plpgsql
set search_path = ''
as $$
begin
  if public.is_connected_app() then
    raise exception 'Only a person can decide this' using errcode = '42501';
  end if;
  return public.job_lock(job);
end;
$$;

-- What Claude did for a job isn't waiting for anyone anymore.
create function public.job_settle(job uuid)
returns void
language sql
set search_path = ''
as $$
  update public.claude_actions a set settled_at = now()
    where a.settled_at is null and (
      (a.kind = 'cv' and a.item in (select d.document_id::text from public.job_documents d where d.job_id = job))
      or (a.kind = 'answer' and a.item in (select x.id::text from public.job_answers x where x.job_id = job)));
  update public.claude_requests r set settled_at = now() where r.job_id = job and r.settled_at is null;
$$;

-- A closed job's documents are archived, so the library shows the ones in use.
create function public.job_move(j public.jobs, status text, note text default '')
returns void
language plpgsql
set search_path = ''
as $$
declare
  closed constant text[] := '{finished,rejected,expired,skipped}';
begin
  update public.jobs x set status = job_move.status, status_at = now(), status_note = btrim(coalesce(note, '')) where x.id = j.id;
  perform public.job_log(j.id, 'moved', jsonb_strip_nulls(jsonb_build_object('from', j.status, 'to', status, 'note', nullif(btrim(note), ''))));
  update public.cv_documents d set status = case when job_move.status = any (closed) then 'archived' else 'active' end
    where (job_move.status = any (closed)) <> (j.status = any (closed)) and d.id in (select x.document_id from public.job_documents x where x.job_id = j.id);
  if status = any (closed) then
    perform public.job_settle(j.id);
  end if;
end;
$$;

create function public.job_is_drafted(job uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.job_documents d where d.job_id = job) or exists (select 1 from public.job_answers a where a.job_id = job and btrim(a.answer) <> '');
$$;

-- Someone counts as having helped. The Owner doesn't pay themself.
create function public.job_helped(job uuid)
returns void
language sql
set search_path = ''
as $$
  insert into public.job_helpers (job_id, user_id)
    select job, m.user_id from public.portfolio_members m where m.user_id = (select auth.uid()) and m.role <> 'owner'
    on conflict (job_id, user_id) do nothing;
$$;

-- A draft changed. What was accepted isn't what's there anymore, so the job goes back to review.
create function public.job_touched(job uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  j public.jobs;
  last public.job_events;
begin
  select * into j from public.jobs where id = job for update;
  perform public.job_helped(job);
  -- One row for each stretch of someone's edits.
  select * into last from public.job_events e where e.job_id = job order by e.id desc limit 1;
  if (last.action, last.made_by, last.through_claude) is distinct from ('edited', (select auth.uid()), public.is_connected_app()) or last.made_at < now() - interval '30 minutes' then
    perform public.job_log(job, 'edited');
  end if;
  if j.status = 'approved' then
    perform public.job_move(j, 'ready', 'Edited after it was accepted');
  end if;
end;
$$;

create function public.job_added()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_log(new.id, 'added', jsonb_build_object('lane', new.lane));
  return null;
end;
$$;
create trigger jobs_added
  after insert on public.jobs
  for each row execute function public.job_added();

-- Its documents ----------------------------------------------------------------------------------

-- A folder of its own inside of "Jobs", wherever that one was moved to or renamed.
create function public.job_folder(j public.jobs)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  root uuid;
  folder uuid := j.folder_id;
  called text := left(btrim(j.company) || ', ' || btrim(j.title), 54);
  try text := called;
  turn int := 1;
begin
  if folder is not null then
    return folder;
  end if;
  -- One at a time, or two new jobs could make "Jobs" twice.
  perform pg_advisory_xact_lock(hashtext('job_folder'));
  select f.parent_id into root from public.jobs x join public.cv_folders f on f.id = x.folder_id where f.parent_id is not null order by x.found_at desc limit 1;
  if root is null then
    select f.id into root from public.cv_folders f where f.parent_id is null and lower(btrim(f.name)) = 'jobs';
  end if;
  if root is null then
    insert into public.cv_folders (name) values ('Jobs') returning id into root;
  end if;
  while exists (select 1 from public.cv_folders f where f.parent_id = root and lower(btrim(f.name)) = lower(btrim(try))) loop
    turn := turn + 1;
    try := called || ' ' || turn;
  end loop;
  insert into public.cv_folders (name, parent_id) values (try, root) returning id into folder;
  update public.jobs x set folder_id = folder where x.id = j.id;
  return folder;
end;
$$;

create function public.job_check_open(j public.jobs)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if j.is_applied then
    raise exception 'The application for % was sent, so what''s in it can''t change', j.title using errcode = '55000';
  end if;
end;
$$;

create function public.job_add_document(j public.jobs, doc uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  d public.cv_documents := public.cv_lock(doc);
  its_slot text := case when d.is_text then 'text' else d.purpose end;
begin
  perform public.job_check_open(j);
  if d.kind <> 'cv' then
    raise exception 'A layout doesn''t go with a job' using errcode = '22023';
  elsif d.site_path is not null or exists (select 1 from public.portfolio_changes c where c.cv_id = doc) then
    raise exception 'This CV is on the site, or waiting to go there. Copy it, and use the copy for the job.' using errcode = '55000';
  elsif exists (select 1 from public.job_documents x where x.document_id = doc) then
    raise exception 'This belongs to a job already. Copy it, and use the copy for this one.' using errcode = '55000';
  elsif exists (select 1 from public.job_documents x where x.job_id = j.id and x.slot = its_slot) then
    raise exception 'This job has a % already. Change that one, or take it off the job first.', case its_slot when 'cv' then 'CV' when 'letter' then 'cover letter' else 'letter as text' end using errcode = '23505';
  end if;
  insert into public.job_documents (document_id, job_id, slot) values (doc, j.id, its_slot);
  update public.cv_documents x set for_job = true, folder_id = public.job_folder(j) where x.id = doc;
  perform public.job_log(j.id, 'attached', jsonb_build_object('document', doc, 'name', d.name, 'slot', its_slot));
  perform public.job_touched(j.id);
end;
$$;

create function public.job_drop_document(doc uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  j public.jobs := public.job_lock((select x.job_id from public.job_documents x where x.document_id = doc));
begin
  perform public.job_check_open(j);
  delete from public.job_documents x where x.document_id = doc;
  update public.cv_documents x set for_job = false where x.id = doc;
  perform public.job_log(j.id, 'detached', (select jsonb_build_object('document', d.id, 'name', d.name) from public.cv_documents d where d.id = doc));
  perform public.job_touched(j.id);
end;
$$;

-- Puts a CV or a letter of the library with a job, or takes it off. For one of the main CVs, the
-- panel copies it first.
create function public.job_attach(job uuid, doc uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_add_document(public.job_decide(job), doc);
end;
$$;

create function public.job_detach(doc uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_decide((select x.job_id from public.job_documents x where x.document_id = doc));
  perform public.job_drop_document(doc);
end;
$$;

-- While it's with a job, it stays what it is and out of the trash.
create function public.job_keep_document()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.status = 'trashed' or new.purpose <> old.purpose) and exists (select 1 from public.job_documents d where d.document_id = new.id) then
    raise exception '"%" is part of a job''s application. Take it off the job first.', new.name using errcode = '55000';
  end if;
  return new;
end;
$$;
create trigger job_keep_document
  before update of status, purpose on public.cv_documents
  for each row when (new.for_job and (new.status, new.purpose) is distinct from (old.status, old.purpose))
  execute function public.job_keep_document();

create function public.job_document_edited()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  job uuid := (select d.job_id from public.job_documents d where d.document_id = new.id);
begin
  -- A document that wasn't sent with its job can still change, and that's nothing to the job.
  if job is not null and not (select j.is_applied from public.jobs j where j.id = job) then
    perform public.job_touched(job);
  end if;
  return null;
end;
$$;
create trigger job_document_edited
  after update of version, layout_id on public.cv_documents
  for each row when (new.for_job and (new.version, new.layout_id) is distinct from (old.version, old.layout_id))
  execute function public.job_document_edited();

-- The edits that open editors catch up with are for the day they're made. A document that's done
-- has no next edit to clean them up.
create function public.cv_forget_changes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.cv_changes c where c.document_id = new.id;
  return null;
end;
$$;
create trigger cv_forget_changes
  after update of status, frozen_at on public.cv_documents
  for each row when ((new.status <> 'active' and old.status = 'active') or (new.frozen_at is not null and old.frozen_at is null))
  execute function public.cv_forget_changes();

-- Its answers ------------------------------------------------------------------------------------

create function public.job_before_answer()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_check_open(j) from public.jobs j where j.id = coalesce(new.job_id, old.job_id);
  if tg_op = 'DELETE' then
    return old;
  end if;
  if tg_op = 'UPDATE' and (new.question, new.kind, new.answer, new.max_length, new.is_required, new.needs_input)
    is distinct from (old.question, old.kind, old.answer, old.max_length, old.is_required, old.needs_input) then
    new.version := old.version + 1;
    new.updated_by := (select auth.uid());
    new.updated_at := now();
    new.through_claude := public.is_connected_app();
  end if;
  return new;
end;
$$;
create trigger job_before_answer
  before insert or update or delete on public.job_answers
  for each row execute function public.job_before_answer();

-- The open pages of the job hear which one, and read it again.
create function public.job_answer_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.job_answers := case tg_op when 'DELETE' then old else new end;
begin
  perform realtime.send(jsonb_build_object('id', a.id, 'version', case when tg_op <> 'DELETE' then a.version end), 'answer', 'job:' || a.job_id, true);
  if tg_op <> 'UPDATE' or new.version <> old.version then
    perform public.job_touched(a.job_id);
  end if;
  return null;
end;
$$;
create trigger job_answer_changed
  after insert or update or delete on public.job_answers
  for each row execute function public.job_answer_changed();

-- What people decide -----------------------------------------------------------------------------

-- Checks that each of the documents and answers is at the version that was on the screen, given as
-- {id: version}.
create function public.job_check_seen(j public.jobs, documents jsonb, answers jsonb)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if exists (
    select 1 from jsonb_each_text(documents) s left join public.job_documents x on x.job_id = j.id and x.document_id::text = s.key left join public.cv_documents d on d.id = x.document_id
      where d.version::text is distinct from s.value
    union all
    select 1 from jsonb_each_text(answers) s left join public.job_answers a on a.job_id = j.id and a.id::text = s.key
      where a.version::text is distinct from s.value) then
    raise exception 'Someone changed this application meanwhile. Look at it again first.' using errcode = '55000';
  end if;
end;
$$;

-- The drafts are fine to send, all of them as they were on the screen.
create function public.job_accept(job uuid, documents jsonb, answers jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_decide(job);
begin
  perform public.job_check_open(j);
  if j.status not in ('new', 'ready', 'needs') then
    raise exception 'This job isn''t in review' using errcode = '55000';
  elsif not public.job_is_drafted(job) then
    raise exception 'There''s nothing drafted for this job yet' using errcode = '55000';
  end if;
  perform public.job_check_seen(j, documents, answers);
  if (select count(*) from public.job_documents d where d.job_id = job) <> (select count(*) from jsonb_object_keys(documents))
    or (select count(*) from public.job_answers a where a.job_id = job) <> (select count(*) from jsonb_object_keys(answers)) then
    raise exception 'Someone changed this application meanwhile. Look at it again first.' using errcode = '55000';
  end if;
  if exists (select 1 from public.job_answers a where a.job_id = job and (a.needs_input is not null or (a.is_required and btrim(a.answer) = ''))) then
    raise exception 'An answer is still missing something. Fill it in first.' using errcode = '55000';
  end if;
  perform public.job_move(j, 'approved');
  perform public.job_settle(job);
end;
$$;

-- A person sent the application. `documents` and `answers` are what went out, as {id: version}.
-- Those are locked, each document like any that's sent, and the job can't be sent again. The ones
-- left out weren't used, like when someone applied before the drafts were there.
create function public.job_send(job uuid, documents jsonb default '{}', answers jsonb default '{}', sent_at timestamptz default now())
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
  update public.jobs x set is_applied = true, applied_at = job_send.sent_at, applied_by = (select auth.uid()), status = 'waiting', status_at = now(), status_note = '', next_step = '', next_on = null where x.id = job;
  -- One that was given up on had its documents archived.
  update public.cv_documents d set status = 'active' where d.status = 'archived' and d.id in (select x.document_id from public.job_documents x where x.job_id = job);
  perform public.job_log(job, 'sent', jsonb_build_object('from', j.status, 'at', sent_at, 'documents', (select count(*) from jsonb_object_keys(documents)), 'answers', (select count(*) from jsonb_object_keys(answers))));
end;
$$;

-- Where a person says the job is. `seen` is where the page had it. "new" takes one that isn't sent
-- back to review, whether or not it has drafts.
create function public.job_set_status(job uuid, status text, seen text, note text default '')
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_decide(job);
  target text := case when job_set_status.status = 'new' and public.job_is_drafted(job) then 'ready' else job_set_status.status end;
begin
  if j.status <> seen then
    raise exception 'Someone moved this job meanwhile. Look at it again first.' using errcode = '55000';
  elsif target <> all (case when j.is_applied then '{needs,waiting,followed_up,talking,interview,interviewed,hired,finished,rejected,expired}'::text[] else '{new,ready,needs,expired,skipped}'::text[] end) then
    raise exception '%', case when j.is_applied then 'This was sent already, so it can''t go there' when target = 'approved' then 'Accepting says which drafts were read' else 'This wasn''t sent yet, so it can''t go there' end using errcode = '22023';
  elsif target = 'skipped' and btrim(coalesce(note, '')) = '' then
    raise exception 'Say why it''s skipped' using errcode = '22023';
  elsif target <> j.status then
    perform public.job_move(j, target, note);
  end if;
end;
$$;

-- Paying whoever helped --------------------------------------------------------------------------

create function public.job_check_owner()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app() or (select public.portfolio_my_role()) is distinct from 'owner' then
    raise exception 'Only the Owner can change this' using errcode = '42501';
  end if;
end;
$$;

-- Says that someone helped with a job, or that they didn't, whatever they did here.
create function public.job_set_helper(job uuid, person uuid, helped boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_check_owner();
  if not exists (select 1 from public.portfolio_members m where m.user_id = person and m.role <> 'owner') then
    raise exception 'That isn''t someone who can help with jobs' using errcode = '22023';
  end if;
  if helped then
    insert into public.job_helpers (job_id, user_id, by_hand) values (job, person, true)
      on conflict (job_id, user_id) do update set by_hand = true, removed_at = null;
  else
    update public.job_helpers h set by_hand = false, removed_at = now() where h.job_id = job and h.user_id = person and h.removed_at is null and h.paid_at is null;
    if not found then
      raise exception 'They were paid for this job, or aren''t on it' using errcode = '55000';
    end if;
  end if;
  perform public.job_log(job, 'helper', jsonb_build_object('person', person, 'helped', helped), person);
end;
$$;

-- A helper is owed for a job once it's sent, or if the Owner put them on it by hand. It reads as
-- the caller, so everyone but the Owner gets their own.
create function public.job_payments()
returns table (job_id uuid, user_id uuid, company text, title text, applied_at timestamptz, is_owed boolean, paid_at timestamptz)
language sql
stable
set search_path = ''
as $$
  select h.job_id, h.user_id, j.company, j.title, j.applied_at, h.paid_at is null, h.paid_at
  from public.job_helpers h join public.jobs j on j.id = h.job_id
  where h.removed_at is null and (h.paid_at is not null or j.is_applied or h.by_hand)
  order by h.paid_at is null desc, j.applied_at desc nulls last;
$$;

-- Marks one or many jobs as paid to someone, or not after all. Gives how many changed.
create function public.job_set_paid(jobs uuid[], person uuid, paid boolean)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare
  changed uuid[];
begin
  perform public.job_check_owner();
  with done as (
    update public.job_helpers h set paid_at = case when paid then now() end, paid_by = case when paid then (select auth.uid()) end
      from public.job_payments() p
      where p.job_id = h.job_id and p.user_id = h.user_id and p.is_owed = paid and h.job_id = any (jobs) and h.user_id = person
      returning h.job_id)
  select coalesce(array_agg(done.job_id), '{}') into changed from done;
  perform public.job_log(c.id, 'paid', jsonb_build_object('person', person, 'paid', paid), person) from unnest(changed) as c (id);
  return cardinality(changed);
end;
$$;

-- Who can do what ----------------------------------------------------------------------------------

alter table public.jobs enable row level security;
alter table public.job_documents enable row level security;
alter table public.job_answers enable row level security;
alter table public.job_events enable row level security;
alter table public.job_helpers enable row level security;
revoke all on public.jobs, public.job_documents, public.job_answers, public.job_events, public.job_helpers from anon, authenticated;

-- Where a job is, and whether it was sent, only change through the functions.
grant select, insert (source, url, company, title, location, description, pay, posted_at, reach, category_id),
  update (source, url, company, title, location, description, pay, posted_at, reach, category_id, fit, fit_notes, blockers, next_step, next_on) on public.jobs to authenticated;
create policy "admins read jobs" on public.jobs for select to authenticated using ((select public.cv_can_use()));
create policy "admins add jobs" on public.jobs for insert to authenticated with check ((select public.cv_can_use()));
create policy "admins change jobs" on public.jobs for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));

grant select on public.job_documents to authenticated;
create policy "admins read job documents" on public.job_documents for select to authenticated using ((select public.cv_can_use()));

-- An answer is saved where its version is still the one on the screen: no row back means it isn't.
grant select, delete, insert (job_id, place, question, kind, answer, max_length, is_required, needs_input),
  update (place, question, kind, answer, max_length, is_required, needs_input) on public.job_answers to authenticated;
create policy "admins manage answers" on public.job_answers for all to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));

grant select on public.job_events, public.job_helpers to authenticated;
create policy "admins read what happened" on public.job_events for select to authenticated
  using ((select public.cv_can_use()) and (private_to is null or private_to = (select auth.uid()) or (select public.portfolio_my_role()) = 'owner'));
create policy "helpers read their own" on public.job_helpers for select to authenticated
  using ((select public.cv_can_use()) and (user_id = (select auth.uid()) or (select public.portfolio_my_role()) = 'owner'));

-- Each job has a channel, "job:<id>", for who's there, their cursors and its answers. The lists hear
-- on the one every panel is in, which says no more than that something changed.
create policy "admins hear job channels" on realtime.messages for select to authenticated
  using ((select realtime.topic()) like 'job:%' and (select public.cv_can_use()));
create policy "admins speak in job channels" on realtime.messages for insert to authenticated
  with check ((select realtime.topic()) like 'job:%' and (select public.cv_can_use()));
create trigger jobs_announce
  after insert or delete or update on public.jobs
  for each statement execute function public.portfolio_announce('jobs');
create trigger job_documents_announce
  after insert or delete or update on public.job_documents
  for each statement execute function public.portfolio_announce('jobs');
create trigger job_helpers_announce
  after insert or delete or update on public.job_helpers
  for each statement execute function public.portfolio_announce('jobs');

revoke execute on function
  public.job_log(uuid, text, jsonb, uuid), public.job_lock(uuid), public.job_decide(uuid), public.job_settle(uuid), public.job_move(public.jobs, text, text), public.job_is_drafted(uuid),
  public.job_helped(uuid), public.job_touched(uuid), public.job_added(), public.job_folder(public.jobs), public.job_check_open(public.jobs), public.job_add_document(public.jobs, uuid),
  public.job_drop_document(uuid), public.job_attach(uuid, uuid), public.job_detach(uuid), public.job_keep_document(), public.job_document_edited(), public.cv_forget_changes(),
  public.job_before_answer(), public.job_answer_changed(), public.job_check_seen(public.jobs, jsonb, jsonb), public.job_accept(uuid, jsonb, jsonb),
  public.job_send(uuid, jsonb, jsonb, timestamptz), public.job_set_status(uuid, text, text, text), public.job_check_owner(), public.job_set_helper(uuid, uuid, boolean),
  public.job_payments(), public.job_set_paid(uuid[], uuid, boolean)
  from public, anon, authenticated;
grant execute on function
  public.job_attach(uuid, uuid), public.job_detach(uuid), public.job_accept(uuid, jsonb, jsonb), public.job_send(uuid, jsonb, jsonb, timestamptz),
  public.job_set_status(uuid, text, text, text), public.job_set_helper(uuid, uuid, boolean), public.job_payments(), public.job_set_paid(uuid[], uuid, boolean)
  to authenticated;
