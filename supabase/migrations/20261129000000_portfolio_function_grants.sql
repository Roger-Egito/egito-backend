-- What the portfolio Edge Function does with the secret key, which the portfolio
-- migration forgot to grant. The secret key acts as service_role, which skips Row Level
-- Security, but this project grants no table to any role by default, service_role
-- included, so without these its first commit failed at clearing what it had committed.
--
-- The function uses the secret key only for what no member may do through the API (see
-- supabase/functions/portfolio/store.ts), and these grants cover exactly that.

-- Clearing committed changes: a delete that matches path and updated_at and returns the
-- paths it removed, so it needs to read them.
grant select, delete on public.portfolio_changes to service_role;

-- Recording deleted games (an upsert, so a game deleted twice keeps one row) and
-- forgetting them once restored.
grant select, insert, update, delete on public.portfolio_deletions to service_role;
