-- Everything Claude does, one row for each action: an edit of a text, a new item, a new name, other
-- details, another layout, a deletion. The function that does it writes the row in the same
-- transaction, so what can't be recorded doesn't happen. Nobody can change or delete the rows,
-- Claude least of all. People revert what a row says from the panel, and the row says so.

-- Requests stay ------------------------------------------------------------------------------

-- Their actions are the history, so a request outlives its CV and whoever asked.
alter table public.claude_requests
  drop constraint claude_requests_check,
  add constraint claude_requests_about check (num_nonnulls(document_id, game) <= 1),
  drop constraint claude_requests_document_id_fkey,
  add constraint claude_requests_document_id_fkey foreign key (document_id) references public.cv_documents (id) on delete set null,
  drop constraint claude_requests_asked_by_fkey,
  alter column asked_by drop not null,
  add constraint claude_requests_asked_by_fkey foreign key (asked_by) references auth.users (id) on delete set null,
  -- The connector reads a game's page from the draft branch itself, always as it is now.
  drop column original,
  drop column original_sha,
  -- What Claude said is still to do, with its last save.
  add column left_to_do text check (char_length(left_to_do) <= 1000);
grant select (left_to_do) on public.claude_requests to authenticated;

create table public.claude_actions (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.claude_requests (id) on delete cascade,
  action text not null check (action in ('edit', 'create', 'rename', 'details', 'layout', 'delete')),
  kind text not null check (kind in ('cv', 'layout', 'post')),
  -- A CV's or a layout's id, or a game's address.
  item text not null,
  -- What it was called then.
  name text not null,
  -- What the action changed, and only that: {"content": …} for a text, {"name": …}, the details,
  -- {"layout": …}, {"status": …}. For a new or deleted game, its files in portfolio_changes by
  -- path, each null where it had no row. Both are null once a person deleted the item for good.
  before jsonb,
  after jsonb,
  -- For a new or deleted game, the lists of games from before, by path and as their files had them.
  lists jsonb,
  -- The CVs that used the layout then.
  affects text[] not null default '{}',
  made_at timestamptz not null default now(),
  -- It isn't waiting for anyone: approved, committed, kept or reverted.
  settled_at timestamptz,
  reverted_at timestamptz,
  reverted_by uuid references auth.users (id) on delete set null
);
create index claude_actions_request on public.claude_actions (request_id, id);
create index claude_actions_item on public.claude_actions (kind, item, id);

insert into public.claude_actions (request_id, action, kind, item, name, before, after, made_at, settled_at)
  select e.request_id, 'edit', coalesce(d.kind, 'post'), coalesce(d.id::text, r.game), coalesce(d.name, r.game),
    jsonb_build_object('content', e.before), jsonb_build_object('content', e.after), coalesce(r.heard_at, r.asked_at), r.settled_at
  from public.claude_edits e join public.claude_requests r on r.id = e.request_id left join public.cv_documents d on d.id = r.document_id
  order by e.id;
drop table public.claude_edits;

alter table public.claude_actions enable row level security;
revoke all on public.claude_actions from anon, authenticated;
grant select on public.claude_actions to authenticated;
-- CVs are for Admins, also when the same request was about a game.
create policy "members read what Claude did" on public.claude_actions for select to authenticated
  using ((select public.cv_can_use()) or (kind = 'post' and (select public.portfolio_is_member())));
create trigger claude_actions_announce
  after insert or delete or update on public.claude_actions
  for each statement execute function public.portfolio_announce('claude');

-- What was sent along is heavy, and only for the Claude it was sent to. The rest is history once
-- something was done.
create or replace function public.claude_clean_up()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.claude_requests r where coalesce(r.heard_at, r.asked_at) < now() - interval '30 days'
    and not exists (select 1 from public.claude_actions a where a.request_id = r.id);
  update public.claude_requests r set files = '[]' where coalesce(r.heard_at, r.asked_at) < now() - interval '30 days' and r.files <> '[]';
  return null;
end;
$$;

-- Deleting a CV for good, which only people can, takes its words out of here too.
create function public.claude_forget_item()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.claude_actions a set before = null, after = null, settled_at = coalesce(a.settled_at, now()) where a.kind = old.kind and a.item = old.id::text;
  return null;
end;
$$;
create trigger cv_documents_forget_claude
  after delete on public.cv_documents
  for each row execute function public.claude_forget_item();

-- Recording ----------------------------------------------------------------------------------

-- The names of the CVs that a change to a layout reaches. The ones that were sent keep it as it was.
create function public.cv_used_by(layout uuid)
returns text[]
language sql
stable
set search_path = ''
as $$
  select coalesce(array_agg(d.name order by d.name), '{}') from public.cv_documents d where d.layout_id = layout and d.status <> 'trashed' and d.frozen_at is null;
$$;

-- Writes an action down. Edits of the same text in a row, with nothing in between, are one.
create function public.claude_record(request uuid, action text, kind text, item text, name text, before jsonb, after jsonb, left_to_do text default null, lists jsonb default null)
returns void
language plpgsql
set search_path = ''
as $$
declare
  last public.claude_actions;
begin
  select * into last from public.claude_actions a where a.kind = claude_record.kind and a.item = claude_record.item order by a.id desc limit 1;
  if action = 'edit' and last.action = 'edit' and last.request_id = request and last.settled_at is null and last.after = claude_record.before then
    update public.claude_actions a set after = claude_record.after, made_at = now() where a.id = last.id;
  else
    insert into public.claude_actions (request_id, action, kind, item, name, before, after, lists, affects)
      values (request, action, kind, item, name, before, after, lists, case kind when 'layout' then public.cv_used_by(item::uuid) else '{}' end);
  end if;
  update public.claude_requests r
    set saves = r.saves + 1, finished_at = null, settled_at = null, left_to_do = coalesce(claude_record.left_to_do, r.left_to_do)
    where r.id = request;
end;
$$;

-- When something isn't waiting anymore --------------------------------------------------------

-- A request is over once none of what it did is waiting.
create function public.claude_settle_requests(requests uuid[])
returns void
language sql
set search_path = ''
as $$
  update public.claude_requests r set settled_at = now()
    where r.id = any (requests) and r.settled_at is null and r.saves > 0
      and not exists (select 1 from public.claude_actions a where a.request_id = r.id and a.settled_at is null);
$$;

-- When a text's card is gone from the board, so is what Claude did to that text.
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
        where a.settled_at is null and a.kind = 'post' and old.path = 'src/content/games/' || a.item || '.mdx' returning a.request_id)
    select array_agg(distinct d.request_id) into touched from done d;
  end if;
  perform public.claude_settle_requests(touched);
  return null;
end;
$$;

-- What Claude can call -----------------------------------------------------------------------

-- As it was, except that a page that was committed since doesn't end the request: the connector
-- reads the new one. Every call is a sign that Claude is at it. Gives the request from before that.
create or replace function public.claude_lock(request uuid)
returns public.claude_requests
language plpgsql
set search_path = ''
as $$
declare
  r public.claude_requests;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins of the panel can ask Claude for edits' using errcode = '42501';
  end if;
  select * into r from public.claude_requests where id = request and asked_by = (select auth.uid()) for update;
  if not found then
    raise exception 'This request doesn''t exist for this account. It may be too old, or someone else''s. Press Edit with Claude in the panel again.' using errcode = 'P0002';
  end if;
  if r.stopped_at is not null then
    raise exception 'This request was stopped in the panel. Don''t save anything else for it.' using errcode = '55000';
  end if;
  update public.claude_requests q set started_at = coalesce(q.started_at, now()), heard_at = now() where q.id = r.id;
  return r;
end;
$$;

-- What Claude reads about an item: its text as it is now, what the library says about it, and
-- the open comments with their answers. `version` names that text for claude_save(). A game with
-- no saved change has no content here, and the connector takes it from the draft branch. Locks the
-- item, so what's done next in the same call is done to what was read.
drop function public.claude_item(text, text, text);
create function public.claude_item(item_kind text, item_id text)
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
    'kind', d.kind, 'id', d.id, 'name', d.name, 'version', d.version::text, 'content', d.content, 'for_job', d.for_job,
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

-- What a request did so far, without the texts.
create function public.claude_done(request uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id, 'action', a.action, 'kind', a.kind, 'item', a.item, 'name', a.name, 'affects', a.affects, 'made_at', a.made_at,
    'settled_at', a.settled_at, 'reverted_at', a.reverted_at, 'reverted_by', a.reverted_by, 'is_gone', a.after is null and a.before is null,
    'for_job', coalesce((select d.for_job from public.cv_documents d where d.id::text = a.item), false),
    'is_text', coalesce(a.before ? 'content' and a.after ? 'content', false),
    'before', case when a.action in ('rename', 'details', 'layout') then a.before - 'content' end,
    'after', case when a.action in ('rename', 'details', 'layout') then a.after - 'content' when a.action = 'create' and a.kind <> 'post' then a.after - 'content' end) order by a.id), '[]')
  from public.claude_actions a where a.request_id = request;
$$;

-- The request, where it stands, what was done for it, and the item it was asked on as it is now.
create or replace function public.claude_open(request uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  about text := coalesce(r.document_id::text, r.game);
  answer jsonb := case when about is null then '{"kind": null, "comments": []}' else public.claude_item(coalesce((select d.kind from public.cv_documents d where d.id = r.document_id), 'post'), about) end;
begin
  update public.claude_requests set finished_at = null where id = r.id;
  return answer || jsonb_build_object('instructions', r.instructions, 'files', (
    select coalesce(jsonb_agg(jsonb_build_object('name', f.file ->> 'name', 'type', f.file ->> 'type') order by f.place), '[]')
    from jsonb_array_elements(r.files) with ordinality as f (file, place)),
    'status', case when r.started_at is null then 'new' when r.finished_at is null then 'interrupted' when r.replied_at is not null then 'replied' else 'finished' end,
    'saves', r.saves, 'left', r.left_to_do, 'done', public.claude_done(r.id),
    'talk', case when r.replied_at is null then '[]' else (
      select coalesce(jsonb_agg(jsonb_build_object('outcome', m.outcome, 'body', m.body) order by m.id), '[]') from public.claude_messages m where m.request_id = r.id) end,
    'before', case when r.finished_at is null then (
      select a.before ->> 'content' from public.claude_actions a where a.request_id = r.id and a.item = about and a.action <> 'create' and a.before ? 'content' and a.reverted_at is null order by a.id limit 1) end);
end;
$$;

-- Another item, or the same one again.
create function public.claude_read(request uuid, item_kind text, item_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  return public.claude_item(item_kind, item_id);
end;
$$;

-- A change to a layout changes the CVs that use it, so Claude has to say it knows how many.
create function public.claude_check_layout(d public.cv_documents, affected int)
returns void
language plpgsql
stable
set search_path = ''
as $$
declare
  users text[] := public.cv_used_by(d.id);
begin
  if d.kind = 'layout' and cardinality(users) > 0 and affected is distinct from cardinality(users) then
    raise exception 'Nothing was changed. % CVs use the layout "%", and a change to it changes all of them: %. If the request really asks for that, call this again with cvs_affected: %. If only one CV should change, duplicate the layout and give the copy to that CV.',
      cardinality(users), d.name, array_to_string(users, ', '), cardinality(users) using errcode = '55000';
  end if;
end;
$$;

-- Saves the text that edits to `version` lead to, of the item the request is about or of another
-- one. False when someone else saved meanwhile, so the edits have to be made again on the new
-- text. A CV also needs them as change sets (cv_push), so the open editors get only what changed.
-- `original` is a game's page on the draft branch, for one with no saved change. A game's title
-- and details are in its text, and `action` says it was those that changed.
drop function public.claude_save(uuid, text, text, jsonb);
create function public.claude_save(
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
  is_post boolean := coalesce(item_kind, case when r.game is null then 'cv' else 'post' end) = 'post';
  page text := 'src/content/games/' || item || '.mdx';
begin
  if action not in ('edit', 'rename', 'details') or (action <> 'edit' and not is_post) then
    raise exception 'A text can''t be saved as %', action using errcode = '22023';
  end if;
  if not is_post then
    d := public.cv_lock(item::uuid);
    if d.version::text <> version then
      return false;
    end if;
    perform public.claude_check_layout(d, affected);
    perform public.cv_commit(d, updates, body, 'claude', false);
    perform public.claude_record(r.id, 'edit', d.kind, item, d.name, jsonb_build_object('content', d.content), jsonb_build_object('content', body), left_to_do);
    return true;
  end if;

  select * into c from public.portfolio_changes x where x.path = page for update;
  if coalesce(c.updated_at::text, 'original') <> version then
    return false;
  end if;
  if c.kind = 'delete' or (c.path is null and original is null) then
    raise exception 'This game doesn''t exist anymore' using errcode = 'P0002';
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
  perform public.claude_record(r.id, action, 'post', item, public.claude_title(coalesce(c.content, original), item), jsonb_build_object('content', coalesce(c.content, original)), jsonb_build_object('content', body), left_to_do);
  return true;
end;
$$;

-- A game's title as its page has it, or its address.
create function public.claude_title(page text, slug text)
returns text
language sql
immutable
set search_path = ''
as $$
  select coalesce(nullif(btrim(substring(page from '\ntitle:[ \t]*"?([^\n]*?)"?[ \t]*\n')), ''), slug);
$$;

-- Answers a comment on any item. Settling it stays with people.
create or replace function public.claude_answer(request uuid, comment uuid, body text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  doc uuid := (select n.document_id from public.cv_notes n where n.id = comment);
  about text := (select n.game from public.portfolio_notes n where n.id = comment);
begin
  if doc is not null then
    perform public.cv_add_note(doc, body, comment);
  elsif about is not null and public.portfolio_can_answer(comment, about) then
    insert into public.portfolio_notes (game, reply_to, body, author) values (about, comment, body, (select auth.uid()));
  else
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
end;
$$;

-- As it was, and says what was really done, for what Claude tells the person.
drop function public.claude_finish(uuid, text, text);
create function public.claude_finish(request uuid, summary text, outcome text default 'done')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  update public.claude_requests q
    set finished_at = now(), summary = claude_finish.summary, outcome = claude_finish.outcome, replied_at = null,
        left_to_do = case claude_finish.outcome when 'done' then null else q.left_to_do end
    where q.id = r.id;
  insert into public.claude_messages (request_id, author, outcome, body) values (r.id, r.asked_by, claude_finish.outcome, claude_finish.summary);
  return public.claude_done(r.id);
end;
$$;

-- What people do with it ----------------------------------------------------------------------

create function public.claude_check_person(actions bigint[])
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app() or not public.portfolio_is_member()
    or (not public.cv_can_use() and exists (select 1 from public.claude_actions a where a.id = any (actions) and a.kind <> 'post')) then
    raise exception 'Only people can decide about what Claude did, and only Admins about CVs' using errcode = '42501';
  end if;
end;
$$;

-- The uploads that only a game Claude threw away still had, once that's final.
create function public.claude_leftovers(actions bigint[])
returns text[]
language sql
stable
set search_path = ''
as $$
  select coalesce(array_agg(distinct f.path), '{}')
  from public.claude_actions a, jsonb_each(a.before) as f (path, row)
  where a.id = any (actions) and a.kind = 'post' and a.action = 'delete' and f.row ->> 'kind' = 'file'
    and not exists (select 1 from public.portfolio_changes c where c.path = f.path and c.kind = 'file');
$$;

-- Marks actions as looked at and fine, or, for texts the panel already put back, as reverted.
-- Gives the uploads that nothing uses anymore, for the panel to delete.
create function public.claude_close(actions bigint[], reverted boolean default false)
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.claude_check_person(actions);
  if reverted and exists (select 1 from public.claude_actions a where a.id = any (actions) and not coalesce(a.before ? 'content' and a.after ? 'content', false)) then
    raise exception 'Only a text is put back by the panel' using errcode = '22023';
  end if;
  update public.claude_actions a
    set settled_at = coalesce(a.settled_at, now()), reverted_at = case when reverted then now() end, reverted_by = case when reverted then (select auth.uid()) end
    where a.id = any (actions) and a.reverted_at is null;
  perform public.claude_settle_requests(array(select distinct a.request_id from public.claude_actions a where a.id = any (actions)));
  return case when reverted then '{}' else public.claude_leftovers(actions) end;
end;
$$;

-- A list of games with one put in or taken out, as the panel writes it.
create function public.claude_list_text(slugs text[])
returns text
language sql
immutable
set search_path = ''
as $$
  select case when cardinality(slugs) = 0 then E'[]\n' else E'[\n' || (select string_agg('  ' || to_json(s.slug)::text, E',\n' order by s.place) from unnest(slugs) with ordinality as s (slug, place)) || E'\n]\n' end;
$$;

-- Puts back what one action did, for anything but a text. Gives what's in the way, or null.
create function public.claude_put_back(a public.claude_actions, force boolean)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  d public.cv_documents;
  now_is jsonb;
  f record;
  c public.portfolio_changes;
  texts text[];
  slugs text[];
  old_slugs text[];
  spot int;
begin
  if a.kind <> 'post' then
    select * into d from public.cv_documents x where x.id::text = a.item for update;
    if not found then
      raise exception '"%" was deleted for good, so there''s nothing to put back', a.name using errcode = 'P0002';
    end if;
    if a.action = 'create' then
      -- What Claude itself wrote in it after making it goes with it.
      if not force and d.content is distinct from coalesce(
        (select e.after ->> 'content' from public.claude_actions e where e.kind = a.kind and e.item = a.item and e.action = 'edit' and e.id > a.id and e.reverted_at is null order by e.id desc limit 1), a.after ->> 'content') then
        return jsonb_build_object('action', a.id, 'name', d.name, 'what', 'content');
      end if;
      update public.cv_documents x set status = 'trashed' where x.id = d.id;
      update public.claude_actions e set settled_at = coalesce(e.settled_at, now()), reverted_at = now(), reverted_by = (select auth.uid())
        where e.kind = a.kind and e.item = a.item and e.id > a.id and e.reverted_at is null and e.request_id = a.request_id;
      return null;
    end if;
    now_is := case a.action
      when 'rename' then jsonb_build_object('name', d.name)
      when 'delete' then jsonb_build_object('status', d.status)
      when 'layout' then jsonb_build_object('layout', d.layout_id)
      else (select jsonb_object_agg(k.key, x.v) from jsonb_object_keys(a.after) k (key)
        join lateral (select jsonb_build_object('category', d.category_id, 'folder', d.folder_id, 'tags', d.tags, 'template', d.is_template) -> k.key as v) x on true) end;
    if not force and (now_is - '{category_name,folder_name,layout_name}'::text[]) is distinct from (a.after - '{category_name,folder_name,layout_name}'::text[]) then
      return jsonb_build_object('action', a.id, 'name', d.name, 'what', a.action, 'now', case a.action
        when 'layout' then jsonb_build_object('layout_name', (select l.name from public.cv_documents l where l.id = d.layout_id))
        when 'details' then now_is || jsonb_build_object('category_name', (select g.name from public.cv_categories g where g.id = d.category_id), 'folder_name', (select g.name from public.cv_folders g where g.id = d.folder_id))
        else now_is end);
    end if;
    -- A category, a folder or a layout that's gone by now is left out.
    update public.cv_documents x set
      name = coalesce(a.before ->> 'name', x.name),
      status = coalesce(a.before ->> 'status', x.status),
      layout_id = case when a.before ? 'layout' then (select l.id from public.cv_documents l where l.id = (a.before ->> 'layout')::uuid) else x.layout_id end,
      category_id = case when a.before ? 'category' then (select g.id from public.cv_categories g where g.id = (a.before ->> 'category')::uuid) else x.category_id end,
      folder_id = case when a.before ? 'folder' then (select g.id from public.cv_folders g where g.id = (a.before ->> 'folder')::uuid) else x.folder_id end,
      tags = case when a.before ? 'tags' then array(select jsonb_array_elements_text(a.before -> 'tags')) else x.tags end,
      is_template = case when a.before ? 'template' then (a.before ->> 'template')::boolean else x.is_template end
      where x.id = d.id;
    return null;
  end if;

  -- A new or deleted game, as its files. The two lists of games are everyone's, so only this
  -- game is put in or taken out of them.
  if a.action = 'create' and not exists (select 1 from public.portfolio_changes x where x.path = 'src/content/games/' || a.item || '.mdx') then
    raise exception 'The new game "%" was committed or thrown away since. Delete it on the Games page if it should go.', a.name using errcode = '55000';
  end if;
  if a.action = 'delete' and exists (select 1 from jsonb_each(a.after) as x (path, row) where x.row ->> 'kind' = 'delete')
    and not exists (select 1 from public.portfolio_changes x where x.path = 'src/content/games/' || a.item || '.mdx') then
    raise exception 'Deleting "%" was committed or thrown away since. The History page has it if it should come back.', a.name using errcode = '55000';
  end if;
  if not force then
    texts := array(select e.after ->> 'content' from public.claude_actions e where e.kind = 'post' and e.item = a.item and e.id > a.id and e.reverted_at is null and e.after ? 'content' order by e.id desc limit 1);
    for c in select * from public.portfolio_changes x where x.path ~ ('^src/content/games/' || a.item || '[./]') loop
      if a.after -> c.path is null or a.after -> c.path ->> 'kind' is distinct from c.kind
        or (c.kind = 'text' and c.content is distinct from coalesce(texts[1], a.after -> c.path ->> 'content')) then
        return jsonb_build_object('action', a.id, 'name', a.name, 'what', 'content');
      end if;
    end loop;
  end if;
  for f in select x.path, x.row from jsonb_each(a.before) as x (path, row) loop
    if f.path in ('src/content/games/order.json', 'src/content/games/hero.json') then
      select * into c from public.portfolio_changes x where x.path = f.path;
      if c.content is not distinct from (a.after -> f.path ->> 'content') then
        if jsonb_typeof(f.row) = 'null' then
          delete from public.portfolio_changes x where x.path = f.path;
        else
          update public.portfolio_changes x set content = f.row ->> 'content' where x.path = f.path;
        end if;
      elsif c.content is not null then
        slugs := array(select jsonb_array_elements_text(c.content::jsonb));
        old_slugs := array(select jsonb_array_elements_text((a.lists ->> f.path)::jsonb));
        if a.action = 'create' then
          slugs := array_remove(slugs, a.item);
        elsif a.item = any (old_slugs) and not a.item = any (slugs) then
          -- After the same game as before, or first.
          spot := coalesce(array_position(slugs, old_slugs[array_position(old_slugs, a.item) - 1]), 0);
          slugs := slugs[:spot] || a.item || slugs[spot + 1:];
        end if;
        update public.portfolio_changes x set content = public.claude_list_text(slugs) where x.path = f.path;
      end if;
    elsif jsonb_typeof(f.row) = 'null' then
      delete from public.portfolio_changes x where x.path = f.path;
    else
      insert into public.portfolio_changes (path, kind, content, base_sha) values (f.path, f.row ->> 'kind', f.row ->> 'content', f.row ->> 'base_sha')
        on conflict (path) do update set kind = excluded.kind, content = excluded.content, base_sha = excluded.base_sha;
    end if;
  end loop;
  if a.action = 'create' then
    delete from public.portfolio_changes x where x.path ~ ('^src/content/games/' || a.item || '[./]');
    update public.claude_actions e set settled_at = coalesce(e.settled_at, now()), reverted_at = now(), reverted_by = (select auth.uid())
      where e.kind = 'post' and e.item = a.item and e.id > a.id and e.reverted_at is null and e.request_id = a.request_id;
  end if;
  return null;
end;
$$;

-- Reverts actions, the newest first, all or none. When people changed any of it afterward, nothing
-- happens and it says what's in the way, unless `force` says to go over that. Texts aren't
-- reverted here: the panel takes out only Claude's words and keeps everyone's around them.
create function public.claude_revert(actions bigint[], force boolean default false)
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

-- What the panel has to show, as before, with what each request did.
create or replace function public.claude_current()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, d.dismissed_at,
      public.claude_done(r.id) as done,
      (select m.body from public.claude_messages m where m.request_id = r.id and m.outcome is null and r.replied_at is not null order by m.id desc limit 1) as reply
    from public.claude_requests r
    left join public.claude_dismissed d on d.request_id = r.id and d.user_id = (select auth.uid())
    where r.settled_at is null
      or (r.asked_by = (select auth.uid()) and r.finished_at is not null and (d.dismissed_at is null or d.dismissed_at < r.finished_at))
    order by r.asked_at desc limit 100
  ) shown;
$$;

-- Everything it ever did, newest first, a page at a time.
create function public.claude_history(older_than timestamptz default null, many int default 30)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do,
      public.claude_done(r.id) as done
    from public.claude_requests r
    where (older_than is null or r.asked_at < older_than) and exists (select 1 from public.claude_actions a where a.request_id = r.id)
    order by r.asked_at desc limit least(many, 100)
  ) shown;
$$;

revoke execute on function
  public.claude_forget_item(), public.cv_used_by(uuid), public.claude_record(uuid, text, text, text, text, jsonb, jsonb, text, jsonb), public.claude_settle_requests(uuid[]),
  public.claude_item(text, text), public.claude_done(uuid), public.claude_read(uuid, text, text), public.claude_check_layout(public.cv_documents, int),
  public.claude_save(uuid, text, text, jsonb, text, text, text, text, int, text, text), public.claude_title(text, text), public.claude_finish(uuid, text, text),
  public.claude_check_person(bigint[]), public.claude_leftovers(bigint[]), public.claude_close(bigint[], boolean), public.claude_list_text(text[]),
  public.claude_put_back(public.claude_actions, boolean), public.claude_revert(bigint[], boolean), public.claude_history(timestamptz, int)
  from public, anon, authenticated;
grant execute on function
  public.claude_done(uuid), public.claude_read(uuid, text, text), public.claude_save(uuid, text, text, jsonb, text, text, text, text, int, text, text), public.claude_finish(uuid, text, text),
  public.claude_close(bigint[], boolean), public.claude_revert(bigint[], boolean), public.claude_history(timestamptz, int)
  to authenticated;
