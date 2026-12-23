-- Colors for the portfolio's admin panel: one for each member, which marks what they wrote
-- and where they are in a CV, and one that a comment on a CV can have.

-- Members --------------------------------------------------------------------------------

alter table public.portfolio_members add column color text check (color ~ '^#[0-9a-f]{6}$');

-- The color that the fewest members have, so two people only share one when all are taken.
create function public.portfolio_free_color()
returns text
language sql
volatile
set search_path = ''
as $$
  select p.color
  from unnest(array['#ff9f5a', '#7ee08a', '#e58cff', '#5ad1e8', '#ffd84d', '#ff8fa3', '#8fa8ff', '#c3d96b']) with ordinality as p (color, place)
  left join public.portfolio_members m on m.color = p.color
  group by p.color, p.place
  order by count(m.user_id), p.place
  limit 1;
$$;

do $$
declare
  member uuid;
begin
  for member in select user_id from public.portfolio_members order by public.portfolio_rank(role) desc, user_id loop
    update public.portfolio_members set color = public.portfolio_free_color() where user_id = member;
  end loop;
end;
$$;

alter table public.portfolio_members
  alter column color set default public.portfolio_free_color(),
  alter column color set not null;

-- Changes a member's color: their own, or that of someone below them, like their role.
create function public.portfolio_set_color(new_color text, target uuid default auth.uid())
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_role text;
begin
  select role into target_role from public.portfolio_members where user_id = target;
  if target_role is null then
    raise exception 'No member with that id' using errcode = 'P0002';
  end if;
  if target is distinct from (select auth.uid())
    and public.portfolio_rank((select public.portfolio_my_role())) <= public.portfolio_rank(target_role) then
    raise exception 'You can only change your own color, or that of someone below you' using errcode = '42501';
  end if;
  update public.portfolio_members set color = lower(new_color) where user_id = target;
  -- The open CVs show it right away.
  perform realtime.send('{}', 'changed', 'cvs', true);
end;
$$;

revoke execute on function public.portfolio_free_color(), public.portfolio_set_color(text, uuid) from public, anon, authenticated;
grant execute on function public.portfolio_set_color(text, uuid) to authenticated;

-- Comments -------------------------------------------------------------------------------

-- By name, since the panel picks shades its text can be read on. Null is no color.
alter table public.cv_notes
  add column color text check (color in ('red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'));

grant update (color) on public.cv_notes to authenticated;

-- A comment's color is its author's to change, like its words, but isn't an edit of them.
create or replace function public.cv_before_note_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.author is distinct from (select auth.uid()) then
    raise exception 'Only its author can change a comment' using errcode = '42501';
  end if;
  if new.body is distinct from old.body then
    new.edited_at := now();
  end if;
  return new;
end;
$$;

drop trigger cv_before_note_change on public.cv_notes;
create trigger cv_before_note_change
  before update of body, color on public.cv_notes
  for each row when (new.body is distinct from old.body or new.color is distinct from old.color) execute function public.cv_before_note_change();

drop trigger cv_notes_announce on public.cv_notes;
create trigger cv_notes_announce
  after insert or delete or update of body, done, color on public.cv_notes
  for each row execute function public.cv_announce();

-- The same function with a color. It replaces the old one, since with both a call without a
-- color could mean either.
drop function public.cv_add_note(uuid, text, uuid, int, int, int, text);
create function public.cv_add_note(doc uuid, body text, reply_to uuid default null, base int default null, from_pos int default null, to_pos int default null, quote text default null, color text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents;
  c record;
  seen int := base;
begin
  if not public.cv_can_use() then
    raise exception 'Only an Admin can comment on CVs' using errcode = '42501';
  end if;
  -- Locked, so no edit moves the text between reading the changes and adding the comment.
  select * into d from public.cv_documents where id = doc for update;
  if not found then
    raise exception 'This CV doesn''t exist anymore' using errcode = 'P0002';
  end if;
  if reply_to is not null and not exists (
    select 1 from public.cv_notes n where n.id = cv_add_note.reply_to and n.document_id = doc and n.reply_to is null) then
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
  if from_pos is not null then
    for c in select * from public.cv_changes x where x.document_id = doc and x.version > base order by x.version loop
      from_pos := public.cv_move(c.changes, from_pos, 1);
      to_pos := greatest(from_pos, public.cv_move(c.changes, to_pos, -1));
      seen := c.version;
    end loop;
    if seen is distinct from d.version or from_pos < 0 or to_pos > public.cv_length(d.content) then
      raise exception 'The text changed too much meanwhile. Select the words again.' using errcode = '55000';
    end if;
  end if;
  insert into public.cv_notes (document_id, reply_to, body, from_pos, to_pos, quote, color, author)
    values (doc, reply_to, body, from_pos, to_pos, quote, color, (select auth.uid()));
end;
$$;

revoke execute on function public.cv_add_note(uuid, text, uuid, int, int, int, text, text) from public, anon;
grant execute on function public.cv_add_note(uuid, text, uuid, int, int, int, text, text) to authenticated;
