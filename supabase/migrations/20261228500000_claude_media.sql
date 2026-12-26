-- The rest of what Claude can do with the site's files, for a request: see the pictures that are too big for
-- an answer, delete a picture, add a clip, change the picture behind the header, and ask for a CV's PDF on
-- the site. All of it is saved changes like any other, so it waits on the Changes page until people approve and
-- publish it.

-- Seeing a big picture --------------------------------------------------------------------------------------

-- A small copy of each picture that's too big for one of Claude's answers. The connector can't make one, so
-- an open panel does. `version` is the file's SHA on the draft, or when its upload was saved.
create table public.claude_views (
  path text primary key check (public.portfolio_path_role(path) is not null),
  version text not null,
  type text not null check (type in ('image/webp', 'image/jpeg')),
  -- In base64.
  content text not null check (char_length(content) <= 120000),
  made_at timestamptz not null default now()
);
alter table public.claude_views enable row level security;
revoke all on public.claude_views from anon, authenticated;

create function public.claude_views_made()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the panel makes these' using errcode = '42501';
  end if;
  return (select coalesce(jsonb_object_agg(v.path, v.version), '{}') from public.claude_views v);
end;
$$;

-- Keeps one. Without a SHA it's of the upload saved at `saved_at`, if that's still the one there.
create function public.claude_keep_view(path text, sha text, saved_at timestamptz, type text, content text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  of_version text := coalesce(sha, (select c.updated_at::text from public.portfolio_changes c where c.path = claude_keep_view.path and c.kind = 'file' and c.updated_at = saved_at));
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the panel makes these' using errcode = '42501';
  end if;
  if of_version is not null then
    insert into public.claude_views as v (path, version, type, content) values (claude_keep_view.path, of_version, claude_keep_view.type, claude_keep_view.content)
      on conflict on constraint claude_views_pkey do update set version = excluded.version, type = excluded.type, content = excluded.content, made_at = now();
  end if;
end;
$$;

create function public.claude_view(path text, version text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins of the panel can read this' using errcode = '42501';
  end if;
  return (select jsonb_build_object('type', v.type, 'content', v.content) from public.claude_views v where v.path = claude_view.path and v.version = claude_view.version);
end;
$$;

-- As it was, without the kinds that aren't documents, whose ids don't read as one.
create or replace function public.claude_to_check()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select case when public.cv_can_use() and not public.is_connected_app() then coalesce(array_agg(distinct d.id), '{}') else '{}' end
  from (
    select distinct c.id from public.claude_actions a join public.cv_documents c on c.id::text = a.item
    where a.kind in ('cv', 'layout') and a.action <> 'delete' and a.made_at > now() - interval '10 minutes') changed
  join lateral public.claude_drawn(changed.id) d on not d.is_checked;
$$;

-- Files for a request --------------------------------------------------------------------------------------

-- Clips are too big for the request itself, so they wait here until Claude adds them to the media.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('claude-files', 'claude-files', false, 12582912, array['video/mp4']);
create policy "admins read files for Claude" on storage.objects for select to authenticated
  using (bucket_id = 'claude-files' and (select public.cv_can_use()));
create policy "admins send files to Claude" on storage.objects for insert to authenticated
  with check (bucket_id = 'claude-files' and (select public.cv_can_use()) and name ~ '^[0-9a-f-]{36}\.mp4$');
create policy "admins drop files for Claude" on storage.objects for delete to authenticated
  using (bucket_id = 'claude-files' and (select public.cv_can_use()));

-- The clips no request has anymore, for an open panel to delete. A day is more than it takes to send one.
create function public.claude_old_files()
returns text[]
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the panel cleans these up' using errcode = '42501';
  end if;
  return array(
    select o.name from storage.objects o where o.bucket_id = 'claude-files' and o.created_at < now() - interval '1 day'
      and not exists (select 1 from public.claude_requests r, jsonb_array_elements(r.files) f (file) where f.file ->> 'object' = o.name));
end;
$$;

-- A request from a chat can take more of them, since it's for everything asked there.
alter table public.claude_requests
  drop constraint claude_requests_files_check,
  add constraint claude_requests_files_check check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) <= 20 and octet_length(files::text) <= 8000000);

-- Adds a file to a request that a chat started. Claude gets to it by its place, so none is ever taken out.
create function public.claude_attach(request uuid, file jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests;
begin
  if public.is_connected_app() then
    raise exception 'Only a person sends files along' using errcode = '42501';
  end if;
  select * into r from public.claude_requests q where q.id = request and q.asked_by = (select auth.uid()) for update;
  if not found or not public.cv_can_use() then
    raise exception 'Only who asked for this can add files to it' using errcode = '42501';
  elsif r.stopped_at is not null then
    raise exception 'This request was stopped' using errcode = '55000';
  elsif jsonb_array_length(r.files) = 20 or octet_length(r.files::text) + octet_length(file::text) > 7900000 then
    raise exception 'No more files fit in this request. Ask Claude to add these ones first, and then to start another request for the rest.' using errcode = '22023';
  end if;
  update public.claude_requests q set files = q.files || jsonb_build_array(file) where q.id = r.id;
end;
$$;

-- What came along with a request, by name.
create function public.claude_files(request uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('name', f.file ->> 'name', 'type', f.file ->> 'type') order by f.place), '[]')
  from public.claude_requests r, jsonb_array_elements(r.files) with ordinality as f (file, place)
  where r.id = request and public.cv_can_use();
$$;

-- As it was, and for a clip it's where the clip is waiting.
create or replace function public.claude_picture(request uuid, place int)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  file jsonb := r.files -> (place - 1);
begin
  if place < 1 or file is null then
    raise exception 'This request has no file %. A picture or a clip has to come with the request, attached in the panel.', place using errcode = 'P0002';
  end if;
  return coalesce(file ->> 'object', file ->> 'full', case file ->> 'type' when 'image/webp' then file ->> 'content' end);
end;
$$;

-- The media ------------------------------------------------------------------------------------------------

-- As it was, and a clip too.
create or replace function public.claude_media(request uuid, item text, left_to_do text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  file text := public.claude_path('media', item);
begin
  if item !~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+([_-][a-z0-9]+)*\.(webp|mp4)$' then
    raise exception 'A picture or a clip goes in the folder of a game or in shared, like snake/win.webp' using errcode = '22023';
  end if;
  perform public.claude_record(r.id, 'create', 'media', item, item, jsonb_build_object(file, null), jsonb_build_object(file, jsonb_build_object('kind', 'file')), left_to_do);
  insert into public.portfolio_changes (path, kind) values (file, 'file') on conflict (path) do nothing;
  if not found then
    raise exception 'Nothing was added. There''s a saved change to % already.', item using errcode = '23505';
  end if;
end;
$$;

-- The saved pages that name a picture or a clip.
create function public.claude_named_in(item text)
returns text
language sql
stable
set search_path = ''
as $$
  select string_agg(regexp_replace(c.path, 'src/content/games/|\.mdx', '', 'g'), ', ' order by c.path)
  from public.portfolio_changes c where c.kind = 'text' and c.path like 'src/content/games/%.mdx' and position(item in c.content) > 0;
$$;

-- Deletes a picture or a clip no page uses, as a saved change. `sha` is the draft's file. The connector looked
-- through the draft's pages, and this looks through the saved ones. Gives the upload that's left over when
-- it was one this request added, which goes away as if it had been reverted.
create function public.claude_media_delete(request uuid, item text, sha text, left_to_do text default null)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  file text := public.claude_path('media', item);
  c public.portfolio_changes;
  own public.claude_actions;
begin
  if item !~ '^[a-z0-9]+(-[a-z0-9]+)*(/[a-z0-9]+([_-][a-z0-9]+)*)?\.(webp|mp4)$' then
    raise exception 'There''s no picture or clip at %', item using errcode = '22023';
  end if;
  lock table public.portfolio_changes in share row exclusive mode;
  if public.claude_named_in(item) is not null then
    raise exception 'Nothing was deleted. % is used in %. Take it out of there first.', item, public.claude_named_in(item) using errcode = '55000';
  end if;
  select * into c from public.portfolio_changes x where x.path = file;
  if c.path is not null then
    select * into own from public.claude_actions a where a.request_id = r.id and a.kind = 'media' and a.item = claude_media_delete.item and a.action = 'create' and a.reverted_at is null and a.settled_at is null;
    if own.id is null or not public.claude_is_own(c, 'media') then
      raise exception 'Nothing was deleted. % has a change waiting on the Changes page, and only a person decides about that one.', item using errcode = '55000';
    end if;
    perform public.claude_put_back(own, false);
    update public.claude_actions a set settled_at = coalesce(a.settled_at, now()), reverted_at = now(), reverted_by = (select auth.uid()) where a.id = own.id;
    return file;
  elsif sha is null then
    raise exception 'There''s no picture or clip at %', item using errcode = 'P0002';
  end if;
  perform public.claude_record(r.id, 'delete', 'media', item, item, jsonb_build_object(file, null), jsonb_build_object(file, jsonb_build_object('kind', 'delete')), left_to_do);
  insert into public.portfolio_changes (path, kind, base_sha) values (file, 'delete', sha);
  return null;
end;
$$;

-- Whether this request can put a file at a path: nothing waits there, or only what the request put there
-- itself. Someone else's upload would be gone for good.
create function public.claude_check_free(request uuid, kind text, item text)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  c public.portfolio_changes;
begin
  select * into c from public.portfolio_changes x where x.path = public.claude_path(claude_check_free.kind, claude_check_free.item);
  if not found then
    return true;
  elsif public.claude_is_own(c, claude_check_free.kind) and exists (select 1 from public.claude_actions a where a.request_id = request and a.kind = claude_check_free.kind and a.item = claude_check_free.item and a.reverted_at is null and a.settled_at is null) then
    return false;
  end if;
  raise exception 'Nothing was changed. Another one waits on the Changes page already, and the person has to publish or discard it first.' using errcode = '55000';
end;
$$;

-- Another picture behind the header. The connector asks with `is_ready` false before it uploads it over the
-- one that's there, and saves it with true.
create function public.claude_background(request uuid, sha text, is_ready boolean, left_to_do text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  file text := public.claude_path('site', 'background');
  is_first boolean := public.claude_check_free(r.id, 'site', 'background');
begin
  perform public.claude_check_hold(r.id, 'edit', 'site', 'background');
  if not is_ready then
    return;
  end if;
  if is_first then
    perform public.claude_record(r.id, 'edit', 'site', 'background', 'background', jsonb_build_object(file, null), jsonb_build_object(file, jsonb_build_object('kind', 'file')), left_to_do);
    insert into public.portfolio_changes (path, kind, base_sha) values (file, 'file', sha);
  else
    update public.portfolio_changes c set kind = 'file' where c.path = file;
    update public.claude_requests q set saves = q.saves + 1, finished_at = null where q.id = r.id;
  end if;
end;
$$;

-- A CV's PDF on the site -----------------------------------------------------------------------------------

-- What Claude asked to put on the site. Only a panel can make a PDF, so this waits for whoever asked to have
-- theirs open. It isn't on the site then either: it's a saved change, in review.
create table public.claude_pdfs (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.claude_requests (id) on delete cascade,
  document_id uuid not null references public.cv_documents (id) on delete cascade,
  -- Which one of the site's CVs it replaces.
  role text not null check (role ~ '^[a-z0-9-]{1,40}$'),
  path text not null check (path ~ '^public/[A-Za-z0-9_-]+\.pdf$' and public.portfolio_path_role(path) is not null),
  asked_at timestamptz not null default now(),
  -- When a panel started on it, so two don't.
  taken_at timestamptz,
  done_at timestamptz,
  -- The version of the CV that's in the PDF.
  version int,
  -- Why it can't go there. Null when it did.
  problem text check (char_length(problem) <= 4000),
  -- What the checks want a person to look at.
  notes text not null default '' check (char_length(notes) <= 4000)
);
create unique index claude_pdfs_open on public.claude_pdfs (path) where done_at is null;
alter table public.claude_pdfs enable row level security;
revoke all on public.claude_pdfs from anon, authenticated;
grant select on public.claude_pdfs to authenticated;
create policy "admins read the PDFs Claude asked for" on public.claude_pdfs for select to authenticated using ((select public.cv_can_use()));
create trigger claude_pdfs_announce
  after insert or delete or update on public.claude_pdfs
  for each statement execute function public.portfolio_announce('claude');

-- Whether a file that waits is the one Claude put there, and not one that a person put over it. A PDF is
-- made by the panel, so it's told by its CV.
create function public.claude_is_own(c public.portfolio_changes, kind text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case kind when 'pdf' then exists (select 1 from public.claude_pdfs p where p.path = c.path and p.document_id = c.cv_id and p.version = c.cv_version and p.done_at is not null and p.problem is null) else c.through_claude end;
$$;

create function public.claude_pdf_ask(request uuid, doc uuid, role text, path text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  made uuid;
begin
  if r.job_id is not null then
    raise exception 'Nothing was asked. A request about a job only changes that job''s own CV, letter and answers.' using errcode = '42501';
  end if;
  select * into d from public.cv_documents x where x.id = doc;
  if not found or d.kind <> 'cv' or d.purpose <> 'cv' or d.is_text or d.status = 'trashed' or d.for_job then
    raise exception 'Nothing was asked. Only a CV of the library goes on the site, not a letter, a layout or a job''s CV.' using errcode = '22023';
  end if;
  perform public.claude_check_hold(r.id, 'edit', 'pdf', path);
  perform public.claude_check_free(r.id, 'pdf', path);
  -- Asking again takes the place of one nobody made yet.
  delete from public.claude_pdfs p where p.path = claude_pdf_ask.path and p.done_at is null and p.request_id = r.id;
  begin
    insert into public.claude_pdfs (request_id, document_id, role, path) values (r.id, doc, claude_pdf_ask.role, claude_pdf_ask.path) returning id into made;
  exception when unique_violation then
    raise exception 'Nothing was asked. Another request asked for that PDF already, and waits for a panel to make it.' using errcode = '55000';
  end;
  return made;
end;
$$;

-- Where it stands, and whether this person has the panel open to make it.
create function public.claude_pdf(request uuid, pdf uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  return (
    select jsonb_build_object('is_done', p.done_at is not null, 'problem', p.problem, 'notes', p.notes,
      'is_open', exists (select 1 from public.portfolio_members m where m.user_id = r.asked_by and m.seen_at > now() - interval '2 minutes'))
    from public.claude_pdfs p where p.id = pdf and p.request_id = r.id);
end;
$$;

-- For the panel: takes one that waits for this person. One that a closed panel left halfway is free again
-- after a while.
create function public.claude_pdf_take()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.claude_pdfs;
begin
  if not public.cv_can_use() or public.is_connected_app() then
    return null;
  end if;
  select x.* into p from public.claude_pdfs x join public.claude_requests r on r.id = x.request_id
    where x.done_at is null and r.asked_by = (select auth.uid()) and r.stopped_at is null and (x.taken_at is null or x.taken_at < now() - interval '3 minutes')
    order by x.asked_at limit 1 for update of x skip locked;
  if not found then
    return null;
  end if;
  update public.claude_pdfs x set taken_at = now() where x.id = p.id;
  return jsonb_build_object('id', p.id, 'document_id', p.document_id, 'path', p.path);
end;
$$;

-- For the panel: the PDF is uploaded at its path, and goes in review as this person's, or it couldn't be made.
create function public.claude_pdf_made(pdf uuid, version int, layout_version int, base text, notes text default '', problem text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.claude_pdfs;
  r public.claude_requests;
  is_first boolean;
begin
  if public.is_connected_app() then
    raise exception 'Only the panel makes a PDF' using errcode = '42501';
  end if;
  select x.* into p from public.claude_pdfs x join public.claude_requests q on q.id = x.request_id where x.id = pdf and x.done_at is null and q.asked_by = (select auth.uid()) for update of x;
  if not found then
    raise exception 'Nobody waits for this PDF anymore' using errcode = 'P0002';
  end if;
  if problem is null then
    select * into r from public.claude_requests q where q.id = p.request_id;
    is_first := public.claude_check_free(r.id, 'pdf', p.path);
    perform public.cv_put_on_site(p.document_id, p.path, claude_pdf_made.version, claude_pdf_made.layout_version, base);
    if is_first then
      perform public.claude_record(r.id, 'edit', 'pdf', p.path, (select d.name from public.cv_documents d where d.id = p.document_id), jsonb_build_object(p.path, null), jsonb_build_object(p.path, jsonb_build_object('kind', 'file')));
      -- Claude can be done by the time a panel is opened, and that isn't Claude going on.
      update public.claude_requests q set finished_at = r.finished_at where q.id = r.id;
    end if;
  end if;
  update public.claude_pdfs x set done_at = now(), version = claude_pdf_made.version, notes = claude_pdf_made.notes, problem = claude_pdf_made.problem where x.id = p.id;
end;
$$;

-- Whether that PDF can be uploaded now, asked right before, since it goes over the file that's there.
create function public.claude_pdf_free(pdf uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.claude_pdfs;
begin
  select x.* into p from public.claude_pdfs x join public.claude_requests q on q.id = x.request_id where x.id = pdf and x.done_at is null and q.asked_by = (select auth.uid());
  if not found then
    raise exception 'Nobody waits for this PDF anymore' using errcode = 'P0002';
  end if;
  perform public.claude_check_free(p.request_id, 'pdf', p.path);
end;
$$;

-- As it was, and with what became of the PDFs it asked for.
alter function public.claude_open(uuid) rename to claude_open_saved;
create function public.claude_open(request uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.claude_open_saved(request) || jsonb_build_object('pdfs', (
    select coalesce(jsonb_agg(jsonb_build_object('role', p.role, 'name', d.name, 'is_done', p.done_at is not null, 'problem', p.problem, 'notes', p.notes) order by p.asked_at), '[]')
    from public.claude_pdfs p join public.cv_documents d on d.id = p.document_id where p.request_id = request));
end;
$$;

-- Taking back ----------------------------------------------------------------------------------------------

-- As it was for the rest, and a file that was put on the site goes back to the one the site has.
alter function public.claude_put_back(public.claude_actions, boolean) rename to claude_put_back_saved;
create function public.claude_put_back(a public.claude_actions, force boolean)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  c public.portfolio_changes;
begin
  if not (a.kind in ('pdf', 'media') or (a.kind = 'site' and a.item = 'background')) then
    return public.claude_put_back_saved(a, force);
  end if;
  select * into c from public.portfolio_changes x where x.path = public.claude_path(a.kind, a.item) for update;
  if found and not force and not public.claude_is_own(c, a.kind) then
    return jsonb_build_object('action', a.id, 'name', a.name, 'what', 'file');
  elsif a.kind = 'media' and a.action = 'create' then
    return public.claude_put_back_saved(a, force);
  end if;
  if c.path is null then
    raise exception '"%" was published or thrown away since, so there''s nothing to put back here. The History page has the one from before.', a.name using errcode = '55000';
  elsif c.kind <> (a.after -> c.path ->> 'kind') then
    raise exception 'Someone changed "%" after Claude. Its card on the Changes page has what waits now.', a.name using errcode = '55000';
  end if;
  delete from public.portfolio_changes x where x.path = c.path;
  return null;
end;
$$;

revoke execute on function
  public.claude_open(uuid), public.claude_open_saved(uuid), public.claude_views_made(), public.claude_keep_view(text, text, timestamptz, text, text), public.claude_view(text, text), public.claude_old_files(), public.claude_attach(uuid, jsonb), public.claude_files(uuid),
  public.claude_named_in(text), public.claude_is_own(public.portfolio_changes, text), public.claude_media_delete(uuid, text, text, text), public.claude_check_free(uuid, text, text), public.claude_background(uuid, text, boolean, text),
  public.claude_pdf_ask(uuid, uuid, text, text), public.claude_pdf(uuid, uuid), public.claude_pdf_take(), public.claude_pdf_made(uuid, int, int, text, text, text), public.claude_pdf_free(uuid),
  public.claude_put_back(public.claude_actions, boolean)
  from public, anon, authenticated;
grant execute on function
  public.claude_open(uuid), public.claude_views_made(), public.claude_keep_view(text, text, timestamptz, text, text), public.claude_view(text, text), public.claude_old_files(), public.claude_attach(uuid, jsonb), public.claude_files(uuid),
  public.claude_media_delete(uuid, text, text, text), public.claude_background(uuid, text, boolean, text),
  public.claude_pdf_ask(uuid, uuid, text, text), public.claude_pdf(uuid, uuid), public.claude_pdf_take(), public.claude_pdf_made(uuid, int, int, text, text, text), public.claude_pdf_free(uuid)
  to authenticated;
