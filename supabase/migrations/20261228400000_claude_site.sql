-- Claude changes the site's own texts, colors, tags and lists, and adds pictures, the way it changes
-- games: as saved changes on the Changes page, each written down in its history. What it proposes
-- for the career context is tied to the request it came from, so one task shows whole.

-- The kinds ---------------------------------------------------------------------------------------------

alter table public.claude_actions
  drop constraint claude_actions_kind_check,
  add constraint claude_actions_kind_check check (kind in ('cv', 'layout', 'post', 'answer', 'site', 'media', 'pdf'));

-- The file behind each of the site's settings that Claude can edit, or null. Only the ones the panel edits as
-- text, never the site's code.
create function public.claude_site_path(item text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case item
    when 'info' then 'src/config/site.json'
    when 'colors' then 'src/config/theme.json'
    when 'tags' then 'src/config/tags.json'
    when 'order' then 'src/content/games/order.json'
    when 'header' then 'src/content/games/hero.json' end;
$$;

-- The file behind anything that's saved with the site's changes: a page, a setting, the picture behind the
-- header, a CV's PDF by its path, or a picture or clip by its path among the games'.
create function public.claude_path(kind text, item text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case kind
    when 'post' then 'src/content/games/' || item || '.mdx'
    when 'site' then case item when 'background' then 'src/assets/banner.webp' else public.claude_site_path(item) end
    when 'pdf' then item
    when 'media' then 'src/content/games/' || item end;
$$;

-- Pictures are any member's, like the games. The settings are for Admins, like the CVs.
drop policy "members read what Claude did" on public.claude_actions;
create policy "members read what Claude did" on public.claude_actions for select to authenticated
  using ((select public.cv_can_use()) or (kind in ('post', 'media') and (select public.portfolio_is_member())));

create or replace function public.claude_check_person(actions bigint[])
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app() or not public.portfolio_is_member()
    or (not public.cv_can_use() and exists (select 1 from public.claude_actions a where a.id = any (actions) and a.kind not in ('post', 'media'))) then
    raise exception 'Only people can decide about what Claude did, and only Admins about CVs and the site' using errcode = '42501';
  end if;
end;
$$;

-- Reading ------------------------------------------------------------------------------------------------

create or replace function public.claude_list(request uuid, item_kind text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_reader(request);
begin
  if item_kind = 'post' then
    return jsonb_build_object('items', (
      select coalesce(jsonb_agg(jsonb_build_object('path', c.path, 'kind', c.kind, 'content', c.content, 'version', c.updated_at::text, 'base_sha', c.base_sha)), '[]')
      from public.portfolio_changes c where c.path like 'src/content/games/%' or c.path in (public.claude_site_path('info'), public.claude_site_path('colors'), public.claude_site_path('tags'), public.claude_path('site', 'background'), 'src/config/cvs.json')));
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

create or replace function public.claude_item(item_kind text, item_id text)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  d public.cv_documents;
  c public.portfolio_changes;
begin
  if item_kind = 'site' then
    if public.claude_site_path(item_id) is null then
      raise exception 'The site has no "%" to edit. There are: info, colors, tags, order, header.', item_id using errcode = 'P0002';
    end if;
    select * into c from public.portfolio_changes x where x.path = public.claude_site_path(item_id) for update;
    return jsonb_build_object('kind', 'site', 'id', item_id, 'name', item_id, 'version', coalesce(c.updated_at::text, 'original'), 'content', c.content, 'comments', '[]'::jsonb);
  end if;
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

-- The text of every CV and layout, to search.
create function public.claude_texts()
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
  return (
    select coalesce(jsonb_agg(jsonb_build_object('kind', d.kind, 'id', d.id, 'name', d.name, 'purpose', d.purpose, 'for_job', d.for_job, 'content', d.content,
      'used_by', case d.kind when 'layout' then public.cv_used_by(d.id) else '{}' end) order by d.kind, d.name), '[]')
    from public.cv_documents d where d.status <> 'trashed');
end;
$$;

-- Saving -------------------------------------------------------------------------------------------------

create or replace function public.claude_save(
  request uuid, version text, body text, updates jsonb default null, item_kind text default null, item_id text default null,
  original text default null, original_sha text default null, affected int default null, left_to_do text default null, action text default 'edit')
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  c public.portfolio_changes;
  item text := coalesce(item_id, r.document_id::text, r.game);
  of_kind text := coalesce(item_kind, case when r.game is null then 'cv' else 'post' end);
  page text := public.claude_path(of_kind, item);
begin
  if action not in ('edit', 'rename', 'details') or (action <> 'edit' and of_kind <> 'post') then
    raise exception 'A text can''t be saved as %', action using errcode = '22023';
  end if;
  if of_kind not in ('post', 'site') then
    d := public.cv_lock(item::uuid);
    if d.version::text <> version then
      return false;
    end if;
    perform public.claude_check_layout(d, affected);
    perform public.cv_commit(d, updates, body, 'claude', false);
    perform public.claude_record(r.id, 'edit', d.kind, item, d.name, jsonb_build_object('content', d.content), jsonb_build_object('content', body), left_to_do);
    return true;
  end if;

  -- The picture behind the header is a setting too, and not a text.
  if page is null or (of_kind = 'site' and public.claude_site_path(item) is null) then
    raise exception 'The site has no "%" to edit', item using errcode = 'P0002';
  end if;
  select * into c from public.portfolio_changes x where x.path = page for update;
  if coalesce(c.updated_at::text, 'original') <> version then
    return false;
  end if;
  if c.kind = 'delete' or (c.path is null and original is null) then
    raise exception 'This doesn''t exist anymore' using errcode = 'P0002';
  end if;
  if c.path is null then
    -- Someone else's first save of this page can get in right here.
    insert into public.portfolio_changes (path, kind, content, base_sha) values (page, 'text', body, original_sha) on conflict (path) do nothing;
    if not found then
      return false;
    end if;
  else
    update public.portfolio_changes x set content = body where x.path = page;
  end if;
  perform public.claude_record(r.id, action, of_kind, item, case of_kind when 'post' then public.claude_title(coalesce(c.content, original), item) else item end, jsonb_build_object('content', coalesce(c.content, original)), jsonb_build_object('content', body), left_to_do);
  return true;
end;
$$;

-- Puts a picture that came with a request in the portfolio's media, under a path nothing has. The connector
-- uploaded it to that path in the bucket just before.
create function public.claude_media(request uuid, item text, left_to_do text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  file text := public.claude_path('media', item);
begin
  if item !~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+([_-][a-z0-9]+)*\.webp$' then
    raise exception 'A picture goes in the folder of a game or in shared, like snake/win.webp' using errcode = '22023';
  end if;
  perform public.claude_record(r.id, 'create', 'media', item, item, jsonb_build_object(file, null), jsonb_build_object(file, jsonb_build_object('kind', 'file')), left_to_do);
  insert into public.portfolio_changes (path, kind) values (file, 'file') on conflict (path) do nothing;
  if not found then
    raise exception 'Nothing was added. There''s a saved change to % already.', item using errcode = '23505';
  end if;
end;
$$;

-- A picture goes to Claude small enough to fit in an answer, and comes with a "full" one, as the panel would
-- upload it. That's what goes in the media.
alter table public.claude_requests
  drop constraint claude_requests_files_check,
  add constraint claude_requests_files_check check (jsonb_typeof(files) = 'array' and jsonb_array_length(files) <= 5 and octet_length(files::text) <= 8000000);

create or replace function public.claude_file(request uuid, place int)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  if place not between 1 and jsonb_array_length(r.files) then
    raise exception 'This request has no file %', place using errcode = 'P0002';
  end if;
  update public.claude_requests set heard_at = now() where id = r.id;
  return (r.files -> (place - 1)) - 'full';
end;
$$;

create function public.claude_picture(request uuid, place int)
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
    raise exception 'This request has no file %. A picture has to come with the request, attached in the panel.', place using errcode = 'P0002';
  end if;
  return coalesce(file ->> 'full', case file ->> 'type' when 'image/webp' then file ->> 'content' end);
end;
$$;

-- Published or thrown away -------------------------------------------------------------------------------

create or replace function public.claude_settle()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  touched uuid[];
begin
  if tg_table_name = 'cv_edits' then
    with done as (
      update public.claude_actions a set settled_at = now()
        where a.settled_at is null and a.action = 'edit' and a.kind <> 'post' and a.item = old.document_id::text returning a.request_id)
    select array_agg(distinct d.request_id) into touched from done d;
  else
    with done as (
      update public.claude_actions a set settled_at = now()
        where a.settled_at is null and a.kind in ('post', 'site', 'media', 'pdf') and old.path = public.claude_path(a.kind, a.item) returning a.request_id)
    select array_agg(distinct d.request_id) into touched from done d;
  end if;
  perform public.claude_settle_requests(touched);
  return null;
end;
$$;

-- Taking back --------------------------------------------------------------------------------------------

create or replace function public.claude_put_back(a public.claude_actions, force boolean)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  said public.job_answers;
  conflict jsonb;
  said_by text[];
begin
  if a.kind = 'media' then
    if not exists (select 1 from public.portfolio_changes x where x.path = public.claude_path('media', a.item)) then
      raise exception '"%" was published or thrown away since. Delete it on the Media page if it should go.', a.name using errcode = '55000';
    end if;
    -- The site doesn't build with a page that shows a picture it doesn't have.
    said_by := array(select x.path from public.portfolio_changes x where x.kind = 'text' and x.path like 'src/content/games/%.mdx' and position(a.item in x.content) > 0 order by x.path);
    if cardinality(said_by) > 0 then
      raise exception '"%" is used in %. Take it out of there first.', a.name, regexp_replace(array_to_string(said_by, ', '), 'src/content/games/|\.mdx', '', 'g') using errcode = '55000';
    end if;
    delete from public.portfolio_changes x where x.path = public.claude_path('media', a.item);
    return null;
  end if;
  if a.kind = 'answer' then
    select * into said from public.job_answers x where x.id::text = a.item for update;
    if not found then
      raise exception 'The answer to "%" was deleted, so there''s nothing to put back', a.name using errcode = 'P0002';
    end if;
    -- What Claude itself changed in it afterward goes with it.
    if not force and said.answer is distinct from coalesce(
      (select e.after ->> 'content' from public.claude_actions e where e.kind = 'answer' and e.item = a.item and e.action = 'edit' and e.id > a.id and e.reverted_at is null order by e.id desc limit 1), a.after ->> 'content') then
      return jsonb_build_object('action', a.id, 'name', a.name, 'what', 'content');
    end if;
    delete from public.job_answers x where x.id = said.id;
    update public.claude_actions e set settled_at = coalesce(e.settled_at, now()), reverted_at = now(), reverted_by = (select auth.uid())
      where e.kind = 'answer' and e.item = a.item and e.id > a.id and e.reverted_at is null;
    return null;
  end if;
  if a.kind = 'cv' and a.action = 'create' and exists (select 1 from public.job_documents d where d.document_id::text = a.item) then
    -- All of it or none: a conflict puts the document back with the job.
    begin
      perform public.job_drop_document(a.item::uuid);
      conflict := public.claude_put_back_item(a, force);
      if conflict is not null then
        raise exception using errcode = 'CLAUJ', message = 'conflict';
      end if;
    exception when sqlstate 'CLAUJ' then
      return conflict;
    end;
    return null;
  end if;
  return public.claude_put_back_item(a, force);
end;
$$;

create or replace function public.claude_revert(actions bigint[], force boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  a public.claude_actions;
  found_now jsonb;
  conflicts jsonb := '[]';
  uploads text[];
begin
  perform public.claude_check_person(actions);
  begin
    -- Locked in one order, so two people reverting at once wait instead of blocking each other.
    perform 1 from public.claude_actions x where x.id = any (actions) order by x.id for update;
    for a in select * from public.claude_actions x where x.id = any (actions) order by x.id desc loop
      -- Reverting a new item just took this one along.
      continue when exists (select 1 from public.claude_actions x where x.id = a.id and x.reverted_at is not null);
      if a.before is null and a.after is null then
        raise exception '"%" was deleted for good, so there''s nothing to put back', a.name using errcode = 'P0002';
      elsif coalesce(a.before ? 'content' and a.after ? 'content', false) then
        raise exception 'A text is put back by the panel' using errcode = '22023';
      end if;
      if a.kind = 'post' and a.action = 'create' then
        uploads := uploads || array(select x.path from public.portfolio_changes x where x.kind = 'file' and x.path ~ ('^src/content/games/' || a.item || '[./]'));
      end if;
      if (a.kind = 'media' and a.action = 'create') or a.kind = 'pdf' or (a.kind = 'site' and a.item = 'background') then
        uploads := uploads || public.claude_path(a.kind, a.item);
      end if;
      found_now := public.claude_put_back(a, force);
      if found_now is null then
        update public.claude_actions x set settled_at = coalesce(x.settled_at, now()), reverted_at = now(), reverted_by = (select auth.uid()) where x.id = a.id;
      else
        conflicts := conflicts || found_now;
      end if;
    end loop;
    if conflicts <> '[]' then
      raise exception using errcode = 'CLAUD', message = 'conflict';
    end if;
  exception when sqlstate 'CLAUD' then
    return jsonb_build_object('conflicts', conflicts, 'uploads', '[]'::jsonb);
  end;
  perform public.claude_settle_requests(array(select distinct x.request_id from public.claude_actions x where x.id = any (actions)));
  return jsonb_build_object('conflicts', '[]'::jsonb, 'uploads', to_jsonb(coalesce(uploads, '{}')));
end;
$$;

-- What a request proposed for the career context ---------------------------------------------------------

-- The requests that a proposal came from. Later ones build on the one that waits, so there can be several.
alter table public.context_proposals add column request_ids uuid[] not null default '{}';

create function public.claude_proposed(request uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'path', p.path, 'status', p.status, 'note', p.note, 'what', case when p.content is null then 'delete' when p.base_version = 0 then 'create' else 'edit' end,
    'is_live', p.going_live_at is not null, 'updated_at', p.updated_at) order by p.created_at), '[]')
  from public.context_proposals p where request = any (p.request_ids);
$$;

drop function public.context_propose(text, int, text, text, int);

create function public.context_propose(file text, base int, body text, why text, seen int default 0, request uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  current_version int;
  current_content text;
  p public.context_proposals;
begin
  if not public.context_can_use() then
    raise exception 'Only an Admin can propose changes to the career context' using errcode = '42501';
  end if;
  if not public.context_path_ok(file) then
    raise exception 'A file is a path like _Career/projects/new-game.md, with letters, numbers, dots, dashes and underscores' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('context:' || file, 0));

  select version, content into current_version, current_content from public.context_files where path = file;
  if coalesce(current_version, 0) <> base then
    raise exception 'This file changed since it was read. Read it again and redo the edit.' using errcode = '55000';
  end if;
  select * into p from public.context_proposals where path = file and status = 'pending';
  if coalesce(p.revision, 0) <> seen then
    raise exception 'The proposal waiting on this file changed since it was read. Read the file again and build on what is waiting.' using errcode = '55000';
  end if;
  if p.id is null and body is not distinct from current_content then
    raise exception 'That changes nothing' using errcode = '22023';
  end if;
  if body is null and current_version is null then
    raise exception 'There is no such file to delete. To drop a proposed file, withdraw its proposal.' using errcode = 'P0002';
  end if;

  if p.id is null then
    insert into public.context_proposals (path, content, base_version, note, author, through_app)
      values (file, body, base, why, me, public.is_connected_app())
      returning * into p;
  else
    update public.context_proposals
      set content = body, revision = p.revision + 1, note = left(p.note || E'\n' || why, 4000), author = me,
          through_app = p.through_app or public.is_connected_app(), updated_at = now()
      where id = p.id
      returning * into p;
  end if;
  if request is not null then
    perform public.claude_lock(request);
    update public.context_proposals c set request_ids = c.request_ids || request where c.id = p.id and not request = any (c.request_ids);
    -- It goes on until Claude says it's done, like after any other save.
    update public.claude_requests r set finished_at = null where r.id = request;
  end if;
  return jsonb_build_object('id', p.id, 'revision', p.revision);
end;
$$;

create or replace function public.claude_open(request uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  about text := coalesce(r.document_id::text, r.game);
  answer jsonb := case
    when r.job_id is not null then public.claude_job(r.job_id)
    when about is null then '{"kind": null, "comments": []}'
    else public.claude_item(coalesce((select d.kind from public.cv_documents d where d.id = r.document_id), 'post'), about) end;
begin
  update public.claude_requests set finished_at = null where id = r.id;
  return answer || jsonb_build_object('instructions', r.instructions, 'files', (
    select coalesce(jsonb_agg(jsonb_build_object('name', f.file ->> 'name', 'type', f.file ->> 'type') order by f.place), '[]')
    from jsonb_array_elements(r.files) with ordinality as f (file, place)),
    'status', case when r.started_at is null then 'new' when r.finished_at is null then 'interrupted' when r.replied_at is not null then 'replied' else 'finished' end,
    'from_chat', r.from_chat, 'holds', public.claude_holds_of(r.id), 'saves', r.saves, 'left', r.left_to_do, 'done', public.claude_done(r.id), 'proposed', public.claude_proposed(r.id),
    'talk', case when r.replied_at is null then '[]' else (
      select coalesce(jsonb_agg(jsonb_build_object('outcome', m.outcome, 'body', m.body) order by m.id), '[]') from public.claude_messages m where m.request_id = r.id) end,
    'before', case when r.finished_at is null then (
      select a.before ->> 'content' from public.claude_actions a where a.request_id = r.id and a.item = about and a.action <> 'create' and a.before ? 'content' and a.reverted_at is null order by a.id limit 1) end);
end;
$$;

create or replace function public.claude_finish(request uuid, summary text, outcome text default 'done')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  j public.jobs;
begin
  update public.claude_requests q
    set finished_at = now(), summary = claude_finish.summary, outcome = claude_finish.outcome, replied_at = null,
        left_to_do = case claude_finish.outcome when 'done' then null else q.left_to_do end
    where q.id = r.id;
  insert into public.claude_messages (request_id, author, outcome, body) values (r.id, r.asked_by, claude_finish.outcome, claude_finish.summary);
  select * into j from public.jobs x where x.id = r.job_id;
  if j.status = 'new' and claude_finish.outcome in ('done', 'partly') and public.job_is_drafted(j.id) then
    perform public.job_move(j, 'ready');
  end if;
  return jsonb_build_object('done', public.claude_done(r.id), 'proposed', public.claude_proposed(r.id));
end;
$$;

create or replace function public.claude_current(job uuid default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat, d.dismissed_at,
      public.claude_done(r.id) as done, public.claude_proposed(r.id) as proposed, public.claude_holds_of(r.id) as holds,
      (select m.body from public.claude_messages m where m.request_id = r.id and m.outcome is null and r.replied_at is not null order by m.id desc limit 1) as reply
    from public.claude_requests r
    left join public.claude_dismissed d on d.request_id = r.id and d.user_id = (select auth.uid())
    where r.job_id is not distinct from job and (r.settled_at is null
      or exists (select 1 from public.claude_holds h where h.request_id = r.id and h.decided_at is null)
      or (r.asked_by = (select auth.uid()) and r.finished_at is not null and (d.dismissed_at is null or d.dismissed_at < r.finished_at)))
    order by r.asked_at desc limit 100
  ) shown;
$$;

create or replace function public.claude_history(older_than timestamptz default null, many int default 30, job uuid default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat,
      public.claude_done(r.id) as done, public.claude_proposed(r.id) as proposed
    from public.claude_requests r
    where r.job_id is not distinct from job and (older_than is null or r.asked_at < older_than) and (exists (select 1 from public.claude_actions a where a.request_id = r.id) or exists (select 1 from public.context_proposals p where r.id = any (p.request_ids)))
    order by r.asked_at desc limit least(many, 100)
  ) shown;
$$;

create or replace function public.claude_clean_up()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.claude_requests r where coalesce(r.heard_at, r.asked_at) < now() - interval '30 days'
    and not exists (select 1 from public.claude_actions a where a.request_id = r.id)
    and not exists (select 1 from public.context_proposals p where r.id = any (p.request_ids));
  update public.claude_requests r set files = '[]' where coalesce(r.heard_at, r.asked_at) < now() - interval '30 days' and r.files <> '[]';
  return null;
end;
$$;

-- Who can call them --------------------------------------------------------------------------------------

revoke execute on function
  public.claude_site_path(text), public.claude_path(text, text), public.claude_texts(), public.claude_media(uuid, text, text), public.claude_picture(uuid, int), public.claude_proposed(uuid),
  public.context_propose(text, int, text, text, int, uuid)
  from public, anon, authenticated;
-- What a request proposed is read as the person who looks (claude_current).
grant execute on function
  public.claude_texts(), public.claude_media(uuid, text, text), public.claude_picture(uuid, int), public.claude_proposed(uuid), public.context_propose(text, int, text, text, int, uuid)
  to authenticated;

-- The gate: as before, and searching, the media, and what the next two migrations add.

create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|begin|ask_ok|jobs|start|past_answers|sources|texts|media|media_delete|background|picture|view|pdf|pdf_ask|job_find|job_add|job_status|fit|save_answers))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;
