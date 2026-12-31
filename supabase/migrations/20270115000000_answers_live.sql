-- The answers to a job's form get what the CVs, letters and emails have: people type in them together, comment on
-- them, and go back to how they were. They stay one row for each question, since a form takes them one by one.
-- It's the CVs' own engine (cv_steps, cv_move and the shape of its changes), on tables of their own.

-- Every other write of an answer still works as it did, and becomes a change like the typed ones.
alter table public.job_answers add column text_version int not null default 1;

-- The edits of the last day, to bring an open editor up to date.
create table public.job_answer_changes (
  answer_id uuid not null references public.job_answers (id) on delete cascade,
  version int not null,
  changes jsonb not null,
  -- The open editor it came from, "claude", or nothing for one that wasn't typed.
  client text not null check (char_length(client) <= 40),
  -- Starts a row of its own in the history.
  is_fresh boolean not null default false,
  author uuid references auth.users (id) on delete set null,
  made_at timestamptz not null default now(),
  primary key (answer_id, version)
);
create table public.job_answer_versions (
  id uuid primary key default gen_random_uuid(),
  answer_id uuid not null references public.job_answers (id) on delete cascade,
  number int not null,
  content text not null,
  authors uuid[] not null default '{}',
  through_claude boolean not null default false,
  started_at timestamptz not null default now(),
  saved_at timestamptz not null default now(),
  unique (answer_id, number)
);
create table public.job_answer_notes (
  id uuid primary key default gen_random_uuid(),
  answer_id uuid not null references public.job_answers (id) on delete cascade,
  reply_to uuid references public.job_answer_notes (id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  from_pos int,
  to_pos int,
  quote text check (char_length(quote) <= 500),
  color text check (color in ('red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink')),
  author uuid default auth.uid() references auth.users (id) on delete set null,
  through_claude boolean not null default public.is_connected_app(),
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  done boolean not null default false,
  check (num_nulls(from_pos, to_pos, quote) in (0, 3) and from_pos <= to_pos)
);
create index job_answer_notes_answer on public.job_answer_notes (answer_id, created_at);

insert into public.job_answer_versions (answer_id, number, content, authors, through_claude, started_at, saved_at)
  select a.id, 1, a.answer, array_remove(array[a.updated_by], null), a.through_claude, a.updated_at, a.updated_at from public.job_answers a;

-- Writing ----------------------------------------------------------------------------------------------------

-- What a text that was written whole changed, as one step in the middle: what both start and end with stays.
create function public.job_text_change(was text, is_now text) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  start int := 0;
  tail int := 0;
  high int := least(char_length(was), char_length(is_now));
  middle int;
  gone text;
  here text;
begin
  while start < high loop
    middle := (start + high + 1) / 2;
    if left(was, middle) = left(is_now, middle) then start := middle; else high := middle - 1; end if;
  end loop;
  high := least(char_length(was), char_length(is_now)) - start;
  while tail < high loop
    middle := (tail + high + 1) / 2;
    if right(was, middle) = right(is_now, middle) then tail := middle; else high := middle - 1; end if;
  end loop;
  gone := substr(was, start + 1, char_length(was) - start - tail);
  here := substr(is_now, start + 1, char_length(is_now) - start - tail);
  return case when start > 0 then to_jsonb(array[public.cv_length(left(was, start))]) else '[]' end
    || jsonb_build_array(to_jsonb(array[public.cv_length(gone)]) || case when here = '' then '[]' else to_jsonb(string_to_array(here, E'\n')) end)
    || case when tail > 0 then to_jsonb(array[public.cv_length(right(was, tail))]) else '[]' end;
end;
$$;

create or replace function public.job_before_answer() returns trigger
language plpgsql security definer set search_path = '' as $$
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
  -- One that was typed comes with its changes and its number (job_answer_push).
  if tg_op = 'UPDATE' and new.answer is distinct from old.answer and new.text_version = old.text_version then
    new.text_version := old.text_version + 1;
    insert into public.job_answer_changes (answer_id, version, changes, client, is_fresh, author)
      values (new.id, new.text_version, public.job_text_change(old.answer, new.answer), case when public.is_connected_app() then 'claude' else '' end, true, (select auth.uid()));
  end if;
  return new;
end;
$$;

-- What goes with every change to an answer's text: its comments move along, its history has it, and the open
-- editors hear about it.
create function public.job_answer_written() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  c record;
  made jsonb;
  source text;
  is_fresh boolean;
begin
  if tg_op = 'INSERT' then
    insert into public.job_answer_versions (answer_id, number, content, authors, through_claude) values (new.id, new.text_version, new.answer, array_remove(array[me], null), public.is_connected_app());
    return null;
  end if;
  for c in select * from public.job_answer_changes x where x.answer_id = new.id and x.version > old.text_version order by x.version loop
    update public.job_answer_notes n
      set from_pos = public.cv_move(c.changes, n.from_pos, 1),
          to_pos = greatest(public.cv_move(c.changes, n.from_pos, 1), public.cv_move(c.changes, n.to_pos, -1))
      where n.answer_id = new.id and n.from_pos is not null;
  end loop;
  select jsonb_agg(x.changes order by x.version), max(x.client), bool_or(x.is_fresh) into made, source, is_fresh
    from public.job_answer_changes x where x.answer_id = new.id and x.version > old.text_version;
  delete from public.job_answer_changes x where x.answer_id = new.id and x.made_at < now() - interval '1 day';
  update public.job_answer_versions v
    set content = new.answer, number = new.text_version, saved_at = now(), authors = case when me = any (v.authors) then v.authors else v.authors || me end
    where not is_fresh and v.answer_id = new.id and v.number = old.text_version and v.through_claude = new.through_claude
      and v.started_at > now() - interval '30 minutes'
      and (me = any (v.authors) or v.saved_at > now() - interval '2 minutes');
  if not found then
    insert into public.job_answer_versions (answer_id, number, content, authors, through_claude) values (new.id, new.text_version, new.answer, array_remove(array[me], null), new.through_claude);
  end if;
  perform realtime.send(
    jsonb_build_object('answer', new.id, 'base', old.text_version, 'version', new.text_version, 'client', source, 'author', me)
      || case when octet_length(made::text) < 100000 then jsonb_build_object('updates', made) else '{}' end,
    'edit', 'job:' || new.job_id, true);
  return null;
end;
$$;
create trigger job_answer_made after insert on public.job_answers
  for each row execute function public.job_answer_written();
create trigger job_answer_written after update of answer on public.job_answers
  for each row when (new.answer is distinct from old.answer) execute function public.job_answer_written();

create function public.job_answer_since(target uuid, base int) returns jsonb
language sql stable set search_path = '' as $$
  select case when missed.count = a.text_version - base
    then jsonb_build_object('version', a.text_version, 'updates', missed.updates)
    else jsonb_build_object('version', a.text_version, 'content', a.answer) end
  from public.job_answers a
  cross join lateral (
    select count(*), coalesce(jsonb_agg(jsonb_build_object('changes', c.changes, 'client', c.client, 'author', c.author) order by c.version), '[]') as updates
    from public.job_answer_changes c where c.answer_id = a.id and c.version > base
  ) missed
  where a.id = target;
$$;

-- An answer that's locked, after its job, which is the order Claude's saves lock them in.
create function public.job_answer_lock(target uuid) returns public.job_answers
language plpgsql set search_path = '' as $$
declare
  a public.job_answers;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  perform 1 from public.jobs j where j.id = (select x.job_id from public.job_answers x where x.id = target) for update;
  select * into a from public.job_answers x where x.id = target for update;
  if not found then
    raise exception 'This answer doesn''t exist anymore' using errcode = 'P0002';
  end if;
  return a;
end;
$$;

-- What someone typed on version `base`, or what they're missing when someone else was first. As cv_push().
create function public.job_answer_push(target uuid, base int, updates jsonb, body text, client text, fresh boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  a public.job_answers := public.job_answer_lock(target);
  u record;
  sizes record;
  size int := public.cv_length(a.answer);
  reached int := a.text_version;
begin
  if a.text_version <> base then
    return public.job_answer_since(a.id, base) || '{"saved": false}';
  end if;
  for u in select * from jsonb_array_elements(updates) with ordinality as x (changes, place) order by place loop
    select coalesce(sum(s.before), 0) as before, coalesce(sum(s.after), 0) as after into sizes from public.cv_steps(u.changes) s;
    if sizes.before <> size then
      raise exception 'This edit doesn''t fit the text' using errcode = '22023';
    end if;
    size := sizes.after;
    reached := reached + 1;
    insert into public.job_answer_changes (answer_id, version, changes, client, is_fresh, author) values (a.id, reached, u.changes, client, fresh, (select auth.uid()));
  end loop;
  if public.cv_length(body) <> size then
    raise exception 'This edit doesn''t fit the text' using errcode = '22023';
  end if;
  -- Its number goes up even when the text ends as it began, since the editor counts each edit.
  update public.job_answers x set answer = body, text_version = reached where x.id = a.id;
  return jsonb_build_object('saved', true, 'version', reached);
end;
$$;

create function public.job_answer_pull(target uuid, base int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  return public.job_answer_since(target, base);
end;
$$;

-- Comments ---------------------------------------------------------------------------------------------------

create function public.job_answer_read_notes(target uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('version', a.text_version, 'notes', coalesce((
    select jsonb_agg(to_jsonb(n) order by n.created_at) from public.job_answer_notes n where n.answer_id = a.id), '[]'))
  from public.job_answers a where a.id = target;
$$;

create function public.job_answer_add_note(target uuid, body text, reply_to uuid default null, base int default null, from_pos int default null, to_pos int default null, quote text default null, color text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  a public.job_answers := public.job_answer_lock(target);
  c record;
  seen int := base;
begin
  if reply_to is not null and not exists (select 1 from public.job_answer_notes n where n.id = job_answer_add_note.reply_to and n.answer_id = a.id and n.reply_to is null) then
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
  if from_pos is not null then
    for c in select * from public.job_answer_changes x where x.answer_id = a.id and x.version > base order by x.version loop
      from_pos := public.cv_move(c.changes, from_pos, 1);
      to_pos := greatest(from_pos, public.cv_move(c.changes, to_pos, -1));
      seen := c.version;
    end loop;
    if seen is distinct from a.text_version or from_pos < 0 or to_pos > public.cv_length(a.answer) then
      raise exception 'The text changed too much meanwhile. Select the words again.' using errcode = '55000';
    end if;
  end if;
  insert into public.job_answer_notes (answer_id, reply_to, body, from_pos, to_pos, quote, color, author) values (a.id, reply_to, body, from_pos, to_pos, quote, color, (select auth.uid()));
end;
$$;

create trigger job_answer_before_note_change before update of body, color on public.job_answer_notes
  for each row when (new.body is distinct from old.body or new.color is distinct from old.color) execute function public.cv_before_note_change();

create function public.job_answer_notes_announce() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  one uuid := coalesce(new.answer_id, old.answer_id);
begin
  perform realtime.send(jsonb_build_object('answer', one), 'notes', 'job:' || a.job_id, true) from public.job_answers a where a.id = one;
  return null;
end;
$$;
create trigger job_answer_notes_announce after insert or delete or update of body, done, color on public.job_answer_notes
  for each row execute function public.job_answer_notes_announce();

-- Who can do what, as with the comments and the history of a CV ----------------------------------------------

alter table public.job_answer_changes enable row level security;
alter table public.job_answer_versions enable row level security;
alter table public.job_answer_notes enable row level security;
revoke all on public.job_answer_changes, public.job_answer_versions, public.job_answer_notes from anon, authenticated;
grant select on public.job_answer_versions to authenticated;
grant select, delete, update (body, done, color) on public.job_answer_notes to authenticated;
create policy "admins read versions of answers" on public.job_answer_versions for select to authenticated using ((select public.cv_can_use()));
create policy "admins read comments on answers" on public.job_answer_notes for select to authenticated using ((select public.cv_can_use()));
create policy "admins change comments on answers" on public.job_answer_notes for update to authenticated using ((select public.cv_can_use())) with check ((select public.cv_can_use()));
create policy "admins delete their comments on answers" on public.job_answer_notes for delete to authenticated using (author = (select auth.uid()) and (select public.cv_can_use()));

-- For Claude -------------------------------------------------------------------------------------------------

-- As it was, with the open comments on each answer.
create or replace function public.claude_open(request uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  opened jsonb := public.claude_open_texts(request);
  adds boolean := (select r.adds_job and r.job_id is null from public.claude_requests r where r.id = request);
begin
  if adds then
    -- What it reads is a stranger's text, so what this Claude starts by itself right after needs a yes.
    insert into public.job_readers (user_id) values ((select auth.uid())) on conflict (user_id) do update set read_at = now();
  end if;
  if jsonb_array_length(coalesce(opened -> 'answers', '[]')) > 0 then
    opened := jsonb_set(opened, '{answers}', (
      select jsonb_agg(a.one || jsonb_build_object('comments', (
        select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'quote', n.quote, 'body', n.body, 'by', m.display_name, 'answers', (
          select coalesce(jsonb_agg(jsonb_build_object('body', b.body, 'by', w.display_name, 'through_claude', b.through_claude) order by b.created_at), '[]')
          from public.job_answer_notes b left join public.portfolio_members w on w.user_id = b.author where b.reply_to = n.id)) order by n.from_pos nulls first, n.created_at), '[]')
        from public.job_answer_notes n left join public.portfolio_members m on m.user_id = n.author
        where n.answer_id = (a.one ->> 'id')::uuid and n.reply_to is null and not n.done)) order by a.place)
      from jsonb_array_elements(opened -> 'answers') with ordinality a (one, place)));
  end if;
  return opened || jsonb_build_object('adds_job', adds);
end;
$$;

create or replace function public.claude_answer(request uuid, comment uuid, body text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.claude_requests := public.claude_lock(request);
  doc uuid := (select n.document_id from public.cv_notes n where n.id = comment);
  about text := (select n.game from public.portfolio_notes n where n.id = comment);
  one uuid := (select n.answer_id from public.job_answer_notes n where n.id = comment);
  kind text := case when doc is not null then 'cv' when one is not null then 'answer' else 'post' end;
begin
  if num_nonnulls(doc, about, one) = 0 then
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
  perform public.claude_check_scope(r, kind, coalesce(doc::text, one::text, about));
  perform public.claude_check_hold(r.id, 'answer', kind, coalesce(doc::text, one::text, about));
  if doc is not null then
    perform public.cv_add_note(doc, body, comment);
  elsif one is not null then
    perform public.job_answer_add_note(one, body, comment);
  elsif public.portfolio_can_answer(comment, about) then
    insert into public.portfolio_notes (game, reply_to, body, author) values (about, comment, body, (select auth.uid()));
  else
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
end;
$$;

revoke execute on function
  public.job_text_change(text, text), public.job_answer_written(), public.job_answer_since(uuid, int), public.job_answer_lock(uuid), public.job_answer_push(uuid, int, jsonb, text, text, boolean), public.job_answer_pull(uuid, int),
  public.job_answer_read_notes(uuid), public.job_answer_add_note(uuid, text, uuid, int, int, int, text, text), public.job_answer_notes_announce()
  from public, anon, authenticated;
grant execute on function
  public.job_answer_push(uuid, int, jsonb, text, text, boolean), public.job_answer_pull(uuid, int), public.job_answer_read_notes(uuid), public.job_answer_add_note(uuid, text, uuid, int, int, int, text, text)
  to authenticated;
