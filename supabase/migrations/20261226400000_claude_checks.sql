-- Whether a CV still fits its page and compiles after Claude saved it. Only the panel can draw a
-- CV, so an open one does it after each of Claude's saves and leaves the result here, and the
-- connector waits a moment for it before it answers.

create table public.claude_checks (
  document_id uuid primary key references public.cv_documents (id) on delete cascade,
  -- What was drawn.
  version int not null,
  layout_version int,
  -- Null when it doesn't compile.
  pages int check (pages between 0 and 1000),
  -- What the compiler said, as short texts.
  problems jsonb not null default '[]' check (jsonb_typeof(problems) = 'array' and octet_length(problems::text) <= 10000),
  checked_at timestamptz not null default now()
);
alter table public.claude_checks enable row level security;
revoke all on public.claude_checks from anon, authenticated;

-- The documents to draw for an item: a CV itself, or the ones that use a layout.
create function public.claude_drawn(doc uuid)
returns table (id uuid, name text, version int, layout_version int, is_checked boolean)
language sql
stable
set search_path = ''
as $$
  select d.id, d.name, d.version, l.version, c.document_id is not null
  from public.cv_documents d
  left join public.cv_documents l on l.id = d.layout_id
  left join public.claude_checks c on c.document_id = d.id and c.version = d.version and c.layout_version is not distinct from l.version
  where d.kind = 'cv' and (d.id = doc or d.layout_id = doc) and d.status <> 'trashed' and d.frozen_at is null;
$$;

-- What an open panel should draw now: what Claude changed in the last minutes and nobody drew since.
create function public.claude_to_check()
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select case when public.cv_can_use() and not public.is_connected_app() then coalesce(array_agg(distinct d.id), '{}') else '{}' end
  from public.claude_actions a
  join lateral public.claude_drawn(a.item::uuid) d on not d.is_checked
  where a.kind <> 'post' and a.action <> 'delete' and a.made_at > now() - interval '10 minutes';
$$;

create function public.claude_checked(doc uuid, version int, layout_version int, pages int, problems jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.cv_can_use() or public.is_connected_app() then
    raise exception 'Only the panel checks a CV' using errcode = '42501';
  end if;
  insert into public.claude_checks as c (document_id, version, layout_version, pages, problems) values (doc, version, layout_version, pages, problems)
    on conflict (document_id) do update set version = excluded.version, layout_version = excluded.layout_version, pages = excluded.pages, problems = excluded.problems, checked_at = now()
    where c.version <= excluded.version;
end;
$$;

-- For the connector: the results there are for an item as it is now, how many are still missing,
-- and whether anyone who could draw them has the panel open.
create function public.claude_check(request uuid, doc uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  return jsonb_build_object(
    'results', (select coalesce(jsonb_agg(jsonb_build_object('name', d.name, 'pages', c.pages, 'problems', c.problems) order by d.name), '[]')
      from public.claude_drawn(doc) d join public.claude_checks c on c.document_id = d.id where d.is_checked),
    'missing', (select count(*) from public.claude_drawn(doc) d where not d.is_checked),
    'is_open', exists (select 1 from public.portfolio_members m where m.role in ('owner', 'admin') and m.seen_at > now() - interval '2 minutes'));
end;
$$;

revoke execute on function public.claude_drawn(uuid), public.claude_to_check(), public.claude_checked(uuid, int, int, int, jsonb), public.claude_check(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claude_to_check(), public.claude_checked(uuid, int, int, int, jsonb), public.claude_check(uuid, uuid) to authenticated;
