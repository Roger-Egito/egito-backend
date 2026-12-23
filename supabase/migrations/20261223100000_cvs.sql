-- The CV library: every CV as Typst text, for the panel's CV editor. The Owner and Admins
-- can do everything here, and nobody else can read any of it. CVs hold contact details
-- and show where someone is applying, so nothing in these tables is ever public. A CV only
-- reaches the site as a PDF, through portfolio_changes like every other file.
--
-- Several people can type in the same CV at once. The database is what puts their edits in
-- order: an editor sends each edit with the version it was made on, cv_push() takes it only
-- if that's still the current one, and tells everyone else on the CV's private Realtime
-- channel. An editor that was late gets what it missed, moves its edit over that, and sends
-- it again. Edits are CodeMirror change sets, whose lengths and positions count UTF-16 units.
--
-- Everything else about a CV (name, category, folder, tags) is an ordinary update. A CV that was sent
-- is frozen: its text, its files and its layout stay as they were.

create function public.cv_can_use()
returns boolean
language sql
stable
set search_path = ''
as $$
  select public.portfolio_rank((select public.portfolio_my_role())) >= public.portfolio_rank('admin');
$$;

revoke execute on function public.cv_can_use() from public, anon;
grant execute on function public.cv_can_use() to authenticated;

-- Folders --------------------------------------------------------------------------------

-- Where the CVs are kept. A folder can be inside another one.
create table public.cv_folders (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 60),
  parent_id uuid references public.cv_folders (id) on delete restrict,
  created_at timestamptz not null default now()
);

create unique index cv_folders_name on public.cv_folders (parent_id, lower(btrim(name))) nulls not distinct;

insert into public.cv_folders (name) values ('Main'), ('Jobs');

-- Categories -----------------------------------------------------------------------------

-- The kind of job a CV is for. Its icon, a Font Awesome one, stands for the CV in the lists.
create table public.cv_categories (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 40),
  icon text not null check (icon ~ '^[a-z0-9-]{1,60}$'),
  created_at timestamptz not null default now()
);

create unique index cv_categories_name on public.cv_categories (lower(btrim(name)));

insert into public.cv_categories (name, icon) values
  ('General', 'id-card'), ('Developer', 'code'), ('Designer', 'pen-ruler'), ('Writer', 'feather-pointed');

-- CVs and layouts ------------------------------------------------------------------------

create table public.cv_documents (
  id uuid primary key default gen_random_uuid(),
  -- A layout is the shared look that CVs import as layout.typ.
  kind text not null check (kind in ('cv', 'layout')),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  -- Null for a CV in no folder.
  folder_id uuid references public.cv_folders (id) on delete restrict,
  -- Null for a CV in no category, like the ones of a category that was deleted.
  category_id uuid references public.cv_categories (id) on delete set null,
  tags text[] not null default '{}' check (cardinality(tags) <= 20),
  is_template boolean not null default false,
  -- Lines end in \n alone, like the editor's, or the edits' positions wouldn't fit.
  content text not null check (char_length(content) <= 200000 and content !~ '\r'),
  -- Goes up by one with every edit of the text or its files, so a version is always one
  -- exact text with one exact set of files.
  version int not null default 1,
  layout_id uuid references public.cv_documents (id) on delete restrict,
  copied_from uuid references public.cv_documents (id) on delete set null,
  copied_version int,
  status text not null default 'active' check (status in ('active', 'archived', 'trashed')),
  -- Which of the site's CVs this one is (a key of cvs.json), and the versions of its text
  -- and its layout last put there.
  site_role text check (site_role ~ '^[a-z]{1,30}$'),
  site_version int,
  site_layout_version int,
  site_at timestamptz,
  -- Set once, when the CV is sent. frozen_layout is the layout's text at that moment, empty
  -- for a CV without one.
  frozen_at timestamptz,
  frozen_by uuid references auth.users (id) on delete set null,
  frozen_layout text,
  frozen_layout_version int,
  sent_to text check (char_length(sent_to) <= 200),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  -- The last edit of the text, not of its name or tags.
  updated_by uuid default auth.uid() references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  -- A CV can go without a layout, like one made from a community template.
  check (kind = 'cv' or layout_id is null),
  check (kind = 'cv' or (folder_id is null and category_id is null and site_role is null and not is_template and frozen_at is null)),
  check ((frozen_at is null) = (frozen_layout is null))
);

-- Each of the site's CVs comes from one document.
create unique index cv_documents_site_role on public.cv_documents (site_role) where site_role is not null;
create index cv_documents_layout on public.cv_documents (layout_id);
create index cv_documents_folder on public.cv_documents (folder_id);
create index cv_documents_category on public.cv_documents (category_id);

-- The edits of the last day, in order, for editors that are catching up. version is the
-- document's version right after the edit.
create table public.cv_changes (
  document_id uuid references public.cv_documents (id) on delete cascade,
  version int,
  changes jsonb not null,
  -- Which open editor made it, so that editor recognizes its own.
  client text not null check (char_length(client) <= 40),
  author uuid references auth.users (id) on delete set null,
  made_at timestamptz not null default now(),
  primary key (document_id, version)
);

-- The history: one row per editing session, plus the ones someone named. number is the
-- document's version at the end of that session.
create table public.cv_versions (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.cv_documents (id) on delete cascade,
  number int not null,
  content text not null,
  -- Everyone who edited in the session, in the order they joined it.
  authors uuid[] not null default '{}',
  -- The layout it was drawn with, and that layout's version then.
  layout_id uuid references public.cv_documents (id) on delete set null,
  layout_version int,
  started_at timestamptz not null default now(),
  saved_at timestamptz not null default now(),
  label text not null default '' check (char_length(label) <= 200),
  -- When the studio approved this text in writing, if someone noted it.
  approved_on date,
  -- Something points at this version, like a copy, a download or a sent PDF, so later edits
  -- leave it be.
  pinned boolean not null default false,
  unique (document_id, number)
);

create index cv_versions_document on public.cv_versions (document_id, saved_at desc);

-- Comments between the people who edit a CV, on a piece of its text or on all of it. A reply
-- points at the comment it answers.
create table public.cv_notes (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.cv_documents (id) on delete cascade,
  reply_to uuid references public.cv_notes (id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  -- Where its words are in the current version, moved along by every edit, and the words
  -- themselves as they were. Both ends are the same once the words are deleted.
  from_pos int,
  to_pos int,
  quote text check (char_length(quote) <= 500),
  author uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  done boolean not null default false,
  check (num_nulls(from_pos, to_pos, quote) in (0, 3) and from_pos <= to_pos)
);

create index cv_notes_document on public.cv_notes (document_id, created_at);

-- The words the checks look for, one list per kind. They're here and not in the panel's
-- code, which is public, because some of them are confidential names.
create table public.cv_rules (
  kind text primary key check (kind in ('never', 'studio')),
  words text[] not null default '{}'
);
insert into public.cv_rules (kind) values ('never'), ('studio');

-- The files a CV or a layout uses: images, fonts, data and more Typst. A row never changes
-- except to say in which version the file went away, so the files of any version can be told.
create table public.cv_files (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.cv_documents (id) on delete cascade,
  -- As the text names it, like "photo.png" or "parts/skills.typ".
  path text not null check (
    char_length(path) between 1 and 200
    and path !~ '(^|/)\.{0,2}(/|$)'
    and path !~ '[\\[:cntrl:]]'
    and lower(path) not in ('main.typ', 'layout.typ')
  ),
  -- Its name in the cv-files bucket.
  object text not null,
  size int not null check (size between 0 and 5242880),
  added_in int not null,
  added_by uuid references auth.users (id) on delete set null,
  added_at timestamptz not null default now(),
  removed_in int
);

create unique index cv_files_path on public.cv_files (document_id, path) where removed_in is null;

-- Rules the columns can't say ------------------------------------------------------------

create function public.cv_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.layout_id is not null and (tg_op = 'INSERT' or new.layout_id is distinct from old.layout_id)
    and not exists (select 1 from public.cv_documents where id = new.layout_id and kind = 'layout') then
    raise exception 'A CV''s layout has to be a layout' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and old.frozen_at is not null
    and (new.content, new.version, new.layout_id, new.frozen_at, new.frozen_by, new.frozen_layout, new.frozen_layout_version, new.sent_to)
      is distinct from (old.content, old.version, old.layout_id, old.frozen_at, old.frozen_by, old.frozen_layout, old.frozen_layout_version, old.sent_to) then
    raise exception 'This CV was sent, so it can''t change. Copy it to reuse it.' using errcode = '55000';
  end if;
  return new;
end;
$$;

create trigger cv_before_write
  before insert or update on public.cv_documents
  for each row execute function public.cv_before_write();

-- A new document starts its history, and pins the version it was copied from, so what the
-- copy started as can always be compared.
create function public.cv_after_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.cv_versions (document_id, number, content, authors, layout_id, layout_version)
    values (new.id, new.version, new.content, array_remove(array[new.created_by], null), new.layout_id,
      (select l.version from public.cv_documents l where l.id = new.layout_id));
  update public.cv_versions set pinned = true where document_id = new.copied_from and number = new.copied_version;
  return null;
end;
$$;

create trigger cv_after_insert
  after insert on public.cv_documents
  for each row execute function public.cv_after_insert();

-- A folder never ends up inside itself, and deleting one deletes nothing in it: what it had
-- goes to the folder it was in.
create function public.cv_before_folder_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    update public.cv_documents set folder_id = old.parent_id where folder_id = old.id;
    update public.cv_folders set parent_id = old.parent_id where parent_id = old.id;
    return old;
  end if;
  -- One move at a time, or two could each be fine and make a circle together.
  perform pg_advisory_xact_lock(hashtext('cv_folders'));
  if exists (
    with recursive above as (
      select new.parent_id as id
      union
      select f.parent_id from public.cv_folders f join above a on f.id = a.id
    )
    select 1 from above where id = new.id
  ) then
    raise exception 'A folder can''t go inside itself' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger cv_before_folder_change
  before delete or update of parent_id on public.cv_folders
  for each row execute function public.cv_before_folder_change();

revoke execute on function public.cv_before_write(), public.cv_after_insert(), public.cv_before_folder_change() from public, anon, authenticated;

-- Editing the text -----------------------------------------------------------------------

-- A text's length the way CodeMirror counts it: characters outside the basic plane are two.
create function public.cv_length(words text)
returns int
language sql
immutable
set search_path = ''
as $$
  select char_length(words) + char_length(regexp_replace(words, '[^\U00010000-\U0010FFFF]', '', 'g'));
$$;

-- A change set is a list of steps: 5 keeps five units, [2] deletes two, and [2, "a", "b"]
-- puts the lines a and b in place of two. This lists each step's length before and after.
create function public.cv_steps(changes jsonb)
returns table (step bigint, kept boolean, before int, after int)
language sql
immutable
set search_path = ''
as $$
  select s.step, jsonb_typeof(s.value) = 'number',
    case jsonb_typeof(s.value) when 'number' then s.value::int else (s.value -> 0)::int end,
    case jsonb_typeof(s.value) when 'number' then s.value::int else
      (select coalesce(sum(public.cv_length(l.line) + 1) - 1, 0)::int
        from jsonb_array_elements_text(s.value) with ordinality as l (line, place) where l.place > 1) end
  from jsonb_array_elements(changes) with ordinality as s (value, step);
$$;

-- Where a position lands after a change. With side 1 it goes after text added right there,
-- with -1 it stays before it. The same rules as CodeMirror's mapPos.
create function public.cv_move(changes jsonb, pos int, side int)
returns int
language plpgsql
immutable
set search_path = ''
as $$
declare
  s record;
  a int := 0;
  b int := 0;
begin
  for s in select * from public.cv_steps(changes) order by step loop
    if s.kept then
      if a + s.before > pos then
        return b + pos - a;
      end if;
    elsif a + s.before > pos or (a + s.before = pos and side < 0 and s.before = 0) then
      return case when pos = a or side < 0 then b else b + s.after end;
    end if;
    a := a + s.before;
    b := b + s.after;
  end loop;
  return b;
end;
$$;

-- What someone at version `base` is missing: the edits since then, or the whole text when
-- some of those are gone already.
create function public.cv_since(doc uuid, base int)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select case when missed.count = d.version - base
    then jsonb_build_object('version', d.version, 'updates', missed.updates)
    else jsonb_build_object('version', d.version, 'content', d.content) end
  from public.cv_documents d
  cross join lateral (
    select count(*), coalesce(jsonb_agg(jsonb_build_object('changes', c.changes, 'client', c.client, 'author', c.author) order by c.version), '[]') as updates
    from public.cv_changes c where c.document_id = d.id and c.version > base
  ) missed
  where d.id = doc;
$$;

-- Locks a document for an edit, or says why it can't have one.
create function public.cv_lock(doc uuid)
returns public.cv_documents
language plpgsql
set search_path = ''
as $$
declare
  d public.cv_documents;
begin
  if not public.cv_can_use() then
    raise exception 'Only an Admin can edit CVs' using errcode = '42501';
  end if;
  select * into d from public.cv_documents where id = doc for update;
  if not found then
    raise exception 'This CV doesn''t exist anymore' using errcode = 'P0002';
  end if;
  if d.frozen_at is not null then
    raise exception 'This CV was sent, so it can''t change. Copy it to reuse it.' using errcode = '55000';
  end if;
  if d.status = 'trashed' then
    raise exception 'This CV is in the trash. Restore it to edit it.' using errcode = '55000';
  end if;
  return d;
end;
$$;

-- Makes edits of a document cv_lock() just locked: the text, the edits, the comments' places
-- and the history, all or nothing, and tells the editors that have it open.
--
-- One person's edits within half an hour share one row of the history. Someone else joins
-- that row when they edit within two minutes of its last edit, which is editing together.
-- `fresh` asks for a new row anyway.
create function public.cv_commit(d public.cv_documents, updates jsonb, body text, client text, fresh boolean)
returns int
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (select auth.uid());
  u record;
  reached int := d.version;
  size int := public.cv_length(d.content);
  sizes record;
  layout int := (select l.version from public.cv_documents l where l.id = d.layout_id);
begin
  for u in select * from jsonb_array_elements(updates) with ordinality as x (changes, place) order by place loop
    select sum(s.before) as before, sum(s.after) as after into sizes from public.cv_steps(u.changes) s;
    if coalesce(sizes.before, 0) <> size then
      raise exception 'This edit doesn''t fit the text' using errcode = '22023';
    end if;
    size := coalesce(sizes.after, 0);
    reached := reached + 1;
    insert into public.cv_changes (document_id, version, changes, client, author) values (d.id, reached, u.changes, client, me);
    update public.cv_notes n
      set from_pos = public.cv_move(u.changes, n.from_pos, 1),
          to_pos = greatest(public.cv_move(u.changes, n.from_pos, 1), public.cv_move(u.changes, n.to_pos, -1))
      where n.document_id = d.id and n.from_pos is not null;
  end loop;
  if public.cv_length(body) <> size then
    raise exception 'This edit doesn''t fit the text' using errcode = '22023';
  end if;

  update public.cv_documents
    set content = body, version = reached, updated_by = me, updated_at = now()
    where id = d.id;
  delete from public.cv_changes where document_id = d.id and made_at < now() - interval '1 day';

  update public.cv_versions v
    set content = body, number = reached, saved_at = now(), layout_id = d.layout_id, layout_version = layout,
        authors = case when me = any (v.authors) then v.authors else v.authors || me end
    where not fresh and v.document_id = d.id and v.number = d.version
      and v.label = '' and v.approved_on is null and not v.pinned
      and v.started_at > now() - interval '30 minutes'
      and (me = any (v.authors) or v.saved_at > now() - interval '2 minutes');
  if not found then
    insert into public.cv_versions (document_id, number, content, authors, layout_id, layout_version)
      values (d.id, reached, body, array[me], d.layout_id, layout);
  end if;

  -- A message holds 256 KB on the free plan. A bigger edit is only announced, and the
  -- editors ask for it.
  perform realtime.send(
    jsonb_build_object('base', d.version, 'version', reached, 'client', client, 'author', me)
      || case when octet_length(updates::text) < 100000 then jsonb_build_object('updates', updates) else '{}' end,
    'edit', 'cv:' || d.id, true);
  return reached;
end;
$$;

-- Takes edits made on version `base`, one change set each, with the text they lead to. When
-- someone else's edit got there first, nothing is saved and the answer is what's missing.
create function public.cv_push(doc uuid, base int, updates jsonb, body text, client text, fresh boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents := public.cv_lock(doc);
begin
  if d.version <> base then
    return public.cv_since(doc, base) || '{"saved": false}';
  end if;
  return jsonb_build_object('saved', true, 'version', public.cv_commit(d, updates, body, client, fresh));
end;
$$;

-- What an editor at version `base` is missing.
create function public.cv_pull(doc uuid, base int)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.cv_can_use() then
    raise exception 'Only an Admin can open CVs' using errcode = '42501';
  end if;
  return public.cv_since(doc, base);
end;
$$;

-- Files --------------------------------------------------------------------------------

-- An edit that leaves the text as it is, for a change of the files.
create function public.cv_bump(d public.cv_documents)
returns int
language sql
set search_path = ''
as $$
  select public.cv_commit(d, case when d.content = '' then '[[]]' else jsonb_build_array(jsonb_build_array(public.cv_length(d.content))) end, d.content, 'files', false);
$$;

-- Adds a file that's in the bucket already. To take the place of one with the same path,
-- `replaces` names it, so nobody replaces a file they haven't seen.
create function public.cv_put_file(doc uuid, path text, object text, size int, replaces uuid default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents := public.cv_lock(doc);
begin
  if object !~ ('^' || doc || '/files/[0-9a-f-]{36}$') then
    raise exception 'A file has to be in its CV''s own folder' using errcode = '22023';
  end if;
  update public.cv_files f set removed_in = d.version + 1
    where f.id = replaces and f.document_id = doc and f.removed_in is null;
  if exists (select 1 from public.cv_files f where f.document_id = doc and lower(f.path) = lower(cv_put_file.path) and f.removed_in is null) then
    raise exception 'There''s another file at % now. Look at it first.', path using errcode = '23505';
  end if;
  insert into public.cv_files (document_id, path, object, size, added_in, added_by)
    values (doc, path, object, size, d.version + 1, (select auth.uid()));
  perform public.cv_bump(d);
end;
$$;

create function public.cv_remove_file(file uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents := public.cv_lock((select f.document_id from public.cv_files f where f.id = file));
begin
  update public.cv_files f set removed_in = d.version + 1 where f.id = file and f.removed_in is null;
  if found then
    perform public.cv_bump(d);
  end if;
end;
$$;

-- Comments -----------------------------------------------------------------------------

-- Every comment with the version its places are for, read together.
create function public.cv_read_notes(doc uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('version', d.version, 'notes', coalesce((
    select jsonb_agg(to_jsonb(n) order by n.created_at) from public.cv_notes n where n.document_id = d.id), '[]'))
  from public.cv_documents d where d.id = doc;
$$;

-- Adds a comment, on a place of version `base` when it's about a piece of the text.
create function public.cv_add_note(doc uuid, body text, reply_to uuid default null, base int default null, from_pos int default null, to_pos int default null, quote text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents;
  c record;
  seen int := base;
begin
  if not public.cv_can_use() then
    raise exception 'Only an Admin can comment on CVs' using errcode = '42501';
  end if;
  -- Locked, so no edit moves the text between reading the changes and adding the comment.
  select * into d from public.cv_documents where id = doc for update;
  if not found then
    raise exception 'This CV doesn''t exist anymore' using errcode = 'P0002';
  end if;
  if reply_to is not null and not exists (
    select 1 from public.cv_notes n where n.id = cv_add_note.reply_to and n.document_id = doc and n.reply_to is null) then
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
  if from_pos is not null then
    for c in select * from public.cv_changes x where x.document_id = doc and x.version > base order by x.version loop
      from_pos := public.cv_move(c.changes, from_pos, 1);
      to_pos := greatest(from_pos, public.cv_move(c.changes, to_pos, -1));
      seen := c.version;
    end loop;
    if seen is distinct from d.version or from_pos < 0 or to_pos > public.cv_length(d.content) then
      raise exception 'The text changed too much meanwhile. Select the words again.' using errcode = '55000';
    end if;
  end if;
  insert into public.cv_notes (document_id, reply_to, body, from_pos, to_pos, quote, author)
    values (doc, reply_to, body, from_pos, to_pos, quote, (select auth.uid()));
end;
$$;

-- Anyone here can settle a comment, but only its author can change its words.
create function public.cv_before_note_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.author is distinct from (select auth.uid()) then
    raise exception 'Only its author can change a comment' using errcode = '42501';
  end if;
  new.edited_at := now();
  return new;
end;
$$;

create trigger cv_before_note_change
  before update of body on public.cv_notes
  for each row when (new.body is distinct from old.body) execute function public.cv_before_note_change();

-- Sending ------------------------------------------------------------------------------

-- Freezes a CV as it was sent. `expected` is the version the person was looking at.
create function public.cv_freeze(doc uuid, expected int, recipient text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents;
begin
  if not public.cv_can_use() then
    raise exception 'Only an Admin can mark a CV as sent' using errcode = '42501';
  end if;
  select * into d from public.cv_documents where id = doc for update;
  if not found or d.kind <> 'cv' then
    raise exception 'This CV doesn''t exist anymore' using errcode = 'P0002';
  end if;
  if d.version <> expected then
    raise exception 'Someone changed this CV meanwhile. Look at it again first.' using errcode = '55000';
  end if;
  update public.cv_documents
    set frozen_at = now(), frozen_by = (select auth.uid()), sent_to = nullif(btrim(recipient), ''),
        frozen_layout = coalesce(l.content, ''), frozen_layout_version = l.version
    from (values (1)) as one (x) left join public.cv_documents l on l.id = d.layout_id
    where cv_documents.id = doc;
  update public.cv_versions set pinned = true where document_id = doc and number = expected;
end;
$$;

-- Telling the open pages ---------------------------------------------------------------

-- The library hears about folders and categories, and about CVs that came, went or changed anything but
-- their text, and an editor hears about its comments. Edits are announced by cv_commit().
create function public.cv_announce()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name in ('cv_documents', 'cv_folders', 'cv_categories') then
    perform realtime.send(jsonb_build_object('id', coalesce(new.id, old.id)), 'changed', 'cvs', true);
  else
    perform realtime.send('{}', 'notes', 'cv:' || coalesce(new.document_id, old.document_id), true);
  end if;
  return null;
end;
$$;

create trigger cv_documents_announce
  after insert or delete or update of name, folder_id, category_id, tags, is_template, layout_id, status, site_role, site_version, frozen_at on public.cv_documents
  for each row execute function public.cv_announce();
create trigger cv_folders_announce
  after insert or delete or update on public.cv_folders
  for each row execute function public.cv_announce();
create trigger cv_categories_announce
  after insert or delete or update on public.cv_categories
  for each row execute function public.cv_announce();
create trigger cv_notes_announce
  after insert or delete or update of body, done on public.cv_notes
  for each row execute function public.cv_announce();

-- Only the Owner and Admins join these channels, to listen and to show their cursor.
create policy "admins hear cv channels" on realtime.messages for select to authenticated
  using (((select realtime.topic()) = 'cvs' or (select realtime.topic()) like 'cv:%') and (select public.cv_can_use()));
create policy "admins speak in cv channels" on realtime.messages for insert to authenticated
  with check ((select realtime.topic()) like 'cv:%' and (select public.cv_can_use()));

-- Functions are for the panel's own calls, and the ones they're built from for nobody.
revoke execute on function
  public.cv_length(text), public.cv_steps(jsonb), public.cv_move(jsonb, int, int), public.cv_since(uuid, int), public.cv_lock(uuid),
  public.cv_commit(public.cv_documents, jsonb, text, text, boolean), public.cv_bump(public.cv_documents), public.cv_before_note_change(), public.cv_announce(),
  public.cv_push(uuid, int, jsonb, text, text, boolean), public.cv_pull(uuid, int), public.cv_freeze(uuid, int, text),
  public.cv_put_file(uuid, text, text, int, uuid), public.cv_remove_file(uuid),
  public.cv_read_notes(uuid), public.cv_add_note(uuid, text, uuid, int, int, int, text)
  from public, anon, authenticated;
grant execute on function
  public.cv_push(uuid, int, jsonb, text, text, boolean), public.cv_pull(uuid, int), public.cv_freeze(uuid, int, text),
  public.cv_put_file(uuid, text, text, int, uuid), public.cv_remove_file(uuid),
  public.cv_read_notes(uuid), public.cv_add_note(uuid, text, uuid, int, int, int, text)
  to authenticated;

-- Who can do what ------------------------------------------------------------------------

alter table public.cv_folders enable row level security;
alter table public.cv_categories enable row level security;
alter table public.cv_documents enable row level security;
alter table public.cv_versions enable row level security;
alter table public.cv_notes enable row level security;
alter table public.cv_rules enable row level security;
alter table public.cv_changes enable row level security;
alter table public.cv_files enable row level security;

revoke all on public.cv_folders, public.cv_categories, public.cv_documents, public.cv_versions, public.cv_notes, public.cv_rules, public.cv_changes, public.cv_files from anon, authenticated;

grant select, insert (name, parent_id), update (name, parent_id), delete on public.cv_folders to authenticated;
create policy "admins manage cv folders" on public.cv_folders for all to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));

grant select, insert (name, icon), update (name, icon), delete on public.cv_categories to authenticated;
create policy "admins manage cv categories" on public.cv_categories for all to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));

grant select, delete on public.cv_documents to authenticated;
grant insert (kind, name, folder_id, category_id, tags, is_template, content, layout_id, copied_from, copied_version) on public.cv_documents to authenticated;
-- Not the text, its version or the frozen columns: those only change through the functions.
grant update (name, folder_id, category_id, tags, is_template, layout_id, status, site_role, site_version, site_layout_version, site_at) on public.cv_documents to authenticated;

create policy "admins read cvs" on public.cv_documents for select to authenticated using ((select public.cv_can_use()));
create policy "admins add cvs" on public.cv_documents for insert to authenticated with check ((select public.cv_can_use()));
create policy "admins change cvs" on public.cv_documents for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));
-- Trash first, always.
create policy "admins delete trashed cvs" on public.cv_documents for delete to authenticated using ((select public.cv_can_use()) and status = 'trashed');

grant select on public.cv_versions to authenticated;
grant update (label, approved_on, pinned) on public.cv_versions to authenticated;
create policy "admins read versions" on public.cv_versions for select to authenticated using ((select public.cv_can_use()));
create policy "admins label versions" on public.cv_versions for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));

grant select, delete on public.cv_notes to authenticated;
grant update (body, done) on public.cv_notes to authenticated;
create policy "admins read notes" on public.cv_notes for select to authenticated using ((select public.cv_can_use()));
create policy "admins change notes" on public.cv_notes for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));
create policy "authors delete their notes" on public.cv_notes for delete to authenticated using ((select public.cv_can_use()) and author = (select auth.uid()));

grant select on public.cv_files to authenticated;
create policy "admins read files" on public.cv_files for select to authenticated using ((select public.cv_can_use()));

grant select, update (words) on public.cv_rules to authenticated;
create policy "admins read rules" on public.cv_rules for select to authenticated using ((select public.cv_can_use()));
create policy "admins change rules" on public.cv_rules for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));

-- The bucket ---------------------------------------------------------------------------

-- Each document has a folder: <version>-<layout version>.pdf for what went to the site,
-- sent.pdf for the one an employer got, files/ for its own files, and packages/ for the
-- Typst packages it was sent with. Nothing here is ever replaced, and it can only be removed
-- once its document is in the trash.
insert into storage.buckets (id, name, public, file_size_limit) values ('cv-files', 'cv-files', false, 5242880);

create policy "admins read cv files" on storage.objects
  for select to authenticated
  using (bucket_id = 'cv-files' and (select public.cv_can_use()));

create policy "admins add cv files" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'cv-files' and (select public.cv_can_use()) and name ~ '^[0-9a-f-]{36}/(([0-9]+-[0-9]+|sent)\.pdf|files/[0-9a-f-]{36}|packages/[a-z0-9_.-]+\.tar\.gz)$');

create policy "admins remove trashed cv files" on storage.objects
  for delete to authenticated
  using (bucket_id = 'cv-files' and (select public.cv_can_use())
    and exists (select 1 from public.cv_documents d where d.id::text = split_part(objects.name, '/', 1) and d.status = 'trashed'));
