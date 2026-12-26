-- A CV's links to the portfolio follow its type. Each type names one of the site's role pages,
-- and whoever draws a CV hands that to its layout (sys.inputs.role in Typst), which writes the
-- links. A CV that's sent keeps the role it had, like its layout.

alter table public.cv_categories
  -- The page's name in its address, like developer. Null for a type whose CVs link to the homepage.
  add column site_role text check (site_role ~ '^[a-z][a-z-]{0,29}$');

update public.cv_categories set site_role = lower(btrim(name)) where lower(btrim(name)) in ('developer', 'designer', 'writer');

grant insert (site_role), update (site_role) on public.cv_categories to authenticated;

-- The ones sent before this had no role, and their layouts don't ask for one.
alter table public.cv_documents
  add column frozen_role text,
  add constraint cv_documents_frozen_role check (frozen_role is null or frozen_at is not null);

create or replace function public.cv_before_write()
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
    and (new.content, new.version, new.layout_id, new.frozen_at, new.frozen_by, new.frozen_layout, new.frozen_layout_version, new.frozen_role, new.sent_to)
      is distinct from (old.content, old.version, old.layout_id, old.frozen_at, old.frozen_by, old.frozen_layout, old.frozen_layout_version, old.frozen_role, old.sent_to) then
    raise exception 'This CV was sent, so it can''t change. Copy it to reuse it.' using errcode = '55000';
  end if;
  return new;
end;
$$;

create or replace function public.cv_freeze(doc uuid, expected int, recipient text)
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
        frozen_layout = coalesce(l.content, ''), frozen_layout_version = l.version,
        frozen_role = (select c.site_role from public.cv_categories c where c.id = d.category_id)
    from (values (1)) as one (x) left join public.cv_documents l on l.id = d.layout_id
    where cv_documents.id = doc;
  update public.cv_versions set pinned = true where document_id = doc and number = expected;
end;
$$;
