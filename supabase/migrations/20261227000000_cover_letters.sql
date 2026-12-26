-- Cover letters, in the same library, editor and history as the CVs. `kind` still says whether
-- something is a document or a layout, and `purpose` what it's for. A letter only takes a layout
-- made for letters, and never goes on the site.
--
-- A letter can also be only text, for an email or a form's box: plain words instead of Typst
-- code, with no layout and no page.

alter table public.cv_documents
  add column purpose text not null default 'cv' check (purpose in ('cv', 'letter')),
  add column is_text boolean not null default false,
  add constraint cv_documents_text check (not is_text or (kind = 'cv' and purpose = 'letter' and layout_id is null)),
  add constraint cv_documents_letter_not_on_site check (purpose = 'cv' or site_path is null);
-- Said by whoever makes one, or worked out below.
alter table public.cv_documents alter column purpose drop default, alter column is_text drop default;

grant insert (purpose, is_text), update (purpose) on public.cv_documents to authenticated;

-- A new one that doesn't say what it's for is like the one it's a copy of, or like its layout. A
-- layout for letters defines letter(), where one for CVs defines cv().
create function public.cv_keep_purpose()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  layout_purpose text := (select l.purpose from public.cv_documents l where l.id = new.layout_id);
begin
  if tg_op = 'INSERT' then
    new.is_text := coalesce(new.is_text, (select d.is_text from public.cv_documents d where d.id = new.copied_from), false);
    new.purpose := coalesce(new.purpose, case when new.is_text then 'letter' end, (select d.purpose from public.cv_documents d where d.id = new.copied_from), layout_purpose,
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
create trigger cv_keep_purpose
  before insert or update of purpose, is_text, layout_id on public.cv_documents
  for each row execute function public.cv_keep_purpose();
create trigger cv_documents_announce_purpose
  after update of purpose on public.cv_documents
  for each row execute function public.cv_announce();
revoke execute on function public.cv_keep_purpose() from public, anon, authenticated;

create or replace function public.cv_put_on_site(doc uuid, path text, version int, layout_version int, base text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents;
begin
  if not public.cv_can_use() then
    raise exception 'Only an Admin can put a CV on the site' using errcode = '42501';
  end if;
  select * into d from public.cv_documents where id = doc for no key update;
  if not found or d.kind <> 'cv' or d.purpose <> 'cv' then
    raise exception 'Only a CV can go on the site' using errcode = '22023';
  end if;
  update public.cv_versions v set pinned = true
    where v.document_id = doc and v.number = cv_put_on_site.version;
  if not found then
    raise exception 'Someone changed this CV meanwhile. Look at it again first.' using errcode = '55000';
  end if;
  update public.cv_versions v set pinned = true
    where v.document_id = d.layout_id and v.number = cv_put_on_site.layout_version;
  if d.layout_id is not null and not found then
    raise exception 'Someone changed the layout meanwhile. Look at the CV again first.' using errcode = '55000';
  end if;

  insert into public.portfolio_changes (path, kind, base_sha, cv_id, cv_version, cv_layout_id, cv_layout_version)
    values (cv_put_on_site.path, 'file', base, doc, cv_put_on_site.version, d.layout_id, cv_put_on_site.layout_version)
    on conflict on constraint portfolio_changes_pkey do update
    set kind = 'file', content = null, base_sha = excluded.base_sha, cv_id = excluded.cv_id, cv_version = excluded.cv_version,
        cv_layout_id = excluded.cv_layout_id, cv_layout_version = excluded.cv_layout_version;
  perform public.portfolio_set_ready(array[cv_put_on_site.path], true);
end;
$$;

-- What each card on the Changes page is about.
create or replace function public.cv_waiting()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(e) || jsonb_build_object('name', d.name, 'kind', d.kind, 'purpose', d.purpose, 'version', d.version) order by d.name), '[]')
  from public.cv_edits e join public.cv_documents d on d.id = e.document_id;
$$;

-- For Claude -----------------------------------------------------------------------------------

-- A text has no page to draw.
create or replace function public.claude_drawn(doc uuid)
returns table (id uuid, name text, version int, layout_version int, is_checked boolean)
language sql
stable
set search_path = ''
as $$
  select d.id, d.name, d.version, l.version, c.document_id is not null
  from public.cv_documents d
  left join public.cv_documents l on l.id = d.layout_id
  left join public.claude_checks c on c.document_id = d.id and c.version = d.version and c.layout_version is not distinct from l.version
  where d.kind = 'cv' and not d.is_text and (d.id = doc or d.layout_id = doc) and d.status <> 'trashed' and d.frozen_at is null;
$$;

-- The connector's functions say what a document is for, and claude_create() can make a text with
-- {"text_only": true}. Nothing else in them changed.
create or replace function public.claude_item(item_kind text, item_id text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  d public.cv_documents;
  c public.portfolio_changes;
begin
  if item_kind = 'post' then
    select * into c from public.portfolio_changes x where x.path = 'src/content/games/' || item_id || '.mdx' for update;
    return jsonb_build_object(
      'kind', 'post', 'id', item_id, 'name', item_id, 'version', coalesce(c.updated_at::text, 'original'), 'content', c.content, 'deleted', coalesce(c.kind = 'delete', false),
      'comments', (
        select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'quote', n.quote, 'body', n.body, 'by', m.display_name, 'answers', (
          select coalesce(jsonb_agg(jsonb_build_object('body', a.body, 'by', w.display_name, 'through_claude', a.through_claude) order by a.created_at), '[]')
          from public.portfolio_notes a left join public.portfolio_members w on w.user_id = a.author where a.reply_to = n.id)) order by n.place nulls first, n.created_at), '[]')
        from public.portfolio_notes n left join public.portfolio_members m on m.user_id = n.author
        where n.game = item_id and n.reply_to is null and not n.done));
  end if;

  select * into d from public.cv_documents x where x.id::text = item_id and x.kind = item_kind for update;
  if not found then
    raise exception 'There''s no % with the id %', case item_kind when 'cv' then 'CV' else 'layout' end, item_id using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'kind', d.kind, 'id', d.id, 'name', d.name, 'version', d.version::text, 'content', d.content, 'for_job', d.for_job, 'purpose', d.purpose, 'text_only', d.is_text,
    'deleted', d.status = 'trashed', 'sent', d.frozen_at is not null,
    'category', (select g.name from public.cv_categories g where g.id = d.category_id),
    'folder', (select f.name from public.cv_folders f where f.id = d.folder_id),
    'tags', d.tags, 'template', d.is_template,
    'layout_name', (select l.name from public.cv_documents l where l.id = d.layout_id),
    'layout', case when d.frozen_at is null then (select l.content from public.cv_documents l where l.id = d.layout_id) else nullif(d.frozen_layout, '') end,
    'used_by', case d.kind when 'layout' then public.cv_used_by(d.id) else '{}' end,
    'own_files', (select coalesce(jsonb_agg(jsonb_build_object('path', f.path, 'object', f.object, 'size', f.size) order by f.path), '[]') from public.cv_files f where f.document_id = d.id and f.removed_in is null),
    'comments', (
      select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'quote', n.quote, 'body', n.body, 'by', m.display_name, 'answers', (
        select coalesce(jsonb_agg(jsonb_build_object('body', a.body, 'by', w.display_name, 'through_claude', a.through_claude) order by a.created_at), '[]')
        from public.cv_notes a left join public.portfolio_members w on w.user_id = a.author where a.reply_to = n.id)) order by n.from_pos nulls first, n.created_at), '[]')
      from public.cv_notes n left join public.portfolio_members m on m.user_id = n.author
      where n.document_id = d.id and n.reply_to is null and not n.done));
end;
$$;

create or replace function public.claude_list(request uuid, item_kind text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  if item_kind = 'post' then
    return jsonb_build_object('items', (
      select coalesce(jsonb_agg(jsonb_build_object('path', c.path, 'kind', c.kind, 'content', c.content, 'version', c.updated_at::text, 'base_sha', c.base_sha)), '[]')
      from public.portfolio_changes c where c.path like 'src/content/games/%' or c.path = 'src/config/tags.json'));
  end if;
  return jsonb_build_object(
    'items', (
      select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name, 'status', d.status, 'sent', d.frozen_at is not null, 'for_job', d.for_job, 'purpose', d.purpose, 'text_only', d.is_text,
        'category', g.name, 'folder', f.name, 'tags', d.tags, 'template', d.is_template, 'layout_name', l.name, 'updated_at', d.updated_at,
        'used_by', case d.kind when 'layout' then public.cv_used_by(d.id) else '{}' end) order by d.status, d.name), '[]')
      from public.cv_documents d
      left join public.cv_categories g on g.id = d.category_id left join public.cv_folders f on f.id = d.folder_id left join public.cv_documents l on l.id = d.layout_id
      where d.kind = item_kind and d.status <> 'trashed'),
    'categories', (select coalesce(jsonb_agg(g.name order by g.name), '[]') from public.cv_categories g),
    'folders', (select coalesce(jsonb_agg(f.name order by f.name), '[]') from public.cv_folders f));
end;
$$;

create or replace function public.claude_done(request uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'kind', a.kind, 'item', a.item, 'name', a.name, 'affects', a.affects, 'made_at', a.made_at,
    'settled_at', a.settled_at, 'reverted_at', a.reverted_at, 'reverted_by', a.reverted_by, 'is_gone', a.after is null and a.before is null,
    'for_job', coalesce((select d.for_job from public.cv_documents d where d.id::text = a.item), false),
    'purpose', (select d.purpose from public.cv_documents d where d.id::text = a.item),
    'is_text', coalesce(a.before ? 'content' and a.after ? 'content', false),
    'before', case when a.action in ('rename', 'details', 'layout') then a.before - 'content' end,
    'after', case when a.action in ('rename', 'details', 'layout') then a.after - 'content' when a.action = 'create' and a.kind <> 'post' then a.after - 'content' end) order by a.id), '[]')
  from public.claude_actions a where a.request_id = request;
$$;

create or replace function public.claude_create(request uuid, item_kind text, new_id uuid, name text, body text default null, details jsonb default '{}', copy_of uuid default null, files jsonb default '[]', left_to_do text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  has jsonb := public.claude_details(details);
  layout uuid;
  words text := body;
  is_text boolean := (details ->> 'text_only')::boolean;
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
  insert into public.cv_documents (id, kind, is_text, name, content, layout_id, category_id, folder_id, tags, is_template, for_job, copied_from, copied_version)
    values (new_id, item_kind, is_text, btrim(name), words, layout,
      case when has ? 'category' then (has ->> 'category')::uuid else d.category_id end,
      case when has ? 'folder' then (has ->> 'folder')::uuid else d.folder_id end,
      case when has ? 'tags' then array(select jsonb_array_elements_text(has -> 'tags')) else coalesce(d.tags, '{}') end,
      coalesce((has ->> 'template')::boolean, false), coalesce(d.for_job, false), d.id, d.version);
  insert into public.cv_files (document_id, path, object, size, added_in, added_by)
    select new_id, f.path, x.file ->> 'object', f.size, 1, (select auth.uid())
    from jsonb_array_elements(files) x (file) join public.cv_files f on f.document_id = d.id and f.removed_in is null and f.path = x.file ->> 'path'
    where x.file ->> 'object' ~ ('^' || new_id || '/files/[0-9a-f-]{36}$');
  if (select count(*) from public.cv_files f where f.document_id = new_id) <> (select count(*) from public.cv_files f where f.document_id = d.id and f.removed_in is null) then
    raise exception 'The files changed while they were being copied. Try again.' using errcode = '40001';
  end if;
  perform public.claude_record(r.id, 'create', item_kind, new_id::text, btrim(name), '{}', jsonb_strip_nulls(jsonb_build_object('content', words, 'copy_of', d.name)), left_to_do);
end;
$$;
