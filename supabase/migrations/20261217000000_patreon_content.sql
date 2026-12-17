-- Patreon supporters: they see content with status patreon (what the Alpha group has
-- tried, before it goes public), plus everything public. Adapted content stays alpha, so
-- it never reaches paying supporters.
--
-- Membership is a flag on the profile, set by hand in the SQL editor like is_alpha (see
-- the README), until a Patreon login replaces it. Nobody can set it on themselves: the
-- profiles migration grants updates on display_name, language and theme only.
--
-- The patreon snapshot is a JSON file in the private bucket below, uploaded by the
-- snapshot workflow with the secret key, which bypasses Row Level Security, so there is
-- no write policy. The Alpha group doesn't need this bucket: its own snapshot already has
-- every patreon row.

alter table public.profiles add column is_patron boolean not null default false;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('patreon', 'patreon', false, 10485760, array['application/json']);

-- The subquery reads the person's own profile, which "read own profile" allows.
create policy "patrons read patreon content" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'patreon'
    and exists (
      select 1 from public.profiles
      where id = (select auth.uid()) and (is_patron or is_admin)
    )
  );
