-- Review before commit: Editors and Moderators mark their saved changes ready for review,
-- and an Admin or the Owner commits them (the Edge Function's commit action now needs
-- admin, in supabase/functions/portfolio/logic.ts).
--
-- Ready is a mark on the change as it is now. Saving the change again clears it, so what
-- an Admin sees as ready is what its author finished, not something edited since.

alter table public.portfolio_changes
  add column ready_at timestamptz,
  add column ready_by uuid references auth.users (id) on delete set null,
  add constraint portfolio_changes_ready_both check ((ready_at is null) = (ready_by is null));

-- Who saved last, and when, still come from the session, and only an actual edit counts.
-- Marking a change ready leaves them alone: only portfolio_set_ready (below) changes the
-- ready columns, so an update that changes them is a mark. Saving the same text again
-- leaves them alone too. Any other save is an edit and clears the mark. An upload always
-- counts as an edit, since its row stays the same while the file in the bucket changes.
create or replace function public.portfolio_stamp_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (
    (new.ready_at, new.ready_by) is distinct from (old.ready_at, old.ready_by)
    or (new.kind <> 'file' and (new.kind, new.content, new.base_sha) is not distinct from (old.kind, old.content, old.base_sha))
  ) then
    new.updated_by := old.updated_by;
    new.updated_at := old.updated_at;
    return new;
  end if;
  new.updated_by := (select auth.uid());
  new.updated_at := now();
  new.ready_at := null;
  new.ready_by := null;
  return new;
end;
$$;

-- Marks the saved changes to `paths` ready for review, or takes the mark off. The caller
-- must be allowed to write every one of them, the same rule as saving them. No column
-- grant covers ready_at and ready_by, so this is the only way to set them, and the time
-- and who marked them come from the session.
create function public.portfolio_set_ready(paths text[], ready boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  path text;
begin
  foreach path in array paths loop
    if not public.portfolio_can_write(path) then
      raise exception 'You can''t mark % ready', path using errcode = '42501';
    end if;
  end loop;

  update public.portfolio_changes c
    set ready_at = case when ready then now() end,
        ready_by = case when ready then (select auth.uid()) end
    -- Only rows whose mark changes, so each update is one the trigger reads as a mark.
    where c.path = any (paths) and (c.ready_at is not null) <> ready;
end;
$$;

revoke execute on function public.portfolio_set_ready(text[], boolean) from public, anon;
grant execute on function public.portfolio_set_ready(text[], boolean) to authenticated;
