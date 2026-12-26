-- Every card on the Changes page goes through the same steps, whatever it's about: Editing, In
-- review, Approved, Going live, and then it's published. The site's files already did. A CV's
-- code and the career context stopped at Approved, and what Claude created, renamed or deleted
-- had no steps, only Keep and Revert. An edit still takes a card back, from Going live too.

alter table public.cv_edits
  add column approved_at timestamptz,
  add column approved_by uuid references auth.users (id) on delete set null,
  add column going_live_at timestamptz,
  add column going_live_by uuid references auth.users (id) on delete set null;

alter table public.context_proposals
  add column approved_at timestamptz,
  add column approved_by uuid references auth.users (id) on delete set null,
  add column going_live_at timestamptz,
  add column going_live_by uuid references auth.users (id) on delete set null;

comment on column public.cv_documents.approved_version is 'The version that was published last, which edits are compared with';

-- CVs, letters and layouts -------------------------------------------------------------------

-- Whether Claude did something to it, besides edits to its text, that nobody published or
-- reverted. Edits have the text itself to go by, except a job's, which are reviewed with the job.
create function public.cv_undecided(d public.cv_documents)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.claude_actions a
    where a.item = d.id::text and a.kind <> 'post' and a.settled_at is null and a.reverted_at is null and (a.action <> 'edit' or d.for_job));
$$;

-- Whether its text or files are to be reviewed and aren't what was published last.
create function public.cv_text_waits(d public.cv_documents)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not (d.for_job or d.frozen_at is not null or d.status = 'trashed' or public.cv_same(d.id, d.approved_version));
$$;

-- As it was, except that a document also stays on the board for what Claude did to it.
create or replace function public.cv_track_edits()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.cv_text_waits(new) and not public.cv_undecided(new) then
    delete from public.cv_edits e where e.document_id = new.id;
  elsif new.version <> old.version then
    insert into public.cv_edits as e (document_id, updated_by, through_claude) values (new.id, new.updated_by, public.is_connected_app())
      on conflict (document_id) do update
      set updated_by = excluded.updated_by, updated_at = now(), through_claude = excluded.through_claude,
          ready_at = null, ready_by = null, approved_at = null, approved_by = null, going_live_at = null, going_live_by = null
      where coalesce(e.ready_at, e.approved_at, e.going_live_at) is not null or e.updated_at < now() - interval '1 minute' or e.through_claude <> excluded.through_claude;
  else
    -- Back from the trash with its edits, or no longer a job's.
    insert into public.cv_edits (document_id, updated_by, updated_at) values (new.id, new.updated_by, new.updated_at)
      on conflict (document_id) do nothing;
  end if;
  return null;
end;
$$;

-- What Claude created, renamed or deleted puts the document's card in review, or takes an
-- approval off the one it has. Once that's reverted, the card goes unless its text waits too.
create function public.claude_track_item()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents;
begin
  select * into d from public.cv_documents x where x.id::text = new.item;
  if not found then
    return null;
  end if;
  if tg_op = 'UPDATE' then
    if not public.cv_text_waits(d) and not public.cv_undecided(d) then
      delete from public.cv_edits e where e.document_id = d.id;
    end if;
  elsif new.action <> 'edit' or d.for_job then
    insert into public.cv_edits (document_id, updated_by, through_claude, ready_at) values (d.id, (select auth.uid()), true, now())
      on conflict (document_id) do update
      set updated_by = excluded.updated_by, updated_at = now(), through_claude = true,
          approved_at = null, approved_by = null, going_live_at = null, going_live_by = null;
  end if;
  return null;
end;
$$;
create trigger claude_actions_track_new
  after insert on public.claude_actions
  for each row when (new.kind <> 'post') execute function public.claude_track_item();
create trigger claude_actions_track_over
  after update of settled_at, reverted_at on public.claude_actions
  for each row when (new.kind <> 'post' and (new.settled_at, new.reverted_at) is distinct from (old.settled_at, old.reverted_at))
  execute function public.claude_track_item();

-- What waited for Keep or Revert until now.
insert into public.cv_edits (document_id, updated_by, updated_at, through_claude, ready_at)
  select distinct on (d.id) d.id, r.asked_by, a.made_at, true, a.made_at
  from public.claude_actions a
  join public.claude_requests r on r.id = a.request_id
  join public.cv_documents d on d.id::text = a.item
  where a.kind <> 'post' and public.cv_undecided(d)
  order by d.id, a.id desc
  on conflict (document_id) do nothing;

-- The files that aren't what was published last, for the card's list.
create function public.cv_changed_files(d public.cv_documents)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('path', f.path, 'what', case when f.was is null then 'Added' when f.is_now is null then 'Removed' else 'Replaced' end) order by f.path), '[]')
  from (
    select x.path,
      max(x.object) filter (where x.added_in <= d.approved_version and (x.removed_in is null or x.removed_in > d.approved_version)) as was,
      max(x.object) filter (where x.removed_in is null) as is_now
    from public.cv_files x where x.document_id = d.id group by x.path
  ) f
  where f.was is distinct from f.is_now;
$$;

-- What each card is about. It reads what only the steps may, so it asks who's asking by itself.
create or replace function public.cv_waiting()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(e) || jsonb_build_object(
      'name', d.name, 'kind', d.kind, 'purpose', d.purpose, 'is_text', d.is_text, 'version', d.version,
      'is_code_changed', w.waits and not exists (select 1 from public.cv_versions v where v.document_id = d.id and v.number = d.approved_version and v.content = d.content),
      'files', case when w.waits then public.cv_changed_files(d) else '[]' end) order by d.name), '[]')
  from public.cv_edits e join public.cv_documents d on d.id = e.document_id
  cross join lateral (select public.cv_text_waits(d) as waits) w
  where (select public.cv_can_use());
$$;

create or replace function public.cv_lock_edits(doc uuid)
returns public.cv_documents
language plpgsql
set search_path = ''
as $$
declare
  d public.cv_documents;
begin
  if not public.cv_can_use() then
    raise exception 'Only an Admin can review CVs' using errcode = '42501';
  end if;
  select * into d from public.cv_documents where id = doc for no key update;
  if not exists (select 1 from public.cv_edits e where e.document_id = doc) then
    raise exception 'This card isn''t on the board anymore' using errcode = 'P0002';
  end if;
  return d;
end;
$$;

create or replace function public.cv_set_ready(doc uuid, ready boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.cv_lock_edits(doc);
  update public.cv_edits e
    set ready_at = case when ready then now() end, ready_by = case when ready then (select auth.uid()) end,
        approved_at = null, approved_by = null, going_live_at = null, going_live_by = null,
        review_note = case when not ready then e.review_note end,
        noted_by = case when not ready then e.noted_by end,
        noted_at = case when not ready then e.noted_at end
    where e.document_id = doc;
end;
$$;

-- `seen` is the version that was on the screen, and `claude` what Claude did that was, so nobody
-- approves something they never saw.
drop function public.cv_approve(uuid, int);
create function public.cv_approve(doc uuid, seen int, claude bigint[] default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents := public.cv_lock_edits(doc);
begin
  if d.version is distinct from seen or exists (
    select 1 from public.claude_actions a
    where a.item = doc::text and a.kind <> 'post' and a.action <> 'edit' and a.settled_at is null and a.reverted_at is null and a.id <> all (claude)) then
    raise exception 'Someone changed % while you were reading it. Look at the new version first.', d.name using errcode = '55000';
  end if;
  update public.cv_edits e
    set approved_at = now(), approved_by = (select auth.uid()), going_live_at = null, going_live_by = null, review_note = null, noted_by = null, noted_at = null
    where e.document_id = doc;
end;
$$;

create function public.cv_unapprove(doc uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.cv_lock_edits(doc);
  update public.cv_edits e set approved_at = null, approved_by = null, going_live_at = null, going_live_by = null where e.document_id = doc;
end;
$$;

create or replace function public.cv_send_back(doc uuid, note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.cv_lock_edits(doc);
  update public.cv_edits e
    set ready_at = null, ready_by = null, approved_at = null, approved_by = null, going_live_at = null, going_live_by = null,
        review_note = nullif(btrim(note), ''), noted_by = (select auth.uid()), noted_at = now()
    where e.document_id = doc;
end;
$$;

create function public.cv_go_live(doc uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents := public.cv_lock_edits(doc);
begin
  update public.cv_edits e set going_live_at = now(), going_live_by = (select auth.uid()) where e.document_id = doc and e.approved_at is not null;
  if not found then
    raise exception '% isn''t approved anymore. Someone changed it since.', d.name using errcode = '55000';
  end if;
end;
$$;

create function public.cv_publish(doc uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents := public.cv_lock_edits(doc);
  requests uuid[];
begin
  if not exists (select 1 from public.cv_edits e where e.document_id = doc and e.approved_at is not null and e.going_live_at is not null) then
    raise exception '% isn''t in Going live anymore. Someone changed it since.', d.name using errcode = '55000';
  end if;
  if public.cv_text_waits(d) then
    update public.cv_documents set approved_version = d.version where id = doc;
  end if;
  with done as (
    update public.claude_actions a set settled_at = now() where a.item = doc::text and a.kind <> 'post' and a.settled_at is null returning a.request_id)
  select array_agg(distinct done.request_id) into requests from done;
  perform public.claude_settle_requests(requests);
  delete from public.cv_edits e where e.document_id = doc;
end;
$$;

-- The career context --------------------------------------------------------------------------

create or replace function public.context_edited()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.returned_at := null;
  new.returned_by := null;
  new.return_note := null;
  new.approved_at := null;
  new.approved_by := null;
  new.going_live_at := null;
  new.going_live_by := null;
  return new;
end;
$$;

create or replace function public.context_send_back(proposal uuid, expected int, note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.context_proposals := public.context_deciding(proposal, expected);
begin
  update public.context_proposals
    set returned_at = now(), returned_by = (select auth.uid()), return_note = nullif(btrim(context_send_back.note), ''),
        approved_at = null, approved_by = null, going_live_at = null, going_live_by = null
    where id = p.id;
end;
$$;

-- The file only changes once it's published.
create or replace function public.context_approve(proposal uuid, expected int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.context_proposals := public.context_deciding(proposal, expected);
begin
  update public.context_proposals
    set approved_at = now(), approved_by = (select auth.uid()), going_live_at = null, going_live_by = null, returned_at = null, returned_by = null, return_note = null
    where id = p.id;
end;
$$;

create function public.context_unapprove(proposal uuid, expected int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.context_proposals := public.context_deciding(proposal, expected);
begin
  update public.context_proposals set approved_at = null, approved_by = null, going_live_at = null, going_live_by = null where id = p.id;
end;
$$;

create function public.context_go_live(proposal uuid, expected int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.context_proposals := public.context_deciding(proposal, expected);
begin
  if p.approved_at is null then
    raise exception '% isn''t approved anymore', p.path using errcode = '55000';
  end if;
  update public.context_proposals set going_live_at = now(), going_live_by = (select auth.uid()) where id = p.id;
end;
$$;

create function public.context_publish(proposal uuid, expected int)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  p public.context_proposals := public.context_deciding(proposal, expected);
  next_version int;
begin
  if p.approved_at is null or p.going_live_at is null then
    raise exception '% isn''t in Going live anymore', p.path using errcode = '55000';
  end if;
  select coalesce(max(version), 0) + 1 into next_version from public.context_versions where path = p.path;
  if p.content is null then
    delete from public.context_files where path = p.path;
  else
    insert into public.context_files (path, content, version, updated_by)
      values (p.path, p.content, next_version, p.author)
      on conflict (path) do update set content = excluded.content, version = excluded.version, updated_by = excluded.updated_by, updated_at = now();
  end if;
  insert into public.context_versions (path, version, content, note, author, approved_by)
    values (p.path, next_version, p.content, p.note, p.author, p.approved_by);
  update public.context_proposals set status = 'approved', decided_by = (select auth.uid()), decided_at = now() where id = p.id;
end;
$$;

revoke execute on function
  public.cv_undecided(public.cv_documents), public.cv_text_waits(public.cv_documents), public.cv_changed_files(public.cv_documents), public.claude_track_item(),
  public.cv_approve(uuid, int, bigint[]), public.cv_unapprove(uuid), public.cv_go_live(uuid), public.cv_publish(uuid),
  public.context_unapprove(uuid, int), public.context_go_live(uuid, int), public.context_publish(uuid, int)
  from public, anon, authenticated;
grant execute on function
  public.cv_approve(uuid, int, bigint[]), public.cv_unapprove(uuid), public.cv_go_live(uuid), public.cv_publish(uuid),
  public.context_unapprove(uuid, int), public.context_go_live(uuid, int), public.context_publish(uuid, int)
  to authenticated;
