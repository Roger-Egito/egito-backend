-- The words to avoid (cv_rules, in the CVs migration) are now looked for in the site's games
-- and settings too. The portfolio function does the looking, for every member, and stops a
-- private name from being committed. Moderators and Editors can't read the lists, so it
-- reads them with the secret key.
grant select on public.cv_rules to service_role;
