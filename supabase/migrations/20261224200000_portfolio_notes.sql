-- Comments on the games' write-ups, between everyone who can edit them, like the ones on
-- CVs (cv_notes). They go by game and not by saved change, which is gone after each commit.
create table public.portfolio_notes (
  id uuid primary key default gen_random_uuid(),
  game text not null check (public.portfolio_path_role('src/content/games/' || game || '.mdx') is not null),
  reply_to uuid references public.portfolio_notes (id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 2000),
  -- The words it's about as they were, to be shown.
  quote text check (char_length(quote) between 1 and 500),
  -- How the panel finds them again in any version of the text (src/content/anchors.ts there):
  -- their letters, some of the ones before and after, and how many came before.
  words text check (char_length(words) between 1 and 4000),
  words_before text check (char_length(words_before) <= 64),
  words_after text check (char_length(words_after) <= 64),
  place int check (place >= 0),
  color text check (color in ('red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink')),
  author uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  done boolean not null default false,
  check (num_nulls(quote, words, words_before, words_after, place) in (0, 5)),
  -- An answer is about its comment.
  check (reply_to is null or quote is null)
);

create index portfolio_notes_game on public.portfolio_notes (game, created_at);

create function public.portfolio_is_member()
returns boolean
language sql
stable
set search_path = ''
as $$
  select (select public.portfolio_my_role()) is not null;
$$;

-- Whether a comment can be answered: it's about that game, and isn't an answer itself.
-- Security definer so the insert policy can use it without querying the table it protects.
create function public.portfolio_can_answer(note uuid, about text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.portfolio_notes where id = note and game = about and reply_to is null);
$$;

alter table public.portfolio_notes enable row level security;
revoke all on public.portfolio_notes from anon, authenticated, service_role;
-- Whose it is and when it was written aren't up to the caller.
grant select, delete, insert (game, reply_to, body, quote, words, words_before, words_after, place, color), update (body, color, done) on public.portfolio_notes to authenticated;
create policy "members read notes" on public.portfolio_notes for select to authenticated using ((select public.portfolio_is_member()));
create policy "members add notes" on public.portfolio_notes for insert to authenticated
  with check ((select public.portfolio_is_member()) and (reply_to is null or public.portfolio_can_answer(reply_to, game)));
create policy "members change notes" on public.portfolio_notes for update to authenticated using ((select public.portfolio_is_member())) with check ((select public.portfolio_is_member()));
create policy "authors delete their notes" on public.portfolio_notes for delete to authenticated using ((select public.portfolio_is_member()) and author = (select auth.uid()));

-- Anyone can settle a comment, but its words and color are its author's, by the CVs' rule.
create trigger portfolio_before_note_change
  before update of body, color on public.portfolio_notes
  for each row when (new.body is distinct from old.body or new.color is distinct from old.color) execute function public.cv_before_note_change();

-- The open comments of each game that has any, like {"some-game": 3}, without their answers.
create function public.portfolio_note_counts()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(game, notes), '{}')
  from (select game, count(*) as notes from public.portfolio_notes where reply_to is null and not done group by game) counted;
$$;

-- The open editors and the lists of games hear about every change, on one channel.
create function public.portfolio_announce_note()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform realtime.send(jsonb_build_object('game', coalesce(new.game, old.game)), 'notes', 'posts', true);
  return null;
end;
$$;
create trigger portfolio_notes_announce
  after insert or delete or update on public.portfolio_notes
  for each row execute function public.portfolio_announce_note();

create policy "members hear about posts" on realtime.messages for select to authenticated
  using ((select realtime.topic()) = 'posts' and (select public.portfolio_is_member()));

revoke execute on function public.portfolio_is_member(), public.portfolio_can_answer(uuid, text), public.portfolio_note_counts(), public.portfolio_announce_note() from public, anon, authenticated;
grant execute on function public.portfolio_is_member(), public.portfolio_can_answer(uuid, text), public.portfolio_note_counts() to authenticated;
