-- A picture for each member of the portfolio's admin panel, and what the stored files take up.

-- Icons ----------------------------------------------------------------------------------

-- The picture itself, a small square WebP, instead of a file in a bucket. It's a few
-- kilobytes, it's shown wherever the name is, and this way it comes with the name, is never
-- left behind, and needs no link that runs out. Null shows the name's first letter.
alter table public.portfolio_members
  add column icon text check (icon ~ '^data:image/webp;base64,[A-Za-z0-9+/]+={0,2}$' and char_length(icon) <= 60000);

-- Changes your own icon, or takes it off with null.
create function public.portfolio_set_icon(new_icon text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.portfolio_members set icon = new_icon where user_id = (select auth.uid());
  if not found then
    raise exception 'Only a member of the panel can have an icon' using errcode = '42501';
  end if;
  -- The open CVs show it right away.
  perform realtime.send('{}', 'changed', 'cvs', true);
end;
$$;

-- Storage --------------------------------------------------------------------------------

-- Every stored file with its size, and how much the text of each CV takes up in the
-- database: its history, edits and comments included. One JSON value, since the Data API
-- cuts a list off at 1000 rows. Wander's files are in it too, because they share the space.
create function public.portfolio_storage()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if public.portfolio_rank((select public.portfolio_my_role())) < public.portfolio_rank('admin') then
    raise exception 'Only the Owner and Admins can see what is stored' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'files', (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', o.bucket_id, 'name', o.name, 'size', coalesce((o.metadata ->> 'size')::bigint, 0))), '[]')
      from storage.objects o
    ),
    'cvs', (
      select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name, 'size', pg_column_size(d.*)
        + (select coalesce(sum(pg_column_size(v.*)), 0) from public.cv_versions v where v.document_id = d.id)
        + (select coalesce(sum(pg_column_size(c.*)), 0) from public.cv_changes c where c.document_id = d.id)
        + (select coalesce(sum(pg_column_size(n.*)), 0) from public.cv_notes n where n.document_id = d.id))), '[]')
      from public.cv_documents d
    ),
    'database', pg_database_size(current_database())
  );
end;
$$;

revoke execute on function public.portfolio_set_icon(text), public.portfolio_storage() from public, anon, authenticated;
grant execute on function public.portfolio_set_icon(text), public.portfolio_storage() to authenticated;
