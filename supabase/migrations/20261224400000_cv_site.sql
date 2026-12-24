-- Which of the site's CVs came from the library. The CV editor makes a PDF of a CV and asks
-- for it to replace one on the site, which is a saved change like any other uploaded file,
-- reviewed and published from the Changes page. The change says what its PDF was made from.
-- What the site has is written down when the portfolio function commits that PDF
-- (cv_published), not before.
--
-- Editing a CV's text is another thing, with a review of its own (cv_review.sql). It never
-- touches a PDF that's waiting here.

alter table public.portfolio_changes
  -- The CV this PDF was made from, and the versions of its text and its layout. Null for any
  -- other file. No foreign keys: the PDF stays as it is when that CV gets deleted.
  add column cv_id uuid,
  add column cv_version int,
  add column cv_layout_id uuid,
  add column cv_layout_version int,
  add constraint portfolio_changes_cv_file check (cv_id is null or (kind = 'file' and path ~ '\.pdf$')),
  add constraint portfolio_changes_cv_version check ((cv_id is null) = (cv_version is null));

-- The site's CVs by the PDF's path, which the database can act on. Which role page has which
-- PDF stays in the site's cvs.json.
drop trigger cv_documents_announce on public.cv_documents;
alter table public.cv_documents
  add column site_path text check (site_path is null or (public.portfolio_path_role(site_path) is not null and site_path ~ '\.pdf$')),
  add column site_layout_id uuid references public.cv_documents (id) on delete set null;
update public.cv_documents
  set site_path = 'public/Roger_Egito_CV' || case when site_role = 'general' then '' else '_' || initcap(site_role) end || '.pdf',
      site_layout_id = layout_id
  where site_role is not null and site_version is not null;
-- Its index and the rule that a layout has none go with it.
alter table public.cv_documents drop column site_role;
alter table public.cv_documents
  add constraint cv_documents_layout_plain check (kind = 'cv' or (folder_id is null and category_id is null and site_path is null and not is_template and frozen_at is null)),
  add constraint cv_documents_site_version check ((site_path is null) = (site_version is null));
update public.cv_documents set site_layout_version = null, site_at = null where site_path is null;
create unique index cv_documents_site_path on public.cv_documents (site_path) where site_path is not null;
create trigger cv_documents_announce
  after insert or delete or update of name, folder_id, category_id, tags, is_template, layout_id, status, site_path, site_version, frozen_at on public.cv_documents
  for each row execute function public.cv_announce();
revoke update (site_version, site_layout_version, site_at) on public.cv_documents from authenticated;

-- Members save paths, kinds and texts directly, and what a PDF was made from only through
-- cv_put_on_site(). So a PDF they save over a CV's is one they uploaded, not that CV's anymore.
create function public.cv_let_go()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.cv_id := null;
  new.cv_version := null;
  new.cv_layout_id := null;
  new.cv_layout_version := null;
  return new;
end;
$$;
create trigger portfolio_changes_by_hand
  before update on public.portfolio_changes
  for each row when (current_user = 'authenticated')
  execute function public.cv_let_go();

-- Asks for the PDF just uploaded at `path` to replace the site's, which puts it in review. It
-- was made from these versions of the CV and its layout, which stay in the history. `base` is
-- the site's file it replaces.
create function public.cv_put_on_site(doc uuid, path text, version int, layout_version int, base text)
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
  select * into d from public.cv_documents where id = doc;
  if not found or d.kind <> 'cv' then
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

-- For the portfolio function, once a PDF is committed: which CV the site has at `path` now, or
-- none for one that was uploaded by hand or deleted.
create function public.cv_published(path text, doc uuid, version int, layout_id uuid, layout_version int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.cv_documents d
    set site_path = null, site_version = null, site_layout_id = null, site_layout_version = null, site_at = null
    where d.site_path = cv_published.path and d.id is distinct from doc;
  update public.cv_documents d
    set site_path = cv_published.path, site_version = cv_published.version, site_layout_version = cv_published.layout_version, site_at = now(),
        -- The layout can be gone by now.
        site_layout_id = (select l.id from public.cv_documents l where l.id = cv_published.layout_id)
    where d.id = doc;
end;
$$;

revoke execute on function
  public.cv_let_go(), public.cv_put_on_site(uuid, text, int, int, text), public.cv_published(text, uuid, int, uuid, int)
  from public, anon, authenticated;
grant execute on function public.cv_put_on_site(uuid, text, int, int, text) to authenticated;
grant execute on function public.cv_published(text, uuid, int, uuid, int) to service_role;

-- What's there already -------------------------------------------------------------------

-- Until now a CV counted as on the site from the moment its PDF was saved as a change. Where
-- that PDF is still waiting it's the change that's this CV's, and the site has another one.
alter table public.portfolio_changes disable trigger portfolio_stamp_change;
update public.portfolio_changes c
  set cv_id = d.id, cv_version = d.site_version, cv_layout_id = d.site_layout_id, cv_layout_version = d.site_layout_version
  from public.cv_documents d
  where d.site_path = c.path and c.kind = 'file';
alter table public.portfolio_changes enable trigger portfolio_stamp_change;
-- Both the site's and the waiting ones stay in the history.
update public.cv_versions v set pinned = true
  from public.cv_documents d
  where d.site_path is not null
    and ((v.document_id = d.id and v.number = d.site_version) or (v.document_id = d.site_layout_id and v.number = d.site_layout_version));
update public.cv_documents d
  set site_path = null, site_version = null, site_layout_id = null, site_layout_version = null, site_at = null
  where exists (select 1 from public.portfolio_changes c where c.cv_id = d.id);
