-- An upload's change only says that there's a file, and the file itself is in the bucket. So a new
-- file over an approved one kept the approval, when it went straight to the bucket and not through
-- the panel. Now a file that arrives there is an edit of its change, whoever puts it there: it takes
-- the approval off, like a new text does.

-- Storage finishes an upload as itself, with nobody signed in, so who saved it can also come from
-- whoever makes the edit. Members can't set updated_by (no column grant covers it).
create or replace function public.portfolio_stamp_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (
    (new.ready_at, new.ready_by, new.approved_at, new.approved_by, new.review_note, new.noted_by, new.noted_at)
      is distinct from (old.ready_at, old.ready_by, old.approved_at, old.approved_by, old.review_note, old.noted_by, old.noted_at)
    or (new.kind <> 'file' and (new.kind, new.content, new.base_sha) is not distinct from (old.kind, old.content, old.base_sha))
  ) then
    new.updated_by := old.updated_by;
    new.updated_at := old.updated_at;
    return new;
  end if;
  new.updated_by := coalesce((select auth.uid()), new.updated_by);
  new.updated_at := now();
  new.through_claude := public.is_connected_app();
  new.ready_at := null;
  new.ready_by := null;
  new.approved_at := null;
  new.approved_by := null;
  return new;
end;
$$;

-- A CV's PDF isn't that CV's anymore either, until cv_put_on_site says so again.
create function public.portfolio_file_arrived()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.portfolio_changes c
    set updated_by = coalesce(new.owner_id::uuid, c.updated_by), cv_id = null, cv_version = null, cv_layout_id = null, cv_layout_version = null
    where c.path = new.name and c.kind = 'file';
  return null;
end;
$$;
revoke execute on function public.portfolio_file_arrived() from public, anon, authenticated;

create trigger portfolio_file_arrived
  after insert or update on storage.objects
  for each row when (new.bucket_id = 'portfolio-media')
  execute function public.portfolio_file_arrived();
