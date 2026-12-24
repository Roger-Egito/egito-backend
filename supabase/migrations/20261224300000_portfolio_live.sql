-- Approving names the versions that were on the screen, and the open panels hear about every
-- saved change as it happens, so several people can write in the same post at once.

-- Approving ----------------------------------------------------------------------------------

-- `versions` are the updated_at of each path as the Admin saw it. A change saved again since
-- then is refused, so nobody approves a text they never read. Taking an approval back needs none.
drop function public.portfolio_approve(text[], boolean);
create function public.portfolio_approve(paths text[], approved boolean, versions timestamptz[] default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  changed text;
begin
  perform public.portfolio_check_reviewer();
  perform public.portfolio_check_paths(paths, 'approve');

  if approved then
    if cardinality(versions) is distinct from cardinality(paths) then
      raise exception 'This panel is out of date. Reload the page, then look at the changes again.';
    end if;
    -- An edit on its way waits here, and takes the approval off once it's in.
    perform 1 from public.portfolio_changes c where c.path = any (paths) order by c.path for update;
    select seen.path into changed
      from unnest(paths, versions) as seen (path, version)
      left join public.portfolio_changes c on c.path = seen.path
      where c.updated_at is distinct from seen.version
      limit 1;
    if found then
      raise exception 'Someone changed % while you were reading it. Look at the new version first.', changed;
    end if;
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

revoke execute on function public.portfolio_approve(text[], boolean, timestamptz[]) from public, anon;
grant execute on function public.portfolio_approve(text[], boolean, timestamptz[]) to authenticated;

-- Live editing -------------------------------------------------------------------------------

-- The one stretch of letters that turns a text into another: {"from", "to", "insert"}, where
-- the first two are places in the old one.
create function public.portfolio_edit(before text, after text)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  most int := least(char_length(before), char_length(after));
  head int := 0;
  tail int := 0;
  high int := most;
  middle int;
begin
  -- How many letters both start with, by halves, and then how many of the rest they end with.
  while head < high loop
    middle := (head + high + 1) / 2;
    if left(before, middle) = left(after, middle) then head := middle; else high := middle - 1; end if;
  end loop;
  high := most - head;
  while tail < high loop
    middle := (tail + high + 1) / 2;
    if right(before, middle) = right(after, middle) then tail := middle; else high := middle - 1; end if;
  end loop;
  return jsonb_build_object('from', head, 'to', char_length(before) - tail, 'insert', substr(after, head + 1, char_length(after) - head - tail));
end;
$$;
revoke execute on function public.portfolio_edit(text, text) from public, anon, authenticated;

-- On the channel the comments use too: which file was saved, and as which version. Without
-- `at`, it's a review step, or the change was committed or thrown away. An edit to a text that
-- was a change already comes along, with the version it was made to (`was`) and the rest of the
-- row, so nobody has to read the whole post again for each few letters. A long one doesn't:
-- Realtime keeps its messages for days, and they count as part of the database.
create function public.portfolio_announce_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  edit jsonb;
begin
  if tg_op = 'DELETE' then
    perform realtime.send(jsonb_build_object('path', old.path), 'change', 'posts', true);
  elsif tg_op = 'INSERT' or new.updated_at is distinct from old.updated_at then
    if tg_op = 'UPDATE' and old.kind = 'text' and new.kind = 'text' then
      edit := public.portfolio_edit(old.content, new.content);
    end if;
    perform realtime.send(
      jsonb_build_object('path', new.path, 'at', new.updated_at)
        || case when char_length(edit ->> 'insert') <= 2000 then jsonb_build_object('was', old.updated_at, 'edit', edit, 'row', to_jsonb(new) - 'content') else '{}' end,
      'change', 'posts', true);
  elsif new is distinct from old then
    perform realtime.send(jsonb_build_object('path', new.path), 'change', 'posts', true);
  end if;
  return null;
end;
$$;
revoke execute on function public.portfolio_announce_change() from public, anon, authenticated;
create trigger portfolio_changes_announce
  after insert or delete or update on public.portfolio_changes
  for each row execute function public.portfolio_announce_change();

-- Each game has a channel, "post:<game>", where its open editors say who's there and where
-- their cursors are.
create policy "members hear each other in posts" on realtime.messages for select to authenticated
  using ((select realtime.topic()) like 'post:%' and (select public.portfolio_is_member()));
create policy "members speak in posts" on realtime.messages for insert to authenticated
  with check ((select realtime.topic()) like 'post:%' and (select public.portfolio_is_member()));

-- Who's online -------------------------------------------------------------------------------

-- Everyone in the panel is on "posts", and shows up there as online. What's said on it still
-- comes from the database alone. portfolio_presence says when someone who isn't there last was.
create policy "members show they are online" on realtime.messages for insert to authenticated
  with check ((select realtime.topic()) = 'posts' and extension = 'presence' and (select public.portfolio_is_member()));

-- The rest of what the panel shows -----------------------------------------------------------

-- Says on "posts" that something changed, by the name the trigger gives it. Everyone in the
-- panel hears it, so it says no more than that. Whoever may see it reads it again.
create function public.portfolio_announce()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform realtime.send('{}', tg_argv[0], 'posts', true);
  return null;
end;
$$;

-- Not seen_at, which changes every minute for everyone.
create trigger portfolio_members_announce
  after insert or delete or update of role, email, display_name, color, icon on public.portfolio_members
  for each statement execute function public.portfolio_announce('people');
create trigger portfolio_requests_announce
  after insert or delete on public.portfolio_requests
  for each statement execute function public.portfolio_announce('people');
create trigger portfolio_companies_announce
  after insert or delete or update on public.portfolio_companies
  for each statement execute function public.portfolio_announce('words');
create trigger cv_rules_announce
  after insert or delete or update on public.cv_rules
  for each statement execute function public.portfolio_announce('words');
create trigger context_files_announce
  after insert or delete or update on public.context_files
  for each statement execute function public.portfolio_announce('context');
create trigger context_proposals_announce
  after insert or delete or update on public.context_proposals
  for each statement execute function public.portfolio_announce('context');

-- For the portfolio function, after a commit or a publish: what's on GitHub changed.
create function public.portfolio_announce_site()
returns void
language sql
security definer
set search_path = ''
as $$
  select realtime.send('{}', 'site', 'posts', true);
$$;
revoke execute on function public.portfolio_announce(), public.portfolio_announce_site() from public, anon, authenticated;
grant execute on function public.portfolio_announce_site() to service_role;
