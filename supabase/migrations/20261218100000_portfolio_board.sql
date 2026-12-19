-- The review board: after an Editor or Moderator marks a change ready, an Admin approves it
-- or sends it back with an optional note, and the Owner publishes what's approved (the
-- portfolio function's commit and publish actions, Owner only).
--
-- Like the ready mark, approval belongs to the change as it was approved: an edit takes the
-- change back to the start, clearing both. A send-back note stays through edits, so the
-- author can read it while fixing, and goes when they mark the change ready again.

alter table public.portfolio_changes
  add column approved_at timestamptz,
  add column approved_by uuid references auth.users (id) on delete set null,
  add column review_note text check (char_length(review_note) <= 1000),
  add column noted_by uuid references auth.users (id) on delete set null,
  add column noted_at timestamptz,
  add constraint portfolio_changes_approved_both check ((approved_at is null) = (approved_by is null)),
  add constraint portfolio_changes_noted_both check ((noted_at is null) = (noted_by is null)),
  add constraint portfolio_changes_note_sent check (noted_at is not null or review_note is null);

-- The review columns change only through the functions below (no column grant covers
-- them), so an update that changes any of them is a review step, not an edit, and leaves
-- who saved last alone. Saving the same text again is no edit either. Any other save is
-- an edit: it clears ready and approval, and keeps a send-back note. An upload always
-- counts as an edit, since its row stays the same while the file in the bucket changes.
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
  new.updated_by := (select auth.uid());
  new.updated_at := now();
  new.ready_at := null;
  new.ready_by := null;
  new.approved_at := null;
  new.approved_by := null;
  return new;
end;
$$;

-- Throws unless the caller may save every one of `paths`. `verb` names the step in the error.
create function public.portfolio_check_paths(paths text[], verb text)
returns void
language plpgsql
stable
set search_path = ''
as $$
declare
  path text;
begin
  foreach path in array paths loop
    if not public.portfolio_can_write(path) then
      raise exception 'You can''t % %', verb, path using errcode = '42501';
    end if;
  end loop;
end;
$$;

-- Throws unless the caller is an Admin or the Owner.
create function public.portfolio_check_reviewer()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.portfolio_rank(public.portfolio_my_role()) < public.portfolio_rank('admin') then
    raise exception 'Only an Admin or the Owner reviews changes' using errcode = '42501';
  end if;
end;
$$;

-- Marking ready now also clears a send-back note, which it answers, and taking the mark off
-- also takes off an approval, since the change is back in the works.
create or replace function public.portfolio_set_ready(paths text[], ready boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.portfolio_check_paths(paths, 'mark');

  if ready then
    update public.portfolio_changes c
      set ready_at = now(), ready_by = (select auth.uid()), review_note = null, noted_by = null, noted_at = null
      where c.path = any (paths) and c.ready_at is null;
  else
    update public.portfolio_changes c
      set ready_at = null, ready_by = null, approved_at = null, approved_by = null
      where c.path = any (paths) and (c.ready_at is not null or c.approved_at is not null);
  end if;
end;
$$;

-- Approves saved changes for the Owner to publish, or takes the approval back. Only changes
-- marked ready, or saved last by an Admin or the Owner, who skip review.
create function public.portfolio_approve(paths text[], approved boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.portfolio_check_reviewer();
  perform public.portfolio_check_paths(paths, 'approve');

  if approved then
    if exists (
      select 1 from public.portfolio_changes c
      left join public.portfolio_members m on m.user_id = c.updated_by
      where c.path = any (paths) and c.ready_at is null
        and public.portfolio_rank(m.role) < public.portfolio_rank('admin')
    ) then
      raise exception 'Only changes marked ready for review can be approved' using errcode = '42501';
    end if;
    update public.portfolio_changes c
      set approved_at = now(), approved_by = (select auth.uid())
      where c.path = any (paths) and c.approved_at is null;
  else
    update public.portfolio_changes c
      set approved_at = null, approved_by = null
      where c.path = any (paths) and c.approved_at is not null;
  end if;
end;
$$;

-- Gives saved changes back to their author, with an optional note: ready and approval come
-- off, and the note stays until the author marks them ready again.
create function public.portfolio_send_back(paths text[], note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.portfolio_check_reviewer();
  perform public.portfolio_check_paths(paths, 'send back');

  update public.portfolio_changes c
    set ready_at = null, ready_by = null, approved_at = null, approved_by = null,
        review_note = nullif(btrim(note), ''), noted_by = (select auth.uid()), noted_at = now()
    where c.path = any (paths);
end;
$$;

revoke execute on function public.portfolio_check_paths(text[], text), public.portfolio_check_reviewer() from public, anon, authenticated;
revoke execute on function public.portfolio_approve(text[], boolean), public.portfolio_send_back(text[], text) from public, anon;
grant execute on function public.portfolio_approve(text[], boolean), public.portfolio_send_back(text[], text) to authenticated;
