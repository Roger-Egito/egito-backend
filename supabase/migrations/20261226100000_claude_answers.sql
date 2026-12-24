-- Claude ends a request with an answer, which says how it went: done, partly done, blocked, or a
-- question. The answer stays over what it's about until whoever asked closes it, on any computer,
-- also after the edits were approved. They can answer back, and Claude reads that when the
-- request is opened in it again.

alter table public.claude_requests
  add column outcome text check (outcome in ('done', 'partly', 'blocked', 'question')),
  -- When the person last answered back.
  add column replied_at timestamptz;
update public.claude_requests set outcome = 'done' where finished_at is not null;
grant select (outcome, replied_at) on public.claude_requests to authenticated;

-- What both said, in order. claude_requests.summary is the last thing Claude said.
create table public.claude_messages (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.claude_requests (id) on delete cascade,
  -- Whose Claude it is, or who answered it.
  author uuid references auth.users (id) on delete set null,
  -- How it went, when it's Claude that says it. Null for a person's reply.
  outcome text check (outcome in ('done', 'partly', 'blocked', 'question')),
  body text not null check (char_length(btrim(body)) between 1 and 4000),
  said_at timestamptz not null default now()
);
create index claude_messages_request on public.claude_messages (request_id, id);
insert into public.claude_messages (request_id, author, outcome, body, said_at)
  select id, asked_by, 'done', summary, finished_at from public.claude_requests where finished_at is not null and btrim(summary) <> '';

-- Whose screen doesn't show an answer anymore. A newer one shows again.
create table public.claude_dismissed (
  request_id uuid references public.claude_requests (id) on delete cascade,
  user_id uuid default auth.uid() references auth.users (id) on delete cascade,
  dismissed_at timestamptz not null default now(),
  primary key (request_id, user_id)
);
-- What was approved before this isn't news to anyone.
insert into public.claude_dismissed (request_id, user_id) select id, asked_by from public.claude_requests where settled_at is not null;

alter table public.claude_messages enable row level security;
alter table public.claude_dismissed enable row level security;
revoke all on public.claude_messages, public.claude_dismissed from anon, authenticated;
grant select on public.claude_messages, public.claude_dismissed to authenticated;
create policy "members read what Claude said" on public.claude_messages for select to authenticated
  using (exists (select 1 from public.claude_requests r where r.id = request_id));
create policy "members read their own" on public.claude_dismissed for select to authenticated using (user_id = (select auth.uid()));

-- Someone's other computers hear about it too.
create trigger claude_dismissed_announce
  after insert or update on public.claude_dismissed
  for each statement execute function public.portfolio_announce('claude');

-- What the panel has to show: the requests whose edits are waiting, and the answers the person
-- hasn't closed. `name` is the CV's, and `reply` what was answered to the last thing Claude said.
create function public.claude_current()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, d.dismissed_at,
      (select m.body from public.claude_messages m where m.request_id = r.id and m.outcome is null and r.replied_at is not null order by m.id desc limit 1) as reply
    from public.claude_requests r
    left join public.claude_dismissed d on d.request_id = r.id and d.user_id = (select auth.uid())
    where r.settled_at is null
      or (r.asked_by = (select auth.uid()) and r.finished_at is not null and (d.dismissed_at is null or d.dismissed_at < r.finished_at))
    order by r.asked_at desc limit 100
  ) shown;
$$;

create function public.claude_dismiss(request uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.portfolio_is_member() then
    raise exception 'Only a member of the panel can close this' using errcode = '42501';
  end if;
  insert into public.claude_dismissed (request_id, user_id) values (request, (select auth.uid()))
    on conflict (request_id, user_id) do update set dismissed_at = now();
end;
$$;

-- Answers Claude back, for its next chat to read. Only whoever asked, since only their Claude can
-- open the request. One that was stopped takes edits again.
create function public.claude_reply(request uuid, body text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the Owner and Admins of the panel can answer Claude' using errcode = '42501';
  end if;
  update public.claude_requests r set replied_at = now(), stopped_at = null
    where r.id = request and r.asked_by = (select auth.uid()) and r.started_at is not null;
  if not found then
    raise exception 'Only whoever asked Claude for this can answer it' using errcode = 'P0002';
  end if;
  insert into public.claude_messages (request_id, author, body) values (request, (select auth.uid()), body);
end;
$$;

-- As it was, with how it went. An older connector doesn't say, and means it's done.
drop function public.claude_finish(uuid, text);
create function public.claude_finish(request uuid, summary text, outcome text default 'done')
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  update public.claude_requests q
    set finished_at = now(), heard_at = now(), summary = claude_finish.summary, outcome = claude_finish.outcome, replied_at = null
    where q.id = r.id;
  insert into public.claude_messages (request_id, author, outcome, body) values (r.id, r.asked_by, claude_finish.outcome, claude_finish.summary);
end;
$$;

-- An item as Claude reads it: its text as it is now, what the library says about it, and the
-- open comments with their answers. `version` names that text for claude_save(). `original` is a
-- game's page on the draft branch, for one with no saved change. Locks the item, so what's done
-- next in the same call is done to what was read.
create function public.claude_item(item_kind text, item_id text, original text)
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
    if c.kind = 'delete' then
      raise exception 'The game % is marked to be deleted, so it can''t be edited', item_id using errcode = '55000';
    elsif c.path is null and original is null then
      raise exception 'There''s no game called %', item_id using errcode = 'P0002';
    end if;
    return jsonb_build_object(
      'kind', 'post', 'id', item_id, 'name', item_id, 'version', coalesce(c.updated_at::text, 'original'), 'content', coalesce(c.content, original),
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
    'status', d.status, 'sent', d.frozen_at is not null,
    'layout', case when d.frozen_at is null then (select l.content from public.cv_documents l where l.id = d.layout_id) else nullif(d.frozen_layout, '') end,
    'comments', (
      select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'quote', n.quote, 'body', n.body, 'by', m.display_name, 'answers', (
        select coalesce(jsonb_agg(jsonb_build_object('body', a.body, 'by', w.display_name, 'through_claude', a.through_claude) order by a.created_at), '[]')
        from public.cv_notes a left join public.portfolio_members w on w.user_id = a.author where a.reply_to = n.id)) order by n.from_pos nulls first, n.created_at), '[]')
      from public.cv_notes n left join public.portfolio_members m on m.user_id = n.author
      where n.document_id = d.id and n.reply_to is null and not n.done));
end;
$$;

-- As it was, with what was said so far when the person answered back.
create or replace function public.claude_open(request uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  answer jsonb := public.claude_item(coalesce((select d.kind from public.cv_documents d where d.id = r.document_id), 'post'), coalesce(r.document_id::text, r.game), r.original);
begin
  update public.claude_requests set started_at = coalesce(started_at, now()), heard_at = now(), finished_at = null where id = r.id;
  return answer || jsonb_build_object('instructions', r.instructions, 'files', (
    select coalesce(jsonb_agg(jsonb_build_object('name', f.file ->> 'name', 'type', f.file ->> 'type') order by f.place), '[]')
    from jsonb_array_elements(r.files) with ordinality as f (file, place)),
    'saves', r.saves,
    'talk', case when r.replied_at is null then '[]' else (
      select coalesce(jsonb_agg(jsonb_build_object('outcome', m.outcome, 'body', m.body) order by m.id), '[]') from public.claude_messages m where m.request_id = r.id) end,
    'before', case when r.finished_at is null then (select e.before from public.claude_edits e where e.request_id = r.id order by e.id limit 1) end);
end;
$$;

revoke execute on function public.claude_item(text, text, text), public.claude_current(), public.claude_dismiss(uuid), public.claude_reply(uuid, text), public.claude_finish(uuid, text, text) from public, anon, authenticated;
grant execute on function public.claude_current(), public.claude_dismiss(uuid), public.claude_reply(uuid, text), public.claude_finish(uuid, text, text) to authenticated;
