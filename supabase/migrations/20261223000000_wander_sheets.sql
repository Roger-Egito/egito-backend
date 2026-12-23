-- The Google Sheets connection of Wander's Editor: one row per admin who connected, with
-- the refresh token Google gave for it. The wander-sheets Edge Function is the only thing
-- that reads it, with the secret key.
--
-- Nobody reaches this table through the API, not even their own row: there is no policy
-- and no grant for anon or authenticated. A refresh token taken from here would still be
-- useless alone, since Google also asks for the client secret, which lives only in the
-- function's secrets.

create table public.wander_sheets_connections (
  user_id uuid primary key references auth.users (id) on delete cascade,
  refresh_token text not null,
  connected_at timestamptz not null default now()
);

alter table public.wander_sheets_connections enable row level security;

revoke all on public.wander_sheets_connections from anon, authenticated;
grant select, insert, update, delete on public.wander_sheets_connections to service_role;
