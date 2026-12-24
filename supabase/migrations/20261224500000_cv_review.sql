-- Edits to a CV's or a layout's Typst code go through review on the Changes page, like the
-- edits to a game do. They have a table of their own and not a row in portfolio_changes,
-- because those get committed to the site's public repo and a CV's code never leaves here.
-- There's nothing to publish either: approving is the last step, and says that this is the
-- text everyone agreed on.
--
-- cv_documents.approved_version is that text. A document that isn't what it was then has a row
-- here, put and taken off by a trigger. It starts out as the text the document was made with,
-- so a copy's edits are what makes it different from the original.

-- What's made for a job application stays out of this. All of a job gets reviewed together,
-- with the job. The job tool marks its documents, and nothing in the panel does.

alter table public.cv_documents add column for_job boolean not null default false;
alter table public.cv_documents add column approved_version int;
update public.cv_documents set approved_version = version;
alter table public.cv_documents alter column approved_version set not null;

create table public.cv_edits (
  document_id uuid primary key references public.cv_documents (id) on delete cascade,
  -- Who edited it last and when, to the minute.
  updated_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  ready_at timestamptz,
  ready_by uuid references auth.users (id) on delete set null,
  -- A send-back stays until it's marked ready again.
  review_note text check (char_length(review_note) <= 1000),
  noted_by uuid references auth.users (id) on delete set null,
  noted_at timestamptz
);
alter table public.cv_edits enable row level security;
revoke all on public.cv_edits from anon, authenticated;
grant select on public.cv_edits to authenticated;
create policy "admins read cv edits" on public.cv_edits for select to authenticated using ((select public.cv_can_use()));

-- The text it starts with ------------------------------------------------------------------

create function public.cv_start_approved()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.approved_version := new.version;
  return new;
end;
$$;
create trigger cv_documents_start_approved
  before insert on public.cv_documents
  for each row execute function public.cv_start_approved();

-- The approved text stays in the history, to compare with and go back to.
create function public.cv_keep_approved()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.cv_versions v set pinned = true where v.document_id = new.id and v.number = new.approved_version;
  return null;
end;
$$;
-- After cv_after_insert, which starts the history: triggers run in the order of their names.
create trigger cv_documents_keep_approved
  after insert or update of approved_version on public.cv_documents
  for each row execute function public.cv_keep_approved();
update public.cv_versions v set pinned = true
  from public.cv_documents d where v.document_id = d.id and v.number = d.approved_version;

-- What's waiting ---------------------------------------------------------------------------

-- True when a document's text and files are now what they were at `version`.
create function public.cv_same(doc uuid, version int)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.cv_documents d where d.id = doc and d.version = cv_same.version)
    or (
      exists (
        select 1 from public.cv_documents d
        join public.cv_versions v on v.document_id = d.id and v.number = cv_same.version
        where d.id = doc and v.content = d.content)
      and not exists (
        select from public.cv_files f where f.document_id = doc
        group by f.path, f.object
        having bool_or(f.removed_in is null) <> bool_or(f.added_in <= cv_same.version and (f.removed_in is null or f.removed_in > cv_same.version)))
    );
$$;

-- An edit puts the document's row here and takes a ready mark off it. Undoing the edits, sending
-- the CV, throwing it away or marking it as a job's takes the row off. Every open panel hears about each save of a row,
-- so while someone types it's saved once a minute.
create function public.cv_track_edits()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.for_job or new.frozen_at is not null or new.status = 'trashed' or public.cv_same(new.id, new.approved_version) then
    delete from public.cv_edits e where e.document_id = new.id;
  elsif new.version <> old.version then
    insert into public.cv_edits as e (document_id, updated_by) values (new.id, new.updated_by)
      on conflict (document_id) do update
      set updated_by = excluded.updated_by, updated_at = now(), ready_at = null, ready_by = null
      where e.ready_at is not null or e.updated_at < now() - interval '1 minute';
  else
    -- Back from the trash with its edits, or no longer a job's.
    insert into public.cv_edits (document_id, updated_by, updated_at) values (new.id, new.updated_by, new.updated_at)
      on conflict (document_id) do nothing;
  end if;
  return null;
end;
$$;
create trigger cv_documents_track_edits
  after update of version, status, frozen_at, for_job on public.cv_documents
  for each row when ((new.version, new.status, new.frozen_at, new.for_job) is distinct from (old.version, old.status, old.frozen_at, old.for_job))
  execute function public.cv_track_edits();

-- On the channel every open panel is in already. Editors are in it too, so it names nothing.
create function public.cv_announce_edits()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform realtime.send('{}', 'cvs', 'posts', true);
  return null;
end;
$$;
create trigger cv_edits_announce
  after insert or delete or update on public.cv_edits
  for each row execute function public.cv_announce_edits();

-- The panel's steps ------------------------------------------------------------------------

-- The cards, with the version each document is at.
create function public.cv_waiting()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(e) || jsonb_build_object('name', d.name, 'kind', d.kind, 'version', d.version) order by d.name), '[]')
  from public.cv_edits e join public.cv_documents d on d.id = e.document_id;
$$;

-- Locks a document whose edits are waiting. The document first, which is the order an edit
-- takes them in.
create function public.cv_lock_edits(doc uuid)
returns public.cv_documents
language plpgsql
set search_path = ''
as $$
declare
  d public.cv_documents;
begin
  if not public.cv_can_use() then
    raise exception 'Only an Admin can review CVs' using errcode = '42501';
  end if;
  select * into d from public.cv_documents where id = doc for no key update;
  if not exists (select 1 from public.cv_edits e where e.document_id = doc) then
    raise exception 'This CV has no edits waiting anymore' using errcode = 'P0002';
  end if;
  return d;
end;
$$;

create function public.cv_set_ready(doc uuid, ready boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.cv_lock_edits(doc);
  update public.cv_edits e
    set ready_at = case when ready then now() end, ready_by = case when ready then (select auth.uid()) end,
        review_note = case when not ready then e.review_note end,
        noted_by = case when not ready then e.noted_by end,
        noted_at = case when not ready then e.noted_at end
    where e.document_id = doc;
end;
$$;

-- `seen` is the version that was on the screen, so nobody approves a text they never read.
create function public.cv_approve(doc uuid, seen int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents := public.cv_lock_edits(doc);
begin
  if d.version is distinct from seen then
    raise exception 'Someone changed % while you were reading it. Look at the new version first.', d.name using errcode = '55000';
  end if;
  update public.cv_documents set approved_version = seen where id = doc;
  delete from public.cv_edits e where e.document_id = doc;
end;
$$;

create function public.cv_send_back(doc uuid, note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.cv_lock_edits(doc);
  update public.cv_edits e
    set ready_at = null, ready_by = null, review_note = nullif(btrim(note), ''), noted_by = (select auth.uid()), noted_at = now()
    where e.document_id = doc;
end;
$$;

revoke execute on function
  public.cv_start_approved(), public.cv_keep_approved(), public.cv_same(uuid, int), public.cv_track_edits(), public.cv_announce_edits(),
  public.cv_lock_edits(uuid), public.cv_waiting(), public.cv_set_ready(uuid, boolean), public.cv_approve(uuid, int), public.cv_send_back(uuid, text)
  from public, anon, authenticated;
grant execute on function public.cv_waiting(), public.cv_set_ready(uuid, boolean), public.cv_approve(uuid, int), public.cv_send_back(uuid, text) to authenticated;
