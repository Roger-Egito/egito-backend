-- Emails, apart from the cover letters. Some jobs only ask for one, and until now it was a letter as only text.
-- An email is a document of the library like the others, so it's typed in together, commented on, kept in the
-- history and locked once it's sent. Its text starts with who it's to, its subject and what's attached, a line
-- each, then an empty line and what it says:
--
--   To: jobs@studio.com
--   Cc:
--   Subject: Gameplay Programmer, Roger Egito
--   Attachments: CV for a studio <the document's id>, Cover letter <the document's id>
--
-- What it says has a few marks for its look: **bold**, *italic*, [a link](https://...) and "- " for a bullet.
-- Nothing here sends it. A person copies it to Outlook and does.

alter table public.cv_documents
  drop constraint cv_documents_purpose_check,
  drop constraint cv_documents_text,
  add constraint cv_documents_purpose_check check (purpose in ('cv', 'letter', 'email')),
  add constraint cv_documents_text check (not is_text or (kind = 'cv' and purpose in ('letter', 'email') and layout_id is null)),
  add constraint cv_documents_email check (purpose <> 'email' or is_text);
alter table public.job_documents
  drop constraint job_documents_slot_check,
  add constraint job_documents_slot_check check (slot in ('cv', 'letter', 'text', 'email'));

create or replace function public.cv_keep_purpose() returns trigger
language plpgsql set search_path = '' as $$
declare
  layout_purpose text := (select l.purpose from public.cv_documents l where l.id = new.layout_id);
begin
  if tg_op = 'INSERT' then
    new.is_text := coalesce(new.is_text, case when new.purpose = 'email' then true end, (select d.is_text from public.cv_documents d where d.id = new.copied_from), false);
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

-- With a job ----------------------------------------------------------------------------------------------

create or replace function public.job_add_document(j public.jobs, doc uuid) returns void
language plpgsql set search_path = '' as $$
declare
  d public.cv_documents := public.cv_lock(doc);
  its_slot text := case when d.purpose = 'email' then 'email' when d.is_text then 'text' else d.purpose end;
begin
  perform public.job_check_open(j);
  if d.kind <> 'cv' then
    raise exception 'A layout doesn''t go with a job' using errcode = '22023';
  elsif d.site_path is not null or exists (select 1 from public.portfolio_changes c where c.cv_id = doc) then
    raise exception 'This CV is on the site, or waiting to go there. Copy it, and use the copy for the job.' using errcode = '55000';
  elsif exists (select 1 from public.job_documents x where x.document_id = doc) then
    raise exception 'This belongs to a job already. Copy it, and use the copy for this one.' using errcode = '55000';
  elsif exists (select 1 from public.job_documents x where x.job_id = j.id and x.slot = its_slot) then
    raise exception 'This job has % already. Change that one, or take it off the job first.', case its_slot when 'cv' then 'a CV' when 'letter' then 'a cover letter' when 'email' then 'an email' else 'a letter as text' end using errcode = '23505';
  end if;
  insert into public.job_documents (document_id, job_id, slot) values (doc, j.id, its_slot);
  update public.cv_documents x set for_job = true, folder_id = public.job_folder(j) where x.id = doc;
  perform public.job_log(j.id, 'attached', jsonb_build_object('document', doc, 'name', d.name, 'slot', its_slot));
  perform public.job_touched(j.id);
end;
$$;

-- A letter as text can still become the job's email, which cv_to_email() does.
create or replace function public.job_keep_document() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (new.status = 'trashed' or (new.purpose <> old.purpose and new.purpose <> 'email')) and exists (select 1 from public.job_documents d where d.document_id = new.id) then
    raise exception '"%" is part of a job''s application. Take it off the job first.', new.name using errcode = '55000';
  end if;
  return new;
end;
$$;

-- Makes an email out of a letter that's only text, with its history and its comments. One that starts with its
-- subject keeps it.
create function public.cv_to_email(doc uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  d public.cv_documents := public.cv_lock(doc);
  its_job uuid := (select x.job_id from public.job_documents x where x.document_id = doc);
  head text := E'To: \nCc: \nAttachments: \n' || case when d.content ~* '^subject:' then '' else E'Subject: \n\n' end;
begin
  if not d.is_text or d.purpose <> 'letter' then
    raise exception 'Only a letter that''s just text can become an email' using errcode = '22023';
  elsif exists (select 1 from public.job_documents x where x.job_id = its_job and x.slot = 'email') then
    raise exception 'Its job has an email already. Change that one, or take it off the job first.' using errcode = '23505';
  end if;
  update public.cv_documents x set purpose = 'email' where x.id = doc returning * into d;
  update public.job_documents x set slot = 'email' where x.document_id = doc;
  perform public.cv_commit(d, jsonb_build_array(jsonb_build_array(to_jsonb(array[0]) || to_jsonb(string_to_array(head, E'\n'))) || case when d.content = '' then '[]' else to_jsonb(array[public.cv_length(d.content)]) end), head || d.content, 'files', true);
end;
$$;
revoke execute on function public.cv_to_email(uuid) from public, anon, authenticated;
grant execute on function public.cv_to_email(uuid) to authenticated;

-- For Claude ----------------------------------------------------------------------------------------------

-- As it was, and {"email": true} makes one.
create or replace function public.claude_create(request uuid, item_kind text, new_id uuid, name text, body text default null, details jsonb default '{}', copy_of uuid default null, files jsonb default '[]', left_to_do text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  has jsonb := public.claude_details(details);
  layout uuid;
  words text := body;
  is_email boolean := (details ->> 'email')::boolean;
  is_text boolean := coalesce(is_email, (details ->> 'text_only')::boolean);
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
    values (new_id, item_kind, case when is_email then 'email' end, is_text, btrim(name), words, layout,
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
