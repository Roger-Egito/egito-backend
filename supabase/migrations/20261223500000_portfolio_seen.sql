-- When each member of the portfolio's admin panel was last online, for their profile card.

alter table public.portfolio_members add column seen_at timestamptz;

-- The panel calls this every minute while someone is looking at it.
create function public.portfolio_seen()
returns void
language sql
security definer
set search_path = ''
as $$
  update public.portfolio_members set seen_at = now() where user_id = (select auth.uid());
$$;

-- Whether a member is online, and when they last were. It's worked out here so a computer
-- with a wrong clock doesn't get it wrong. Two minutes leaves room for a call that got lost.
-- It reads as the caller, so only members get an answer.
create function public.portfolio_presence(target uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('online', coalesce(seen_at > now() - interval '2 minutes', false), 'seen_at', seen_at)
  from public.portfolio_members where user_id = target;
$$;

revoke execute on function public.portfolio_seen(), public.portfolio_presence(uuid) from public, anon, authenticated;
grant execute on function public.portfolio_seen(), public.portfolio_presence(uuid) to authenticated;
