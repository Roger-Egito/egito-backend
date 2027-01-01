-- Direct messages, and documents that go with a job after it was sent.
--
-- A direct message is a document of the library like an email, only without a subject or a look: its text is what
-- goes in a LinkedIn or Reddit message. Beside it is what was said with that person so far, pasted in one box, for
-- Claude to answer from. That goes on after the message was sent, so it isn't part of the text that gets locked.
--
-- A message, a follow-up or anything else can also be sent on another day than the application, or be added to one
-- that was sent already. job_documents.sent_at is that day, and the job's history shows it there. It's empty for
-- what went out with the application, and for what wasn't sent yet.

alter table public.cv_documents
  add column conversation text not null default '' check (char_length(conversation) <= 50000),
  drop constraint cv_documents_purpose_check,
  drop constraint cv_documents_text,
  drop constraint cv_documents_email,
  add constraint cv_documents_purpose_check check (purpose in ('cv', 'letter', 'email', 'dm')),
  add constraint cv_documents_text check (not is_text or (kind = 'cv' and purpose in ('letter', 'email', 'dm') and layout_id is null)),
  add constraint cv_documents_only_text check (purpose not in ('email', 'dm') or is_text),
  add constraint cv_documents_conversation check (conversation = '' or purpose = 'dm');
grant insert (conversation) on public.cv_documents to authenticated;
create trigger cv_documents_announce_conversation
  after update of conversation on public.cv_documents
  for each row when (new.conversation is distinct from old.conversation) execute function public.cv_announce();

-- Several messages can go to a job, so what a job has one of is up to job_add_document(), which locks the job first.
alter table public.job_documents
  add column sent_at timestamptz,
  drop constraint job_documents_job_id_slot_key,
  drop constraint job_documents_slot_check,
  add constraint job_documents_slot_check check (slot in ('cv', 'letter', 'text', 'email', 'dm'));
create index job_documents_job on public.job_documents (job_id, slot);

alter table public.job_events
  drop constraint job_events_action_check,
  add constraint job_events_action_check check (action in ('added', 'asked', 'fit', 'edited', 'attached', 'detached', 'moved', 'sent', 'helper', 'paid', 'discarded', 'done', 'note', 'person', 'changed', 'document_sent'));

create or replace function public.cv_keep_purpose() returns trigger
language plpgsql set search_path = '' as $$
declare
  layout_purpose text := (select l.purpose from public.cv_documents l where l.id = new.layout_id);
begin
  if tg_op = 'INSERT' then
    new.is_text := coalesce(new.is_text, case when new.purpose in ('email', 'dm') then true end, (select d.is_text from public.cv_documents d where d.id = new.copied_from), false);
    new.purpose := coalesce(new.purpose, (select d.purpose from public.cv_documents d where d.id = new.copied_from and d.is_text = new.is_text), case when new.is_text then 'letter' end, layout_purpose,
      case when new.kind = 'layout' and new.content ~ '(^|\n)#let letter\(' then 'letter' end, 'cv');
  elsif new.is_text <> old.is_text then
    raise exception 'A text can''t become a page, or the other way around. Make a new one from it.' using errcode = '55000';
  elsif new.purpose <> old.purpose then
    if old.frozen_at is not null then
      raise exception 'This was sent, so it can''t change. Copy it to reuse it.' using errcode = '55000';
    end if;
    if exists (select 1 from public.cv_documents d where d.layout_id = new.id) then
      raise exception 'This layout is in use, so what it''s for can''t change. Copy it, and change the copy.' using errcode = '55000';
    end if;
    if old.site_path is not null or exists (select 1 from public.portfolio_changes c where c.cv_id = new.id) then
      raise exception 'This CV is on the site, or waiting to go there, so it can''t become a cover letter. Copy it, and change the copy.' using errcode = '55000';
    end if;
  end if;
  if new.is_text and new.layout_id is not null then
    raise exception 'This is only text, so it has no layout' using errcode = '23514';
  end if;
  if layout_purpose <> new.purpose then
    raise exception 'That layout is for %, and this is a %', case layout_purpose when 'letter' then 'cover letters' else 'CVs' end, case new.purpose when 'letter' then 'cover letter' else 'CV' end using errcode = '23514';
  end if;
  return new;
end;
$$;

-- `was` is what it said when they started, so nobody saves over someone else's words.
create function public.cv_set_conversation(doc uuid, words text, was text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.is_connected_app() or not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can write down a conversation' using errcode = '42501';
  end if;
  update public.cv_documents d set conversation = words where d.id = doc and d.purpose = 'dm' and d.status <> 'trashed' and d.conversation = was;
  if not found then
    raise exception 'Someone changed this conversation meanwhile, so yours isn''t saved. Copy it, and open this again.' using errcode = '55000';
  end if;
end;
$$;

-- What happened to a job ------------------------------------------------------------------------------------

-- Changing which documents a job has isn't editing them, and it has a line of its own in the history. Both ended
-- up as "edited" too, right after it.
create function public.job_reworked(job uuid) returns void
language plpgsql set search_path = '' as $$
declare
  j public.jobs;
begin
  select * into j from public.jobs where id = job for update;
  perform public.job_helped(job);
  if j.status = 'approved' then
    perform public.job_move(j, 'ready', 'Edited after it was accepted');
  end if;
end;
$$;
create or replace function public.job_touched(job uuid) returns void
language plpgsql set search_path = '' as $$
declare
  last public.job_events;
begin
  perform 1 from public.jobs where id = job for update;
  -- One row for each stretch of someone's edits.
  select * into last from public.job_events e where e.job_id = job order by e.id desc limit 1;
  if (last.action, last.made_by, last.through_claude) is distinct from ('edited', (select auth.uid()), public.is_connected_app()) or last.made_at < now() - interval '30 minutes' then
    perform public.job_log(job, 'edited');
  end if;
  perform public.job_reworked(job);
end;
$$;

-- The ones it left behind: made in the same moment as the line about the document, with no real edit of that person
-- or of Claude in the half hour that line stood for.
delete from public.job_events e where e.action = 'edited'
  and exists (select 1 from public.job_events x where x.job_id = e.job_id and x.action in ('attached', 'detached') and x.made_at = e.made_at and x.made_by is not distinct from e.made_by and x.through_claude = e.through_claude)
  and not exists (
    select 1 from public.job_hand_edits h
    where not e.through_claude and h.made_by is not distinct from e.made_by and h.made_at >= e.made_at
      and (h.answer_id in (select a.id from public.job_answers a where a.job_id = e.job_id) or h.document_id in (select d.document_id from public.job_documents d where d.job_id = e.job_id)))
  and not exists (
    select 1 from public.claude_actions c
    where e.through_claude and c.made_at >= e.made_at and c.made_at < e.made_at + interval '30 minutes' and c.action <> 'create'
      and (c.item in (select a.id::text from public.job_answers a where a.job_id = e.job_id) or c.item in (select d.document_id::text from public.job_documents d where d.job_id = e.job_id)));

-- Documents of a job ----------------------------------------------------------------------------------------

-- Locks it as it's sent on a day of its own, and puts that in the history. On one that was, it changes the day.
create function public.job_sent_apart(j public.jobs, doc uuid, sent_on date) returns void
language plpgsql set search_path = '' as $$
declare
  d public.cv_documents;
  its public.job_documents;
  -- The middle of that day, which is the same day here and in the database.
  at timestamptz := least(sent_on + interval '12 hours', now());
begin
  select * into its from public.job_documents x where x.document_id = doc for update;
  select * into d from public.cv_documents x where x.id = doc for update;
  if sent_on is null or sent_on > (now() + interval '14 hours')::date then
    raise exception 'It can''t have been sent in the future' using errcode = '22023';
  elsif not j.is_applied and its.slot not in ('email', 'dm') then
    raise exception 'A CV or a letter goes with the application, so mark the job as sent instead' using errcode = '22023';
  elsif j.is_applied and its.sent_at is null and d.frozen_at is not null then
    raise exception 'It was sent with the application, so its day is the application''s' using errcode = '55000';
  end if;
  if d.frozen_at is null then
    perform public.cv_freeze(doc, d.version, j.company);
  end if;
  update public.job_documents x set sent_at = at where x.document_id = doc;
  delete from public.job_events e where e.job_id = j.id and e.action = 'document_sent' and e.details ->> 'document' = doc::text;
  perform public.job_log(j.id, 'document_sent', jsonb_build_object('document', doc, 'name', d.name, 'slot', its.slot, 'at', at));
  perform public.job_helped(j.id);
end;
$$;

drop function public.job_add_document(public.jobs, uuid);
create function public.job_add_document(j public.jobs, doc uuid, sent_on date default null) returns void
language plpgsql set search_path = '' as $$
declare
  d public.cv_documents;
  its_slot text;
begin
  select * into d from public.cv_documents x where x.id = doc for update;
  its_slot := case when d.purpose in ('email', 'dm') then d.purpose when d.is_text then 'text' else d.purpose end;
  -- What was sent can only go where that's nothing new: with a job that was sent too, or as a message.
  if d.frozen_at is null or d.status = 'trashed' or not (j.is_applied or its_slot in ('email', 'dm')) then
    d := public.cv_lock(doc);
  end if;
  if d.kind <> 'cv' then
    raise exception 'A layout doesn''t go with a job' using errcode = '22023';
  elsif d.site_path is not null or exists (select 1 from public.portfolio_changes c where c.cv_id = doc) then
    raise exception 'This CV is on the site, or waiting to go there. Copy it, and use the copy for the job.' using errcode = '55000';
  elsif exists (select 1 from public.job_documents x where x.document_id = doc) then
    raise exception 'This belongs to a job already. Copy it, and use the copy for this one.' using errcode = '55000';
  elsif not j.is_applied and sent_on is null and d.frozen_at is null and its_slot <> 'dm' and exists (select 1 from public.job_documents x where x.job_id = j.id and x.slot = its_slot and x.sent_at is null) then
    raise exception 'This job has % already. Change that one, or take it off the job first.', case its_slot when 'cv' then 'a CV' when 'letter' then 'a cover letter' when 'email' then 'an email' else 'a letter as text' end using errcode = '23505';
  end if;
  insert into public.job_documents (document_id, job_id, slot, sent_at) values (doc, j.id, its_slot, d.frozen_at);
  update public.cv_documents x set for_job = true, folder_id = public.job_folder(j) where x.id = doc;
  if sent_on is not null or d.frozen_at is not null then
    perform public.job_sent_apart(j, doc, coalesce(sent_on, d.frozen_at::date));
  else
    perform public.job_log(j.id, 'attached', jsonb_build_object('document', doc, 'name', d.name, 'slot', its_slot));
  end if;
  perform public.job_reworked(j.id);
end;
$$;

create or replace function public.job_drop_document(doc uuid) returns void
language plpgsql set search_path = '' as $$
declare
  its public.job_documents;
  d public.cv_documents;
  j public.jobs := public.job_lock((select x.job_id from public.job_documents x where x.document_id = doc));
begin
  select * into its from public.job_documents x where x.document_id = doc;
  select * into d from public.cv_documents x where x.id = doc;
  -- What went out with the application stays with it. What was added later can go.
  if its.sent_at is null and d.frozen_at is not null then
    perform public.job_check_open(j);
  end if;
  delete from public.job_documents x where x.document_id = doc;
  update public.cv_documents x set for_job = false where x.id = doc;
  delete from public.job_events e where e.job_id = j.id and e.action = 'document_sent' and e.details ->> 'document' = doc::text;
  perform public.job_log(j.id, 'detached', jsonb_build_object('document', doc, 'name', d.name, 'slot', its.slot));
  perform public.job_reworked(j.id);
end;
$$;

-- With a day, it was sent then. Without one, it goes with the application, or waits to be sent when that was already.
drop function public.job_attach(uuid, uuid);
create function public.job_attach(job uuid, doc uuid, sent_on date default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.job_add_document(public.job_decide(job), doc, sent_on);
end;
$$;

create function public.job_document_sent(doc uuid, sent_on date) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.job_sent_apart(public.job_decide((select x.job_id from public.job_documents x where x.document_id = doc)), doc, sent_on);
end;
$$;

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
  -- A direct message goes out by itself, maybe on another day, and what went out before this is locked already.
  for doc in select s.key, s.value from jsonb_each_text(documents) s where not exists (select 1 from public.job_documents x where x.document_id::text = s.key and (x.slot = 'dm' or x.sent_at is not null)) loop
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

create or replace function public.job_discard(j public.jobs, keep uuid[] default '{}')
returns void
language plpgsql
set search_path = ''
as $$
declare
  docs uuid[];
  answers int;
begin
  perform public.job_check_open(j);
  -- A Claude that's still at it would save to what's gone.
  update public.claude_requests r set stopped_at = now() where r.job_id = j.id and r.finished_at is null and r.stopped_at is null;
  perform public.job_settle(j.id);
  delete from public.job_answers a where a.job_id = j.id;
  get diagnostics answers = row_count;
  -- What was sent on its own isn't a draft anymore, so it stays.
  with gone as (delete from public.job_documents d where d.job_id = j.id and d.sent_at is null returning d.document_id)
    select coalesce(array_agg(g.document_id), '{}') into docs from gone g;
  -- Keeping one is a person's yes to it, so it doesn't come back to the Changes page as something new.
  update public.cv_documents d set for_job = false, approved_version = d.version where d.id = any (docs) and d.id = any (keep);
  update public.cv_documents d set for_job = false, status = 'trashed' where d.id = any (docs) and d.id <> all (keep);
  -- Its folder was made for them. One where someone keeps something else stays.
  delete from public.cv_folders f where f.id = j.folder_id
    and not exists (select 1 from public.cv_documents d where d.folder_id = f.id and (d.id <> all (docs) or d.id = any (keep)))
    and not exists (select 1 from public.cv_folders inside where inside.parent_id = f.id);
  perform public.job_log(j.id, 'discarded', jsonb_build_object('documents', docs, 'kept', (select coalesce(jsonb_agg(x.id), '[]') from unnest(docs) x (id) where x.id = any (keep)), 'answers', answers));
end;
$$;

-- For Claude ------------------------------------------------------------------------------------------------

-- As it was, with {"direct_message": true}.
create or replace function public.claude_create(request uuid, item_kind text, new_id uuid, name text, body text default null, details jsonb default '{}', copy_of uuid default null, files jsonb default '[]', left_to_do text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  has jsonb := public.claude_details(details);
  layout uuid;
  words text := body;
  is_email boolean := (details ->> 'email')::boolean;
  is_dm boolean := (details ->> 'direct_message')::boolean;
  is_text boolean := coalesce(is_email, is_dm, (details ->> 'text_only')::boolean);
begin
  if copy_of is not null then
    select * into d from public.cv_documents x where x.id = copy_of and x.kind = item_kind and x.status <> 'trashed' for share;
    if not found then
      raise exception 'There''s no % with the id % to copy', case item_kind when 'cv' then 'CV' else 'layout' end, copy_of using errcode = 'P0002';
    end if;
    -- Typst code isn't words to send, so a text made from a letter has to be written.
    if is_text and not d.is_text and body is null then
      raise exception 'A copy of a letter with a page isn''t only text. Make a new one, with its words.' using errcode = '22023';
    end if;
    words := coalesce(body, d.content);
  end if;
  if item_kind = 'layout' and details <> '{}' then
    raise exception 'A layout only has a name and its code' using errcode = '22023';
  end if;
  layout := case when details ? 'layout' then (public.claude_layout(details ->> 'layout')).id when coalesce(is_text, d.is_text, false) then null else d.layout_id end;
  insert into public.cv_documents (id, kind, purpose, is_text, name, content, layout_id, category_id, folder_id, tags, is_template, copied_from, copied_version)
    values (new_id, item_kind, case when is_email then 'email' when is_dm then 'dm' end, is_text, btrim(name), words, layout,
      case when has ? 'category' then (has ->> 'category')::uuid else d.category_id end,
      case when has ? 'folder' then (has ->> 'folder')::uuid else d.folder_id end,
      case when has ? 'tags' then array(select jsonb_array_elements_text(has -> 'tags')) else coalesce(d.tags, '{}') end,
      coalesce((has ->> 'template')::boolean, false), d.id, d.version);
  insert into public.cv_files (document_id, path, object, size, added_in, added_by)
    select new_id, f.path, x.file ->> 'object', f.size, 1, (select auth.uid())
    from jsonb_array_elements(files) x (file) join public.cv_files f on f.document_id = d.id and f.removed_in is null and f.path = x.file ->> 'path'
    where x.file ->> 'object' ~ ('^' || new_id || '/files/[0-9a-f-]{36}$');
  if (select count(*) from public.cv_files f where f.document_id = new_id) <> (select count(*) from public.cv_files f where f.document_id = d.id and f.removed_in is null) then
    raise exception 'The files changed while they were being copied. Try again.' using errcode = '40001';
  end if;
  if r.job_id is not null and item_kind = 'cv' then
    perform public.job_add_document(public.job_lock(r.job_id), new_id);
  end if;
  perform public.claude_record(r.id, 'create', item_kind, new_id::text, btrim(name), '{}', jsonb_strip_nulls(jsonb_build_object('content', words, 'copy_of', d.name)), left_to_do);
end;
$$;

-- As it was, with a message's conversation and the job it's for.
alter function public.claude_item(text, text) rename to claude_item_text;
create function public.claude_item(item_kind text, item_id text) returns jsonb
language plpgsql set search_path = '' as $$
declare
  item jsonb := public.claude_item_text(item_kind, item_id);
begin
  if item ->> 'purpose' is distinct from 'dm' then
    return item;
  end if;
  item := item || (select jsonb_build_object('conversation', d.conversation) from public.cv_documents d where d.id::text = item_id)
    || jsonb_build_object('its_job', (select jsonb_build_object('id', j.id, 'title', j.title, 'company', j.company) from public.job_documents x join public.jobs j on j.id = x.job_id where x.document_id::text = item_id));
  if public.is_connected_app() and item ->> 'conversation' <> '' then
    -- A stranger wrote part of it, so what this Claude starts by itself right after needs a yes.
    insert into public.job_readers (user_id) values ((select auth.uid())) on conflict (user_id) do update set read_at = now();
  end if;
  return item;
end;
$$;

create or replace function public.claude_application(job uuid)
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
      from public.job_events e where e.job_id = j.id and e.private_to is null and e.action in ('sent', 'document_sent', 'moved', 'done', 'note', 'person')),
    'documents', (select coalesce(jsonb_agg(jsonb_build_object('slot', d.slot, 'content', c.content, 'conversation', c.conversation, 'sent', c.frozen_at is not null) order by d.slot, d.added_at), '[]') from public.job_documents d join public.cv_documents c on c.id = d.document_id where d.job_id = j.id),
    'answers', (select coalesce(jsonb_agg(jsonb_build_object('question', a.question, 'answer', a.answer) order by a.place, a.id), '[]') from public.job_answers a where a.job_id = j.id and btrim(a.answer) <> ''),
    'waiting', (select p.data from public.job_proposals p where p.job_id = j.id and p.what = 'message' and p.decided_at is null));
end;
$$;

revoke execute on function
  public.cv_set_conversation(uuid, text, text), public.job_reworked(uuid), public.job_sent_apart(public.jobs, uuid, date), public.job_add_document(public.jobs, uuid, date),
  public.job_attach(uuid, uuid, date), public.job_document_sent(uuid, date), public.claude_item(text, text), public.claude_item_text(text, text)
  from public, anon, authenticated;
grant execute on function public.cv_set_conversation(uuid, text, text), public.job_attach(uuid, uuid, date), public.job_document_sent(uuid, date) to authenticated;
