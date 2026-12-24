-- Claude can do the whole order: list, read, create, duplicate, rename, change the details of and
-- delete CVs, layouts and game pages, as many as a request needs. Every one of these takes the
-- request, which is what says Claude may, and writes itself down (claude_record). Deleting only
-- hides: a CV goes to the trash, and a game is marked like a person's deletion. A CV that was
-- sent never changes. Publishing, approving and deleting for good stay with people.

-- A layout that CVs use stays ----------------------------------------------------------------

create function public.cv_keep_used_layout()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  users text[] := public.cv_used_by(new.id);
begin
  if cardinality(users) > 0 then
    raise exception 'The layout "%" is in use, so it can''t be deleted. Give these another one first: %', new.name, array_to_string(users, ', ') using errcode = '55000';
  end if;
  return new;
end;
$$;
create trigger cv_keep_used_layout
  before update of status on public.cv_documents
  for each row when (new.kind = 'layout' and new.status = 'trashed' and old.status <> 'trashed')
  execute function public.cv_keep_used_layout();

-- Finding things -----------------------------------------------------------------------------

-- The CVs or layouts there are, without their texts, and the names that details can take. For
-- games, only the ones with a saved change to their page: the connector knows the draft's.
create function public.claude_list(request uuid, item_kind text)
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
      select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name, 'status', d.status, 'sent', d.frozen_at is not null, 'for_job', d.for_job,
        'category', g.name, 'folder', f.name, 'tags', d.tags, 'template', d.is_template, 'layout_name', l.name, 'updated_at', d.updated_at,
        'used_by', case d.kind when 'layout' then public.cv_used_by(d.id) else '{}' end) order by d.status, d.name), '[]')
      from public.cv_documents d
      left join public.cv_categories g on g.id = d.category_id left join public.cv_folders f on f.id = d.folder_id left join public.cv_documents l on l.id = d.layout_id
      where d.kind = item_kind and d.status <> 'trashed'),
    'categories', (select coalesce(jsonb_agg(g.name order by g.name), '[]') from public.cv_categories g),
    'folders', (select coalesce(jsonb_agg(f.name order by f.name), '[]') from public.cv_folders f));
end;
$$;

-- What the names Claude gives stand for. An empty one means none.
create function public.claude_details(details jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  answer jsonb := '{}';
  ids uuid[];
begin
  if details ? 'category' then
    ids := array(select g.id from public.cv_categories g where lower(btrim(g.name)) = lower(btrim(details ->> 'category')));
    if details ->> 'category' <> '' and cardinality(ids) <> 1 then
      raise exception 'There''s no CV type called "%". There are: %', details ->> 'category', (select string_agg(g.name, ', ' order by g.name) from public.cv_categories g) using errcode = 'P0002';
    end if;
    answer := answer || jsonb_build_object('category', ids[1], 'category_name', (select g.name from public.cv_categories g where g.id = ids[1]));
  end if;
  if details ? 'folder' then
    ids := array(select f.id from public.cv_folders f where lower(btrim(f.name)) = lower(btrim(details ->> 'folder')));
    if details ->> 'folder' <> '' and cardinality(ids) <> 1 then
      raise exception '% called "%". There are: %', case cardinality(ids) when 0 then 'There''s no folder' else 'There''s more than one folder' end, details ->> 'folder', (select string_agg(f.name, ', ' order by f.name) from public.cv_folders f) using errcode = 'P0002';
    end if;
    answer := answer || jsonb_build_object('folder', ids[1], 'folder_name', (select f.name from public.cv_folders f where f.id = ids[1]));
  end if;
  if details ? 'tags' then
    answer := answer || jsonb_build_object('tags', details -> 'tags');
  end if;
  if details ? 'template' then
    answer := answer || jsonb_build_object('template', details -> 'template');
  end if;
  return answer;
end;
$$;

create function public.claude_layout(layout text)
returns public.cv_documents
language plpgsql
stable
set search_path = ''
as $$
declare
  l public.cv_documents;
begin
  select * into l from public.cv_documents x where x.id::text = layout and x.kind = 'layout' and x.status <> 'trashed';
  if not found then
    raise exception 'There''s no layout with the id %. list_items has them.', layout using errcode = 'P0002';
  end if;
  return l;
end;
$$;

-- CVs and layouts ----------------------------------------------------------------------------

-- Everything about a CV or a layout but its text: 'rename' takes {"name"}, 'details' any of
-- {"category", "folder", "tags", "template"}, 'layout' {"layout": an id}, and 'delete' nothing.
create function public.claude_change(request uuid, item_kind text, item_id uuid, action text, details jsonb default '{}', affected int default null, left_to_do text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents := public.cv_lock(item_id);
  l public.cv_documents;
  was jsonb;
  will jsonb;
begin
  if d.kind <> item_kind then
    raise exception 'That''s a %, not a %', d.kind, item_kind using errcode = '22023';
  end if;
  if action = 'delete' then
    if cardinality(public.cv_used_by(d.id)) > 0 then
      raise exception 'Nothing was deleted. The layout "%" is in use by: %. Give each of them another layout first, if the request asks for that.', d.name, array_to_string(public.cv_used_by(d.id), ', ') using errcode = '55000';
    end if;
    was := jsonb_build_object('status', d.status);
    will := '{"status": "trashed"}';
  elsif action = 'rename' then
    perform public.claude_check_layout(d, affected);
    was := jsonb_build_object('name', d.name);
    will := jsonb_build_object('name', btrim(details ->> 'name'));
  elsif item_kind = 'layout' then
    raise exception 'A layout only has a name and its code' using errcode = '22023';
  elsif action = 'layout' then
    l := public.claude_layout(details ->> 'layout');
    was := jsonb_build_object('layout', d.layout_id, 'layout_name', (select x.name from public.cv_documents x where x.id = d.layout_id));
    will := jsonb_build_object('layout', l.id, 'layout_name', l.name);
  elsif action = 'details' then
    will := public.claude_details(details);
    was := (select jsonb_object_agg(k.key, x.v) from jsonb_object_keys(will) k (key)
      join lateral (select jsonb_build_object('category', d.category_id, 'folder', d.folder_id, 'tags', d.tags, 'template', d.is_template,
        'category_name', (select g.name from public.cv_categories g where g.id = d.category_id), 'folder_name', (select f.name from public.cv_folders f where f.id = d.folder_id)) -> k.key as v) x on true);
    -- Only what's different, so nothing else is in the history or goes back with it.
    select jsonb_object_agg(x.key, was -> x.key), jsonb_object_agg(x.key, x.value) into was, will from jsonb_each(will) x where x.value is distinct from was -> x.key;
  else
    raise exception 'There''s no action called %', action using errcode = '22023';
  end if;
  if was is null or was = will then
    raise exception 'It''s like that already, so nothing was changed.' using errcode = '22023';
  end if;

  -- Written down first, while the layout's users are still the ones it had.
  perform public.claude_record(r.id, action, d.kind, d.id::text, d.name, was, will, left_to_do);
  update public.cv_documents x set
    name = coalesce(will ->> 'name', x.name),
    status = coalesce(will ->> 'status', x.status),
    layout_id = case when will ? 'layout' then (will ->> 'layout')::uuid else x.layout_id end,
    category_id = case when will ? 'category' then (will ->> 'category')::uuid else x.category_id end,
    folder_id = case when will ? 'folder' then (will ->> 'folder')::uuid else x.folder_id end,
    tags = case when will ? 'tags' then array(select jsonb_array_elements_text(will -> 'tags')) else x.tags end,
    is_template = case when will ? 'template' then (will ->> 'template')::boolean else x.is_template end
    where x.id = d.id;
end;
$$;

-- A new CV or layout, from nothing or as a copy of one, sent ones included. A copy keeps the
-- details and the files that `details` doesn't change. The connector copied the files' objects
-- into the new item's folder already, and `files` says where: [{"path", "object"}].
create function public.claude_create(request uuid, item_kind text, new_id uuid, name text, body text default null, details jsonb default '{}', copy_of uuid default null, files jsonb default '[]', left_to_do text default null)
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
begin
  if copy_of is not null then
    select * into d from public.cv_documents x where x.id = copy_of and x.kind = item_kind and x.status <> 'trashed' for share;
    if not found then
      raise exception 'There''s no % with the id % to copy', case item_kind when 'cv' then 'CV' else 'layout' end, copy_of using errcode = 'P0002';
    end if;
    words := coalesce(body, d.content);
  end if;
  if item_kind = 'layout' and details <> '{}' then
    raise exception 'A layout only has a name and its code' using errcode = '22023';
  end if;
  layout := case when details ? 'layout' then (public.claude_layout(details ->> 'layout')).id else d.layout_id end;
  insert into public.cv_documents (id, kind, name, content, layout_id, category_id, folder_id, tags, is_template, for_job, copied_from, copied_version)
    values (new_id, item_kind, btrim(name), words, layout,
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

-- Games --------------------------------------------------------------------------------------

-- Makes or deletes a game, as rows of portfolio_changes: [{"path", "kind", "content", "base_sha"}],
-- where a null kind takes the row away. `versions` has what each path's row was when the
-- connector read it, and it's false when one isn't that anymore. `lists` are the texts of the two
-- lists of games from before.
create function public.claude_post(request uuid, action text, slug text, title text, changes jsonb, versions jsonb, lists jsonb, left_to_do text default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  was jsonb;
  will jsonb;
begin
  if action not in ('create', 'delete') or slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    or exists (select 1 from jsonb_array_elements(changes) x (c) where x.c ->> 'path' !~ ('^src/content/games/(' || slug || '\.(mdx|webp|mp4)|' || slug || '/[a-z0-9_.-]+|(order|hero)\.json)$')) then
    raise exception 'That isn''t a game''s files' using errcode = '22023';
  end if;
  -- Nobody saves in between, so all of it goes through or none does.
  lock table public.portfolio_changes in share row exclusive mode;
  if exists (
    select 1 from jsonb_array_elements(changes) x (c) left join public.portfolio_changes p on p.path = x.c ->> 'path'
    where p.updated_at::text is distinct from versions ->> (x.c ->> 'path')) then
    return false;
  end if;
  select jsonb_object_agg(x.c ->> 'path', case when p.path is null then null else jsonb_build_object('kind', p.kind, 'content', p.content, 'base_sha', p.base_sha) end),
    jsonb_object_agg(x.c ->> 'path', case when x.c ->> 'kind' is null then null else x.c - 'path' end)
    into was, will
    from jsonb_array_elements(changes) x (c) left join public.portfolio_changes p on p.path = x.c ->> 'path';
  perform public.claude_record(r.id, action, 'post', slug, title, was, will, left_to_do, lists);
  delete from public.portfolio_changes p using jsonb_array_elements(changes) x (c) where p.path = x.c ->> 'path' and x.c ->> 'kind' is null;
  insert into public.portfolio_changes (path, kind, content, base_sha)
    select x.c ->> 'path', x.c ->> 'kind', x.c ->> 'content', x.c ->> 'base_sha' from jsonb_array_elements(changes) x (c) where x.c ->> 'kind' is not null
    on conflict (path) do update set kind = excluded.kind, content = excluded.content, base_sha = excluded.base_sha;
  return true;
end;
$$;

revoke execute on function
  public.cv_keep_used_layout(), public.claude_list(uuid, text), public.claude_details(jsonb), public.claude_layout(text),
  public.claude_change(uuid, text, uuid, text, jsonb, int, text), public.claude_create(uuid, text, uuid, text, text, jsonb, uuid, jsonb, text),
  public.claude_post(uuid, text, text, text, jsonb, jsonb, jsonb, text)
  from public, anon, authenticated;
grant execute on function
  public.claude_list(uuid, text), public.claude_change(uuid, text, uuid, text, jsonb, int, text),
  public.claude_create(uuid, text, uuid, text, text, jsonb, uuid, jsonb, text), public.claude_post(uuid, text, text, text, jsonb, jsonb, jsonb, text)
  to authenticated;

-- The gate: as before, and these.
create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context and the edits they were asked for"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;
