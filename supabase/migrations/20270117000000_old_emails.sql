-- The emails from before emails were a kind of document of their own were saved as letters that are only text.
-- They're the ones that start with a subject, and this turns them into emails, the way the panel's own button
-- does it (cv_to_email), as the Owner.

do $$
declare
  owner uuid := (select m.user_id from public.portfolio_members m where m.role = 'owner' order by m.user_id limit 1);
  doc uuid;
begin
  if owner is null then
    return;
  end if;
  perform set_config('request.jwt.claim.sub', owner::text, true), set_config('request.jwt.claims', jsonb_build_object('sub', owner, 'role', 'authenticated')::text, true);
  for doc in
    select d.id from public.cv_documents d
    where d.kind = 'cv' and d.purpose = 'letter' and d.is_text and d.frozen_at is null and d.status <> 'trashed' and d.content ~* '^subject:'
      -- A job has one email at most.
      and not exists (select 1 from public.job_documents mine join public.job_documents other on other.job_id = mine.job_id and other.slot = 'email' where mine.document_id = d.id)
  loop
    perform public.cv_to_email(doc);
  end loop;
  perform set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claims', '', true);
end;
$$;
