-- How many comments each CV has, for the lists of CVs.

-- The open comments of each CV that has any, like {"<id>": 3}. Answers are part of the
-- comment they're under. It reads as the caller, so only the Owner and Admins get any.
create function public.cv_note_counts()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(document_id, notes), '{}')
  from (select document_id, count(*) as notes from public.cv_notes where reply_to is null and not done group by document_id) counted;
$$;

-- The library hears about comments that came, went or were resolved. Only the open editor did.
create function public.cv_announce_note_count()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform realtime.send(jsonb_build_object('id', coalesce(new.document_id, old.document_id)), 'changed', 'cvs', true);
  return null;
end;
$$;
create trigger cv_notes_announce_count
  after insert or delete or update of done on public.cv_notes
  for each row execute function public.cv_announce_note_count();

revoke execute on function public.cv_note_counts(), public.cv_announce_note_count() from public, anon, authenticated;
grant execute on function public.cv_note_counts() to authenticated;
