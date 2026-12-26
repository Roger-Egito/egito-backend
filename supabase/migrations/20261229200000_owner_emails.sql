-- Only the Owner sees people's email addresses. Everyone else in the panel goes by their name.

revoke select on public.portfolio_members, public.portfolio_requests from authenticated;
grant select (user_id, role, display_name, added_by, updated_at, color, icon, seen_at, claude_app) on public.portfolio_members to authenticated;
grant select (user_id, display_name, requested_at) on public.portfolio_requests to authenticated;

-- The address of everyone with a role, and of everyone asking for one.
create function public.portfolio_emails()
returns table (user_id uuid, email text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if public.is_connected_app() or public.portfolio_my_role() is distinct from 'owner' then
    raise exception 'Only the Owner can see email addresses' using errcode = '42501';
  end if;
  return query
    select m.user_id, m.email from public.portfolio_members m where m.email is not null
    union all
    select r.user_id, r.email from public.portfolio_requests r where r.email is not null;
end;
$$;
revoke execute on function public.portfolio_emails() from public, anon;
grant execute on function public.portfolio_emails() to authenticated;
