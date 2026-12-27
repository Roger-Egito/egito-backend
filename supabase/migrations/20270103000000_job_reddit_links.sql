-- The links of Reddit's posts were saved with the site's address twice.
update public.jobs set url = substr(url, length('https://www.reddit.com') + 1) where url like 'https://www.reddit.comhttps://%';
update public.job_finds set url = substr(url, length('https://www.reddit.com') + 1) where url like 'https://www.reddit.comhttps://%';
update public.job_misses set url = substr(url, length('https://www.reddit.com') + 1) where url like 'https://www.reddit.comhttps://%';
