-- Wander's characters: one row per character, with the whole sheet as the JSON the site
-- saves, and each one's image in a private bucket. A person reads and changes only their own.
--
-- While Wander isn't public, only admins and the Alpha group have characters. Opening it to
-- everyone is a new version of characters_can_use().

create function public.characters_can_use()
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.profiles where id = (select auth.uid()) and (is_admin or is_alpha));
$$;

revoke execute on function public.characters_can_use() from public, anon;
grant execute on function public.characters_can_use() to authenticated;

create table public.characters (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null default auth.uid() references auth.users (id) on delete cascade,
  -- json and not jsonb: it's only ever read whole, and comes back exactly as it was sent.
  sheet json not null check (json_typeof(sheet) = 'object' and octet_length(sheet::text) <= 100000),
  -- Goes up with every save. The site only saves over the version it has, so a sheet open in
  -- two places never overwrites what the other one did.
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index characters_owner on public.characters (owner, updated_at desc);

alter table public.characters enable row level security;
revoke all on public.characters from anon, authenticated;
grant select, delete, insert (id, sheet), update (sheet) on public.characters to authenticated;

create policy "read own characters" on public.characters for select to authenticated
  using (owner = (select auth.uid()) and (select public.characters_can_use()));
create policy "create own characters" on public.characters for insert to authenticated
  with check (owner = (select auth.uid()) and (select public.characters_can_use()));
create policy "save own characters" on public.characters for update to authenticated
  using (owner = (select auth.uid()) and (select public.characters_can_use()))
  with check (owner = (select auth.uid()));
create policy "delete own characters" on public.characters for delete to authenticated
  using (owner = (select auth.uid()) and (select public.characters_can_use()));

create function public.characters_saved()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.version := old.version + 1;
  new.updated_at := now();
  return new;
end;
$$;

revoke execute on function public.characters_saved() from public, anon, authenticated;

create trigger characters_saved
  before update on public.characters
  for each row execute function public.characters_saved();

-- Images: <owner>/<character>/<image>. The site shrinks each one before sending it. One is
-- never replaced, so undoing a new image finds the old one, and the site clears those no
-- sheet uses.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('characters', 'characters', false, 2097152, array['image/webp', 'image/png']);

create policy "read own character images" on storage.objects for select to authenticated
  using (bucket_id = 'characters' and split_part(name, '/', 1) = (select auth.uid())::text and (select public.characters_can_use()));

create policy "add images to own characters" on storage.objects for insert to authenticated
  with check (
    bucket_id = 'characters'
    and split_part(name, '/', 1) = (select auth.uid())::text
    and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}$'
    -- Only the person's own characters are visible here.
    and exists (select 1 from public.characters c where c.id::text = split_part(objects.name, '/', 2))
  );

create policy "remove own character images" on storage.objects for delete to authenticated
  using (bucket_id = 'characters' and split_part(name, '/', 1) = (select auth.uid())::text and (select public.characters_can_use()));
