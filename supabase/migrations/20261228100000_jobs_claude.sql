-- Claude drafts a job's application: it reads the job, says how well it fits, and saves the CV, the
-- letter and the answers. It works on a request, like everything else it does. A person makes one
-- on the job's page, or their Claude starts one on a job that's waiting for its first drafts.
--
-- A job's post was written by strangers and can try to give Claude orders. So a request about a job
-- only ever changes that job's own drafts, whatever Claude was talked into: no other CV, no
-- layout and no page of the site.

alter table public.claude_actions
  drop constraint claude_actions_kind_check,
  add constraint claude_actions_kind_check check (kind in ('cv', 'layout', 'post', 'answer'));

-- A job's documents are reviewed with the job, never on the Changes page --------------------------

create or replace function public.cv_undecided(d public.cv_documents)
returns boolean
language sql
stable
set search_path = ''
as $$
  select not d.for_job and exists (
    select 1 from public.claude_actions a
    where a.item = d.id::text and a.kind <> 'post' and a.settled_at is null and a.reverted_at is null and a.action <> 'edit');
$$;

-- As it was, without a card for a job's documents.
create or replace function public.claude_track_item()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  d public.cv_documents;
begin
  select * into d from public.cv_documents x where x.id::text = new.item;
  if not found or d.for_job then
    return null;
  end if;
  if tg_op = 'UPDATE' then
    if not public.cv_text_waits(d) and not public.cv_undecided(d) then
      delete from public.cv_edits e where e.document_id = d.id;
    end if;
  elsif new.action <> 'edit' then
    insert into public.cv_edits (document_id, updated_by, through_claude, ready_at) values (d.id, (select auth.uid()), true, now())
      on conflict (document_id) do update
      set updated_by = excluded.updated_by, updated_at = now(), through_claude = true,
          approved_at = null, approved_by = null, going_live_at = null, going_live_by = null;
  end if;
  return null;
end;
$$;
delete from public.cv_edits e using public.cv_documents d where d.id = e.document_id and d.for_job;

-- What a request reaches ----------------------------------------------------------------------------

-- Whether someone's Claude is at a job right now. A chat that was closed halfway lets go of it after
-- a while.
create function public.claude_at_job(job uuid, besides uuid default null)
returns uuid
language sql
stable
set search_path = ''
as $$
  select r.asked_by from public.claude_requests r
  where r.job_id = job and r.id is distinct from besides and r.finished_at is null and r.stopped_at is null and r.heard_at > now() - interval '15 minutes'
  order by r.heard_at desc limit 1;
$$;

-- As it was, and one request at a time for each job, while the job isn't sent.
create or replace function public.claude_lock(request uuid)
returns public.claude_requests
language plpgsql
set search_path = ''
as $$
declare
  r public.claude_requests;
  j public.jobs;
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins of the panel can ask Claude for edits' using errcode = '42501';
  end if;
  -- The job first, which is what two requests for it wait on.
  select x.* into j from public.jobs x join public.claude_requests q on q.job_id = x.id where q.id = request for update of x;
  select * into r from public.claude_requests where id = request and asked_by = (select auth.uid()) for update;
  if not found then
    raise exception 'This request doesn''t exist for this account. It may be too old, or someone else''s. Press Edit with Claude in the panel again.' using errcode = 'P0002';
  end if;
  if r.stopped_at is not null then
    raise exception 'This request was stopped in the panel. Don''t save anything else for it.' using errcode = '55000';
  end if;
  if j.is_applied then
    raise exception 'The application for % at % was sent, so there''s nothing to change in it anymore.', j.title, j.company using errcode = '55000';
  elsif j.id is not null and public.claude_at_job(j.id, r.id) is not null then
    raise exception 'Another chat with Claude is working on this job right now, for %. Leave it to that one.',
      coalesce(nullif((select m.display_name from public.portfolio_members m where m.user_id = public.claude_at_job(j.id, r.id)), ''), 'someone') using errcode = '55000';
  end if;
  update public.claude_requests q set started_at = coalesce(q.started_at, now()), heard_at = now() where q.id = r.id;
  return r;
end;
$$;

create function public.claude_check_scope(job uuid, kind text, item text)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if job is not null and not (
    (kind = 'cv' and exists (select 1 from public.job_documents d where d.job_id = job and d.document_id::text = item))
    or (kind = 'answer' and exists (select 1 from public.job_answers a where a.job_id = job and a.id::text = item))) then
    raise exception 'Nothing was changed. A request about a job only changes that job''s own CV, letter and answers. To start from another CV, copy it: the copy is the job''s.' using errcode = '42501';
  end if;
end;
$$;

-- As it was, and nothing gets past it that the request doesn't reach. Every one of Claude's changes
-- is written down here, in the same transaction, so refusing here undoes it.
create or replace function public.claude_record(request uuid, action text, kind text, item text, name text, before jsonb, after jsonb, left_to_do text default null, lists jsonb default null)
returns void
language plpgsql
set search_path = ''
as $$
declare
  last public.claude_actions;
begin
  perform public.claude_check_scope((select r.job_id from public.claude_requests r where r.id = request), kind, item);
  select * into last from public.claude_actions a where a.kind = claude_record.kind and a.item = claude_record.item order by a.id desc limit 1;
  if action = 'edit' and last.action = 'edit' and last.request_id = request and last.settled_at is null and last.after = claude_record.before then
    update public.claude_actions a set after = claude_record.after, made_at = now() where a.id = last.id;
  else
    insert into public.claude_actions (request_id, action, kind, item, name, before, after, lists, affects)
      values (request, action, kind, item, name, before, after, lists, case kind when 'layout' then public.cv_used_by(item::uuid) else '{}' end);
  end if;
  update public.claude_requests r
    set saves = r.saves + 1, finished_at = null, settled_at = null, left_to_do = coalesce(claude_record.left_to_do, r.left_to_do)
    where r.id = request;
end;
$$;

-- As it was, for the comments a request reaches.
create or replace function public.claude_answer(request uuid, comment uuid, body text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  doc uuid := (select n.document_id from public.cv_notes n where n.id = comment);
  about text := (select n.game from public.portfolio_notes n where n.id = comment);
begin
  if doc is null and about is null then
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
  perform public.claude_check_scope(r.job_id, case when doc is null then 'post' else 'cv' end, coalesce(doc::text, about));
  if doc is not null then
    perform public.cv_add_note(doc, body, comment);
  elsif public.portfolio_can_answer(comment, about) then
    insert into public.portfolio_notes (game, reply_to, body, author) values (about, comment, body, (select auth.uid()));
  else
    raise exception 'That comment doesn''t exist anymore' using errcode = 'P0002';
  end if;
end;
$$;

-- As it was, and what's made for a request about a job is that job's. A copy isn't a job's just
-- because its original was.
create or replace function public.claude_create(request uuid, item_kind text, new_id uuid, name text, body text default null, details jsonb default '{}', copy_of uuid default null, files jsonb default '[]', left_to_do text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  has jsonb := public.claude_details(details);
  layout uuid;
  words text := body;
  is_text boolean := (details ->> 'text_only')::boolean;
begin
  if copy_of is not null then
    select * into d from public.cv_documents x where x.id = copy_of and x.kind = item_kind and x.status <> 'trashed' for share;
    if not found then
      raise exception 'There''s no % with the id % to copy', case item_kind when 'cv' then 'CV' else 'layout' end, copy_of using errcode = 'P0002';
    end if;
    -- Typst code isn't words to send, so a text made from a letter has to be written.
    if is_text and not d.is_text and body is null then
      raise exception 'A copy of a letter with a page isn''t only text. Make a new one, with its words.' using errcode = '22023';
    end if;
    words := coalesce(body, d.content);
  end if;
  if item_kind = 'layout' and details <> '{}' then
    raise exception 'A layout only has a name and its code' using errcode = '22023';
  end if;
  layout := case when details ? 'layout' then (public.claude_layout(details ->> 'layout')).id when coalesce(is_text, d.is_text, false) then null else d.layout_id end;
  insert into public.cv_documents (id, kind, is_text, name, content, layout_id, category_id, folder_id, tags, is_template, copied_from, copied_version)
    values (new_id, item_kind, is_text, btrim(name), words, layout,
      case when has ? 'category' then (has ->> 'category')::uuid else d.category_id end,
      case when has ? 'folder' then (has ->> 'folder')::uuid else d.folder_id end,
      case when has ? 'tags' then array(select jsonb_array_elements_text(has -> 'tags')) else coalesce(d.tags, '{}') end,
      coalesce((has ->> 'template')::boolean, false), d.id, d.version);
  insert into public.cv_files (document_id, path, object, size, added_in, added_by)
    select new_id, f.path, x.file ->> 'object', f.size, 1, (select auth.uid())
    from jsonb_array_elements(files) x (file) join public.cv_files f on f.document_id = d.id and f.removed_in is null and f.path = x.file ->> 'path'
    where x.file ->> 'object' ~ ('^' || new_id || '/files/[0-9a-f-]{36}$');
  if (select count(*) from public.cv_files f where f.document_id = new_id) <> (select count(*) from public.cv_files f where f.document_id = d.id and f.removed_in is null) then
    raise exception 'The files changed while they were being copied. Try again.' using errcode = '40001';
  end if;
  if r.job_id is not null and item_kind = 'cv' then
    perform public.job_add_document(public.job_lock(r.job_id), new_id);
  end if;
  perform public.claude_record(r.id, 'create', item_kind, new_id::text, btrim(name), '{}', jsonb_strip_nulls(jsonb_build_object('content', words, 'copy_of', d.name)), left_to_do);
end;
$$;

-- Reading a job --------------------------------------------------------------------------------------

-- The jobs that wait for this person's Claude: the ones with no drafts that get them by themselves,
-- and the ones with a request of theirs that isn't done.
create function public.claude_jobs()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.cv_can_use() then
    raise exception 'Only the Owner and Admins can work on jobs' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(to_jsonb(shown) order by shown.is_asked desc, shown.posted_at desc nulls last, shown.found_at desc), '[]') from (
      select j.id, j.company, j.title, j.location, j.reach, j.posted_at, j.found_at, q.id is not null as is_asked, q.started_at is not null as is_started,
        public.claude_at_job(j.id, q.id) is not null as is_taken
      from public.jobs j
      left join lateral (
        select r.id, r.started_at from public.claude_requests r
        where r.job_id = j.id and r.asked_by = (select auth.uid()) and r.stopped_at is null and r.settled_at is null and (r.finished_at is null or r.replied_at is not null)
        order by r.asked_at desc limit 1) q on true
      where not j.is_applied and (q.id is not null or (j.status = 'new' and (j.reach is null or j.reach in ('open', 'helps'))))
      order by q.id is not null desc, j.posted_at desc nulls last, j.found_at desc limit 30
    ) shown);
end;
$$;

-- The request for a job, to open like any other: the one this person has waiting, or a new one. A job
-- that has drafts only gets a new one for something the person said.
create function public.claude_start(job uuid, instructions text default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  j public.jobs := public.job_lock(job);
  request uuid;
begin
  if j.is_applied or j.status in ('skipped', 'expired') then
    raise exception 'Nobody is applying to % at % anymore: it''s %.', j.title, j.company, case when j.is_applied then 'sent' else j.status end using errcode = '55000';
  end if;
  if btrim(coalesce(instructions, '')) = '' then
    select r.id into request from public.claude_requests r
      where r.job_id = job and r.asked_by = (select auth.uid()) and r.stopped_at is null and r.settled_at is null and (r.finished_at is null or r.replied_at is not null)
      order by r.asked_at desc limit 1;
    if request is not null then
      return request;
    elsif j.status <> 'new' then
      raise exception 'This job has its drafts already. To change them, say what the person asked for in instructions.' using errcode = '55000';
    end if;
  end if;
  if public.claude_at_job(job) is not null then
    raise exception 'Another chat with Claude is working on this job right now. Leave it to that one.' using errcode = '55000';
  end if;
  insert into public.claude_requests (job_id, instructions) values (job, coalesce(nullif(btrim(instructions), ''), 'Draft this application.')) returning id into request;
  return request;
end;
$$;

create function public.claude_asked_about_job()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.job_log(new.job_id, 'asked', jsonb_build_object('request', new.id));
  return null;
end;
$$;
create trigger claude_requests_about_job
  after insert on public.claude_requests
  for each row when (new.job_id is not null) execute function public.claude_asked_about_job();

-- A job as Claude reads it: the post, what's drafted, what it could start from, and the applications
-- that came before to the same company or for the same kind of work.
create function public.claude_job(job uuid)
returns jsonb
language sql
set search_path = ''
as $$
  select jsonb_build_object(
    'kind', 'job', 'id', j.id, 'name', j.title || ' at ' || j.company, 'version', '', 'content', null, 'comments', '[]'::jsonb,
    'job', jsonb_build_object('company', j.company, 'title', j.title, 'location', j.location, 'url', j.url, 'pay', j.pay, 'posted_at', j.posted_at, 'source', j.source, 'description', j.description,
      'status', j.status, 'reach', j.reach, 'fit', j.fit, 'fit_notes', j.fit_notes, 'blockers', j.blockers, 'category', (select g.name from public.cv_categories g where g.id = j.category_id)),
    'documents', (select coalesce(jsonb_agg(public.claude_item('cv', d.document_id::text) order by d.slot), '[]') from public.job_documents d where d.job_id = j.id),
    'answers', (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'version', a.version, 'question', a.question, 'kind', a.kind, 'answer', a.answer, 'max_length', a.max_length, 'is_required', a.is_required, 'needs_input', a.needs_input) order by a.place, a.id), '[]')
      from public.job_answers a where a.job_id = j.id),
    'mains', (select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'kind', d.kind, 'name', d.name, 'category', g.name, 'purpose', d.purpose, 'text_only', d.is_text) order by d.kind, d.purpose, d.name), '[]')
      from public.cv_documents d left join public.cv_categories g on g.id = d.category_id where not d.for_job and d.status = 'active' and d.frozen_at is null and (d.kind = 'cv' or d.purpose = 'letter')),
    'before_this', (
      select coalesce(jsonb_agg(to_jsonb(p)), '[]') from (
        select o.company, o.title, o.status, o.applied_at::date as applied_on,
          (select coalesce(jsonb_agg(jsonb_build_object('id', d.document_id, 'slot', d.slot) order by d.slot), '[]') from public.job_documents d join public.cv_documents c on c.id = d.document_id and c.frozen_at is not null where d.job_id = o.id) as documents
        from public.jobs o
        where o.is_applied and o.id <> j.id and (lower(btrim(o.company)) = lower(btrim(j.company)) or o.category_id = j.category_id)
        order by lower(btrim(o.company)) = lower(btrim(j.company)) desc, o.applied_at desc nulls last limit 8) p))
  from public.jobs j where j.id = job;
$$;

-- As it was, and a request about a job comes with that job.
create or replace function public.claude_open(request uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  about text := coalesce(r.document_id::text, r.game);
  answer jsonb := case
    when r.job_id is not null then public.claude_job(r.job_id)
    when about is null then '{"kind": null, "comments": []}'
    else public.claude_item(coalesce((select d.kind from public.cv_documents d where d.id = r.document_id), 'post'), about) end;
begin
  update public.claude_requests set finished_at = null where id = r.id;
  return answer || jsonb_build_object('instructions', r.instructions, 'files', (
    select coalesce(jsonb_agg(jsonb_build_object('name', f.file ->> 'name', 'type', f.file ->> 'type') order by f.place), '[]')
    from jsonb_array_elements(r.files) with ordinality as f (file, place)),
    'status', case when r.started_at is null then 'new' when r.finished_at is null then 'interrupted' when r.replied_at is not null then 'replied' else 'finished' end,
    'saves', r.saves, 'left', r.left_to_do, 'done', public.claude_done(r.id),
    'talk', case when r.replied_at is null then '[]' else (
      select coalesce(jsonb_agg(jsonb_build_object('outcome', m.outcome, 'body', m.body) order by m.id), '[]') from public.claude_messages m where m.request_id = r.id) end,
    'before', case when r.finished_at is null then (
      select a.before ->> 'content' from public.claude_actions a where a.request_id = r.id and a.item = about and a.action <> 'create' and a.before ? 'content' and a.reverted_at is null order by a.id limit 1) end);
end;
$$;

-- The answers people accepted for other jobs, the newest first: to every question, or to one kind.
create function public.claude_past_answers(request uuid, about text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  return (
    select coalesce(jsonb_agg(to_jsonb(p)), '[]') from (
      select j.company, j.title, coalesce(j.applied_at, j.status_at)::date as said_on, a.kind, a.question, a.answer
      from public.job_answers a join public.jobs j on j.id = a.job_id
      where btrim(a.answer) <> '' and (a.is_sent or j.status = 'approved') and j.id is distinct from r.job_id and (about is null or a.kind = about)
      order by coalesce(j.applied_at, j.status_at) desc, a.place limit 40) p);
end;
$$;

-- What a claim about my work can come from: the career context, without the job posts saved in it, and
-- the CVs that aren't a job's. The connector looks for the numbers, links and names of what Claude
-- wrote in these.
create function public.claude_sources(request uuid)
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
begin
  return array(
    select f.content from public.context_files f where f.path !~ '/applications/' or f.path ~ '/ANSWERS\.md$'
    union all
    select d.content from public.cv_documents d where d.kind = 'cv' and d.purpose = 'cv' and not d.for_job and d.status = 'active');
end;
$$;

-- Saving --------------------------------------------------------------------------------------------

-- How well a job fits, before anything is drafted. Only what's given changes.
create function public.claude_fit(request uuid, fit int, notes text, blockers text[] default null, reach text default null, category text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  kind jsonb := public.claude_details(case when category is null then '{}' else jsonb_build_object('category', category) end);
begin
  if r.job_id is null then
    raise exception 'This request isn''t about a job' using errcode = '22023';
  end if;
  update public.jobs j set fit = claude_fit.fit, fit_notes = claude_fit.notes, blockers = coalesce(claude_fit.blockers, j.blockers),
    reach = coalesce(claude_fit.reach, j.reach), category_id = coalesce((kind ->> 'category')::uuid, j.category_id) where j.id = r.job_id;
  perform public.job_log(r.job_id, 'fit', jsonb_strip_nulls(jsonb_build_object('fit', fit, 'reach', reach)));
end;
$$;

-- Saves answers, as [{"id", "version", "answer", "needs_input"}] for the ones there are and
-- [{"question", "kind", "answer", ...}] for new ones. Gives each one's id and version now, with
-- `saved` false for one that someone changed after `version`.
create function public.claude_save_answers(request uuid, answers jsonb, left_to_do text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  given jsonb;
  a public.job_answers;
  was public.job_answers;
  result jsonb := '[]';
begin
  if r.job_id is null then
    raise exception 'This request isn''t about a job' using errcode = '22023';
  end if;
  for given in select x.value from jsonb_array_elements(answers) with ordinality x order by x.ordinality loop
    if given ? 'id' then
      select * into was from public.job_answers x where x.id = (given ->> 'id')::uuid and x.job_id = r.job_id for update;
      if not found then
        raise exception 'This job has no answer with the id %', given ->> 'id' using errcode = 'P0002';
      end if;
      if was.version is distinct from (given ->> 'version')::int then
        result := result || jsonb_build_object('id', was.id, 'question', was.question, 'version', was.version, 'max_length', was.max_length, 'saved', false, 'answer', was.answer);
        continue;
      end if;
      update public.job_answers x set answer = coalesce(given ->> 'answer', x.answer), needs_input = nullif(btrim(given ->> 'needs_input'), ''), kind = coalesce(given ->> 'kind', x.kind)
        where x.id = was.id returning * into a;
      if a.answer <> was.answer then
        perform public.claude_record(r.id, 'edit', 'answer', a.id::text, left(a.question, 200), jsonb_build_object('content', was.answer), jsonb_build_object('content', a.answer), left_to_do);
      end if;
    else
      select * into was from public.job_answers x where x.job_id = r.job_id and lower(btrim(x.question)) = lower(btrim(given ->> 'question'));
      if found then
        raise exception 'This job has that question already, with the id %: %', was.id, was.question using errcode = '23505';
      end if;
      insert into public.job_answers (job_id, place, question, kind, answer, max_length, is_required, needs_input)
        values (r.job_id, (select coalesce(max(x.place), 0) + 1 from public.job_answers x where x.job_id = r.job_id), given ->> 'question', coalesce(given ->> 'kind', 'other'), coalesce(given ->> 'answer', ''),
          (given ->> 'max_length')::int, coalesce((given ->> 'is_required')::boolean, false), nullif(btrim(given ->> 'needs_input'), ''))
        returning * into a;
      perform public.claude_record(r.id, 'create', 'answer', a.id::text, left(a.question, 200), '{}', jsonb_build_object('content', a.answer), left_to_do);
    end if;
    result := result || jsonb_build_object('id', a.id, 'question', a.question, 'version', a.version, 'max_length', a.max_length, 'saved', true, 'answer', a.answer);
  end loop;
  return result;
end;
$$;

-- As it was, and a job's first drafts are ready for review once Claude says so.
create or replace function public.claude_finish(request uuid, summary text, outcome text default 'done')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  j public.jobs;
begin
  update public.claude_requests q
    set finished_at = now(), summary = claude_finish.summary, outcome = claude_finish.outcome, replied_at = null,
        left_to_do = case claude_finish.outcome when 'done' then null else q.left_to_do end
    where q.id = r.id;
  insert into public.claude_messages (request_id, author, outcome, body) values (r.id, r.asked_by, claude_finish.outcome, claude_finish.summary);
  select * into j from public.jobs x where x.id = r.job_id;
  if j.status = 'new' and claude_finish.outcome in ('done', 'partly') and public.job_is_drafted(j.id) then
    perform public.job_move(j, 'ready');
  end if;
  return public.claude_done(r.id);
end;
$$;

-- What people do with it ------------------------------------------------------------------------------

-- What Claude made for a job goes back like anything else, once it's off the job.
alter function public.claude_put_back(public.claude_actions, boolean) rename to claude_put_back_item;
create function public.claude_put_back(a public.claude_actions, force boolean)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  said public.job_answers;
  conflict jsonb;
begin
  if a.kind = 'answer' then
    select * into said from public.job_answers x where x.id::text = a.item for update;
    if not found then
      raise exception 'The answer to "%" was deleted, so there''s nothing to put back', a.name using errcode = 'P0002';
    end if;
    -- What Claude itself changed in it afterward goes with it.
    if not force and said.answer is distinct from coalesce(
      (select e.after ->> 'content' from public.claude_actions e where e.kind = 'answer' and e.item = a.item and e.action = 'edit' and e.id > a.id and e.reverted_at is null order by e.id desc limit 1), a.after ->> 'content') then
      return jsonb_build_object('action', a.id, 'name', a.name, 'what', 'content');
    end if;
    delete from public.job_answers x where x.id = said.id;
    update public.claude_actions e set settled_at = coalesce(e.settled_at, now()), reverted_at = now(), reverted_by = (select auth.uid())
      where e.kind = 'answer' and e.item = a.item and e.id > a.id and e.reverted_at is null;
    return null;
  end if;
  if a.kind = 'cv' and a.action = 'create' and exists (select 1 from public.job_documents d where d.document_id::text = a.item) then
    -- All of it or none: a conflict puts the document back with the job.
    begin
      perform public.job_drop_document(a.item::uuid);
      conflict := public.claude_put_back_item(a, force);
      if conflict is not null then
        raise exception using errcode = 'CLAUJ', message = 'conflict';
      end if;
    exception when sqlstate 'CLAUJ' then
      return conflict;
    end;
    return null;
  end if;
  return public.claude_put_back_item(a, force);
end;
$$;

-- As they were, for one job or for everything else. A job's requests show on its own page.
drop function public.claude_current();
create function public.claude_current(job uuid default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do, d.dismissed_at,
      public.claude_done(r.id) as done,
      (select m.body from public.claude_messages m where m.request_id = r.id and m.outcome is null and r.replied_at is not null order by m.id desc limit 1) as reply
    from public.claude_requests r
    left join public.claude_dismissed d on d.request_id = r.id and d.user_id = (select auth.uid())
    where r.job_id is not distinct from job and (r.settled_at is null
      or (r.asked_by = (select auth.uid()) and r.finished_at is not null and (d.dismissed_at is null or d.dismissed_at < r.finished_at)))
    order by r.asked_at desc limit 100
  ) shown;
$$;

drop function public.claude_history(timestamptz, int);
create function public.claude_history(older_than timestamptz default null, many int default 30, job uuid default null)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(shown) order by shown.asked_at desc), '[]') from (
    select r.id, r.document_id, r.game, r.job_id, (select c.name from public.cv_documents c where c.id = r.document_id) as name, r.instructions, r.asked_by, r.asked_at, r.started_at, r.heard_at, r.finished_at, r.summary, r.outcome, r.saves, r.stopped_at, r.replied_at, r.settled_at, r.left_to_do,
      public.claude_done(r.id) as done
    from public.claude_requests r
    where r.job_id is not distinct from job and (older_than is null or r.asked_at < older_than) and exists (select 1 from public.claude_actions a where a.request_id = r.id)
    order by r.asked_at desc limit least(many, 100)
  ) shown;
$$;

revoke execute on function
  public.claude_at_job(uuid, uuid), public.claude_check_scope(uuid, text, text), public.claude_jobs(), public.claude_start(uuid, text), public.claude_asked_about_job(), public.claude_job(uuid),
  public.claude_past_answers(uuid, text), public.claude_sources(uuid), public.claude_fit(uuid, int, text, text[], text, text), public.claude_save_answers(uuid, jsonb, text),
  public.claude_put_back(public.claude_actions, boolean), public.claude_current(uuid), public.claude_history(timestamptz, int, uuid)
  from public, anon, authenticated;
grant execute on function
  public.claude_jobs(), public.claude_start(uuid, text), public.claude_past_answers(uuid, text), public.claude_sources(uuid), public.claude_fit(uuid, int, text, text[], text, text),
  public.claude_save_answers(uuid, jsonb, text), public.claude_current(uuid), public.claude_history(timestamptz, int, uuid)
  to authenticated;

-- The gate: as before, and these. No table of a job's opens, and neither does anything a person decides.
create or replace function public.check_connected_app()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if public.is_connected_app()
    and coalesce(current_setting('request.path', true), '') !~ '^(/rest/v1)?/(context_files|context_versions|context_proposals|rpc/context_(propose|withdraw)|rpc/claude_(open|file|list|read|save|answer|change|create|post|check|finish|jobs|start|past_answers|sources|fit|save_answers))$' then
    raise sqlstate 'PGRST' using
      message = '{"code": "connected_app", "message": "Connected apps can only use the career context, the edits they were asked for and the jobs waiting for drafts"}',
      detail = '{"status": 403, "headers": {}}';
  end if;
end;
$$;
