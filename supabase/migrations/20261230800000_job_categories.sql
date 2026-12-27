-- A category for each job, from its title, until Claude or a person gives it another. A category is
-- found by the site role it stands for, so it can be renamed.

create function public.job_category_of(title text)
returns uuid
language sql
stable
set search_path = ''
as $$
  -- The word for the job itself wins over what it's about: a narrative programmer programs.
  with guess (role) as (select case
    when title ~* '\m(program(m?er|ming)|engineer(ing)?|developer|sdet|tech(nical)? lead|(dev|ml)ops|programador|desenvolvedor|engenheir[oa])' and title !~* '\m(business|sales|market|partner(ship)?) (developer|engineer)|\m(qa|quality|test)\M' then 'developer'
    when title ~* '\m(narrat|(copy|script|ghost)?writ(er|ing)|storytell|locali[sz]|translat|linguist|roteir|redator|tradu[tç])' then 'writer'
    when title ~* '\m(re)?design' then 'designer'
    else 'general' end)
  select c.id from public.cv_categories c, guess g
    where case g.role when 'general' then c.site_role is null and lower(btrim(c.name)) = 'general' else c.site_role = g.role end
    order by c.name limit 1;
$$;

create function public.job_guess_category()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.category_id := public.job_category_of(new.title);
  return new;
end;
$$;
revoke execute on function public.job_category_of(text), public.job_guess_category() from public, anon, authenticated;

create trigger jobs_guess_category
  before insert on public.jobs
  for each row when (new.category_id is null)
  execute function public.job_guess_category();

update public.jobs j set category_id = public.job_category_of(j.title) where j.category_id is null;
