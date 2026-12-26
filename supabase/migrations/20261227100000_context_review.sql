-- Proposed changes to the career context follow the same steps as everything else on the Changes
-- page. A proposal arrives in review. The Owner can send it back with a note, which puts it in
-- Editing, and it's in review again once someone edits it or says it's ready. Approving and
-- declining stay as they were: only the Owner, in person.

alter table public.context_proposals
  add column returned_at timestamptz,
  add column returned_by uuid references auth.users (id) on delete set null,
  add column return_note text check (char_length(return_note) <= 1000);

create function public.context_send_back(proposal uuid, expected int, note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.context_proposals := public.context_deciding(proposal, expected);
begin
  update public.context_proposals
    set returned_at = now(), returned_by = (select auth.uid()), return_note = nullif(btrim(context_send_back.note), '')
    where id = p.id;
end;
$$;

-- Ready as it is, for who wrote it or the Owner, after talking about the note.
create function public.context_ready(proposal uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.is_connected_app() then
    raise exception 'Only a person can say it''s ready, in the panel' using errcode = '42501';
  end if;
  update public.context_proposals
    set returned_at = null, returned_by = null, return_note = null
    where id = proposal and status = 'pending' and public.context_can_use()
      and (author = (select auth.uid()) or public.portfolio_my_role() = 'owner');
  if not found then
    raise exception 'There is no waiting proposal of yours with that id' using errcode = 'P0002';
  end if;
end;
$$;

-- An edit answers the note.
create function public.context_edited()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.returned_at := null;
  new.returned_by := null;
  new.return_note := null;
  return new;
end;
$$;
create trigger context_proposals_edited
  before update of revision on public.context_proposals
  for each row when (new.revision <> old.revision)
  execute function public.context_edited();

revoke execute on function public.context_send_back(uuid, int, text), public.context_ready(uuid), public.context_edited() from public, anon, authenticated;
grant execute on function public.context_send_back(uuid, int, text), public.context_ready(uuid) to authenticated;
