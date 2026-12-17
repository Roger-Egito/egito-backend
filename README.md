# egito-backend

The Supabase backend behind my projects: one Supabase project ("Egito") shared by
[Wander](https://github.com/egito-rpg/wander) and the admin panel of my portfolio
([egito-admin/portfolio-admin-panel](https://github.com/egito-admin/portfolio-admin-panel)). This repo holds its database migrations, their tests, and
its Edge Functions.

It started as Wander's `supabase/` folder, and its history came along.

Each project keeps its own permissions. Wander's admins and Alpha group live on
`profiles`, the portfolio's roles live on `portfolio_members`, and neither grants anything
in the other.

## Layout

| Path | What it is |
| --- | --- |
| `supabase/migrations` | Tables, Row Level Security and policies, in order |
| `supabase/functions/portfolio` | The portfolio panel's Edge Function: reads the site, commits to `draft`, publishes |
| `supabase/config.toml` | Supabase CLI settings |
| `test` | Every migration run on PGlite (Postgres in Node) as the roles the apps use, plus the Edge Function's tests |

Nothing secret lives here. Secrets are set in Supabase with `supabase secrets set`.

## Running it

Node 24 or newer.

```bash
npm install
npm test             # migrations and Edge Function tests
npm run typecheck    # tsc for the Node side, deno check for the Edge Function
```

The tests don't need Docker or a Supabase project. `test/db.ts` applies every migration to
an in-process Postgres with a small stand-in for Supabase's auth and storage schemas.

The Edge Function keeps everything that doesn't need Deno in plain modules (`logic.ts`,
`github.ts`, `actions.ts`), so the Node tests import them directly with fakes for GitHub
and the database. Only `index.ts` and `store.ts` use Deno and supabase-js.

## One-time setup

Link the CLI to the project:

```bash
npx supabase login
npx supabase link --project-ref <project-ref>
```

Before the first push from this repo, check that the remote migration history matches the
files here (the profiles and Alpha migrations were pushed from Wander):

```bash
npx supabase migration list --remote
```

Then push:

```bash
npm run push
```

### Wander

Admins see Wander's Editor. Make an account admin in the SQL editor, after it has signed in
once:

```sql
update public.profiles set is_admin = true where id = (select id from auth.users where email = '...');
```

The Alpha group also sees content marked `alpha`. Add someone the same way:

```sql
update public.profiles set is_alpha = true where id = (select id from auth.users where email = '...');
```

Patreon supporters also see content marked `patreon`. Until a Patreon login does it
automatically, add them the same way:

```sql
update public.profiles set is_patron = true where id = (select id from auth.users where email = '...');
```

### Portfolio

Roles, highest first: owner (only one), admin, moderator, editor. Each one manages only the
roles below it, from the panel's People tab. The owner is set once, by hand, in the SQL
editor, after signing in to the panel once:

```sql
insert into public.portfolio_members (user_id, role, email, display_name)
select id, 'owner', email, coalesce(raw_user_meta_data ->> 'full_name', '')
from auth.users where email = '...';
```

Deploy the function and set its secrets:

```bash
npx supabase functions deploy portfolio
npx supabase secrets set GITHUB_TOKEN=... PORTFOLIO_REPO=Roger-Egito/roger-egito.github.io COLLECTOR_URL=... COLLECTOR_READ_KEY=...
```

| Secret | What it is |
| --- | --- |
| `GITHUB_TOKEN` | Fine-grained token for the portfolio repo only: Contents and Pull requests read/write, Actions read |
| `PORTFOLIO_REPO` | `owner/name` of the portfolio repo. Point it at a throwaway copy first |
| `COLLECTOR_URL` | The analytics collector's base URL |
| `COLLECTOR_READ_KEY` | The collector's read key, for `/v1/export` |

Supabase gives the function `SUPABASE_URL` and the project's keys by itself.

The function's `analytics` action sends only the read key. It works once the collector
stops asking for an approved device too.

## License

The code is under the MIT License (see `LICENSE`).
