-- Connecting a service failed: its variable had the same name as a column of the vault.

create or replace function public.job_service_connect(via text, key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner_of_key text := (select x.key_of from public.job_services x where x.via = job_service_connect.via);
  key_name text := 'job_service_' || owner_of_key;
  saved uuid := (select d.id from vault.decrypted_secrets d where d.name = key_name);
begin
  perform public.job_check_owner();
  if owner_of_key is null then
    raise exception 'There''s no such service' using errcode = 'P0002';
  elsif btrim(key) !~ '^[A-Za-z0-9._-]{20,}$' or char_length(key) > 2000 then
    raise exception 'That doesn''t look like a key' using errcode = '22023';
  end if;
  if saved is null then
    perform vault.create_secret(btrim(key), key_name, 'Reads job posts from a service');
  else
    perform vault.update_secret(saved, btrim(key));
  end if;
  update public.job_services x set has_key = true, error = null where x.key_of = owner_of_key;
  update public.job_services x set is_on = true, next_at = '-infinity' where x.via = job_service_connect.via;
end;
$$;
