-- A reply to Claude that only loads what it's about: which texts the person means is saved with
-- it, and claude_open says so, with which of them someone changed since Claude did. And the chat a
-- request is worked on in, which the person pastes once to go on there.

alter table public.claude_messages add column about jsonb check (jsonb_typeof(about) = 'array' and jsonb_array_length(about) <= 20);
alter table public.claude_requests add column chat_url text check (chat_url ~ '^https://claude\.ai/chat/[0-9a-f-]{36}$');
grant select (chat_url) on public.claude_requests to authenticated;

-- ── replying ─────────────────────────────────────────────────────────────────────────

-- Texts by their kind and id, once each.
create function public.claude_about(given jsonb) returns jsonb
language plpgsql immutable strict set search_path = '' as $$
begin
  if exists (select 1 from jsonb_array_elements(given) x (item)
    where coalesce(x.item ->> 'kind', '') not in ('cv', 'layout', 'post', 'site', 'answer') or char_length(coalesce(x.item ->> 'item', '')) not between 1 and 200) then
    raise exception 'A reply is about CVs, letters, layouts, pages, settings or answers' using errcode = '22023';
  end if;
  return (select coalesce(jsonb_agg(distinct jsonb_build_object('kind', x.item ->> 'kind', 'item', x.item ->> 'item')), '[]') from jsonb_array_elements(given) x (item));
end;
$$;

drop function public.claude_reply(uuid, text);
-- Without `about`, from a panel that doesn't say it yet, Claude gets the whole request again.
create function public.claude_reply(request uuid, body text, about jsonb default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the Owner and Admins of the panel can answer Claude' using errcode = '42501';
  end if;
  update public.claude_requests r set replied_at = now(), stopped_at = null
    where r.id = request and r.asked_by = (select auth.uid()) and r.started_at is not null;
  if not found then
    raise exception 'Only whoever asked Claude for this can answer it' using errcode = 'P0002';
  end if;
  insert into public.claude_messages (request_id, author, body, about) values (request, (select auth.uid()), body, public.claude_about(claude_reply.about));
end;
$$;

-- ── opening it ───────────────────────────────────────────────────────────────────────

-- Whether a text isn't how Claude left it in a request, because someone changed or reverted it since.
create function public.claude_is_changed(request uuid, of_kind text, of_item text) returns boolean
language sql stable set search_path = '' as $$
  select coalesce((
    select a.reverted_at is not null or (a.after ->> 'content') is distinct from case of_kind
      when 'answer' then (select x.answer from public.job_answers x where x.id::text = of_item)
      when 'post' then (select x.content from public.portfolio_changes x where x.path = public.claude_path(of_kind, of_item))
      when 'site' then (select x.content from public.portfolio_changes x where x.path = public.claude_path(of_kind, of_item))
      else (select x.content from public.cv_documents x where x.id::text = of_item) end
    from public.claude_actions a
    where a.request_id = request and a.kind = of_kind and a.item = of_item and a.after ? 'content' order by a.id desc limit 1), false);
$$;

-- What the person's last words are about, or null for a request that hasn't got any or that has to be read whole.
create function public.claude_focus(request uuid) returns jsonb
language sql stable set search_path = '' as $$
  select (select coalesce(jsonb_agg(x.item || jsonb_build_object('is_changed', public.claude_is_changed(request, x.item ->> 'kind', x.item ->> 'item')) order by x.place), '[]')
    from jsonb_array_elements(m.about) with ordinality x (item, place))
  from public.claude_requests r
  join lateral (select n.about from public.claude_messages n where n.request_id = r.id and n.outcome is null order by n.id desc limit 1) m on m.about is not null
  where r.id = request and r.replied_at is not null;
$$;

create or replace function public.claude_open(request uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  return public.claude_open_saved(request) || jsonb_build_object(
    'about', public.claude_focus(request),
    'pdfs', (
      select coalesce(jsonb_agg(jsonb_build_object('role', p.role, 'name', d.name, 'is_done', p.done_at is not null, 'problem', p.problem, 'notes', p.notes) order by p.asked_at), '[]')
      from public.claude_pdfs p join public.cv_documents d on d.id = p.document_id where p.request_id = request));
end;
$$;

-- ── the chat it's worked on in ───────────────────────────────────────────────────────

-- Null takes it out again.
create function public.claude_set_chat(request uuid, url text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the Owner and Admins of the panel can say which chat it is' using errcode = '42501';
  end if;
  update public.claude_requests r set chat_url = url where r.id = request and r.asked_by = (select auth.uid());
  if not found then
    raise exception 'Only whoever asked Claude for this has its chat' using errcode = 'P0002';
  end if;
end;
$$;

create or replace function public.claude_current(job uuid default null) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, r.from_chat, r.chat_url, d.dismissed_at,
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

revoke execute on function
  public.claude_about(jsonb), public.claude_reply(uuid, text, jsonb), public.claude_is_changed(uuid, text, text), public.claude_focus(uuid), public.claude_set_chat(uuid, text)
  from public, anon, authenticated;
grant execute on function public.claude_reply(uuid, text, jsonb), public.claude_set_chat(uuid, text) to authenticated;
