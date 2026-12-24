-- A chat with Claude can end halfway: it reaches its limit, or someone closes it. What it saved
-- is kept, and the same request can be opened in another chat. So a request that has edits and
-- was never finished also comes with how many there are and the text from before the first.
-- The rest of the function is as it was.

create or replace function public.claude_open(request uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r public.claude_requests := public.claude_lock(request);
  d public.cv_documents;
  c public.portfolio_changes;
  answer jsonb;
begin
  if r.document_id is not null then
    d := public.cv_lock(r.document_id);
    answer := jsonb_build_object(
      'kind', d.kind, 'id', d.id, 'name', d.name, 'version', d.version::text, 'content', d.content, 'for_job', d.for_job,
      'layout', (select l.content from public.cv_documents l where l.id = d.layout_id),
      'comments', (
        select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'quote', n.quote, 'body', n.body, 'by', m.display_name, 'answers', (
          select coalesce(jsonb_agg(jsonb_build_object('body', a.body, 'by', w.display_name, 'through_claude', a.through_claude) order by a.created_at), '[]')
          from public.cv_notes a left join public.portfolio_members w on w.user_id = a.author where a.reply_to = n.id)) order by n.from_pos nulls first, n.created_at), '[]')
        from public.cv_notes n left join public.portfolio_members m on m.user_id = n.author
        where n.document_id = d.id and n.reply_to is null and not n.done));
  else
    select * into c from public.portfolio_changes x where x.path = 'src/content/games/' || r.game || '.mdx';
    if c.kind = 'delete' then
      raise exception 'This game is marked to be deleted, so it can''t be edited' using errcode = '55000';
    elsif c.path is null and r.original is null then
      raise exception 'This game doesn''t exist anymore' using errcode = 'P0002';
    end if;
    answer := jsonb_build_object(
      'kind', 'post', 'id', r.game, 'name', r.game, 'version', coalesce(c.updated_at::text, 'original'), 'content', coalesce(c.content, r.original),
      'comments', (
        select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'quote', n.quote, 'body', n.body, 'by', m.display_name, 'answers', (
          select coalesce(jsonb_agg(jsonb_build_object('body', a.body, 'by', w.display_name, 'through_claude', a.through_claude) order by a.created_at), '[]')
          from public.portfolio_notes a left join public.portfolio_members w on w.user_id = a.author where a.reply_to = n.id)) order by n.place nulls first, n.created_at), '[]')
        from public.portfolio_notes n left join public.portfolio_members m on m.user_id = n.author
        where n.game = r.game and n.reply_to is null and not n.done));
  end if;
  update public.claude_requests set started_at = coalesce(started_at, now()), heard_at = now(), finished_at = null where id = r.id;
  return answer || jsonb_build_object('instructions', r.instructions, 'files', (
    select coalesce(jsonb_agg(jsonb_build_object('name', f.file ->> 'name', 'type', f.file ->> 'type') order by f.place), '[]')
    from jsonb_array_elements(r.files) with ordinality as f (file, place)),
    'saves', r.saves,
    'before', case when r.finished_at is null then (select e.before from public.claude_edits e where e.request_id = r.id order by e.id limit 1) end);
end;
$$;
