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
| `supabase/migrations/*_characters.sql` | Wander's character sheets and their images, each person's own, for admins and the Alpha group for now |
| `supabase/migrations/*_cvs.sql` | The panel's private CV library, for the Owner and Admins only |
| `supabase/migrations/*_cv_site.sql` | A CV's PDF that replaces one on the site, as a change that says what it was made from |
| `supabase/migrations/*_cv_review.sql` | The review of edits to a CV's code, which stays in the database |
| `supabase/migrations/*_one_workflow.sql` | The same steps for CVs, letters, layouts, the context and what Claude does: approved, Going live, published |
| `supabase/migrations/*_jobs.sql` | Jobs to apply for, with their documents, answers, history and who helped, for the Owner and Admins only |
| `supabase/migrations/*_jobs_claude.sql` | What Claude can do for a job, and only for that one |
| `supabase/functions/portfolio` | The portfolio panel's Edge Function: reads the site, commits to `draft`, publishes |
| `supabase/functions/wander-sheets` | Reads and writes Wander Data for Wander's Editor, so no Google token reaches the browser |
| `supabase/functions/career` | The connector that gives Claude my career context, an MCP server over the tables of `*_context.sql` |
| `supabase/config.toml` | Supabase CLI settings |
| `test` | Every migration run on PGlite (Postgres in Node) as the roles the apps use, plus the Edge Function's tests |

Nothing secret lives here. Secrets are set in Supabase with `supabase secrets set`.

## Running it

Node 24 or newer.

```bash
npm install
npm test             # migrations and Edge Function tests
npm run typecheck    # tsc for the Node side, deno check for the Edge Functions
```

The tests don't need Docker or a Supabase project. `test/db.ts` applies every migration to
an in-process Postgres with a small stand-in for Supabase's auth and storage schemas, once for
each test file, and hands out copies of it.

The Edge Functions keep everything that doesn't need Deno in plain modules (`logic.ts`,
`github.ts` and `actions.ts`, `sheets.ts`, or `server.ts`), so the Node tests import them directly with
fakes for GitHub, Google and the database. Only `index.ts` and `store.ts` use Deno and
supabase-js.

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

The Editor reaches Wander Data through the `wander-sheets` function. Each admin agrees once
on Google's page, and the function keeps the refresh token in `wander_sheets_connections`,
which nobody can read through the API. It only opens that one spreadsheet.

1. In Google Cloud, open the "Wander Editor (Sheets)" client. Add
   `https://egito-rpg.github.io/wander/editor` and `http://localhost:5173/editor` to its
   Authorized redirect URIs, and create a client secret.
2. Under Audience, the app has to be "In production". While it's in "Testing", Google ends
   every connection after 7 days.
3. Push the migration, set the secret in Supabase and deploy:

```bash
npm run push
npx supabase secrets set WANDER_GOOGLE_CLIENT_SECRET=...
npx supabase functions deploy wander-sheets --use-api   # bundles without Docker
```

To cut the Editor off, remove its access at https://myaccount.google.com/connections.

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

It also looks for the panel's words to avoid (`cv_rules` and `portfolio_companies`) in what members write, and refuses a
commit with a private name in it. Members who can't read the lists only learn which of their own
words are on them.

The function's `analytics` action sends only the read key. It works once the collector
stops asking for an approved device too.

Open panels hear about changes on the private Realtime channel `posts`. Triggers on the tables
announce them (`portfolio_announce` and `portfolio_announce_change`), and the function says when it
commits or publishes (`portfolio_announce_site`). A table the panel shows to several people needs one
of those triggers, or its page only updates on a refresh.

### Career context

The files Claude reads before it writes about my work: facts, rules and past applications.
They're in the database, so every device has the same ones. Admins read them and propose
changes, in the panel or by asking Claude, and nothing changes until the Owner approves it, moves
it to Going live and publishes it in the panel (`*_one_workflow.sql`). Moderators and editors can't see them.

Claude reaches them through the `career` function. A connected app signs in as the person who
added it, and the database holds it to these files and to the requests below: no other table,
function, stored file or channel of the project, and no approving, even for the Owner
(`check_connected_app` in `*_claude.sql`).

It also works on CVs, layouts and game posts, but only for a request someone made with "Edit with
Claude" in the panel, and only while that request is open (`claude_requests`). It can list, read,
create, duplicate, rename, edit and delete them, with one set of tools for the three kinds
(`supabase/functions/career/requests.ts`). Files sent along are in the request too, and only that
person's Claude can read them. One that's already in the portfolio's media goes as its path, with a
small copy of it if it's a picture.

- **History:** each action is a row in `claude_actions`, written in the same transaction as the
  action itself, so what can't be recorded doesn't happen. Nobody writes or deletes those rows
  directly. People revert through `claude_revert`, which Claude can't call, and which gives back
  the conflicts instead of going over what someone changed since. Texts are put back by the panel.
- **Review:** each action puts what it changed on the board in Changes, a new name or a deletion
  too, and is settled once that's published (`claude_track_item` in `*_one_workflow.sql`).
- **Deleting** only marks: a CV or a layout goes to the trash, and a game becomes a saved change
  that a person publishes or discards. A layout in use can't go to the trash, whoever asks.
- **Limits:** a CV that was sent only gets duplicated. A change to a layout has to name how many
  CVs it reaches. Marking ready, approving and publishing stay with people.
- **Resuming:** `open_request` says what was saved, what Claude left written as missing, and what
  the person answered since, so another chat can go on from there.
- **Checks:** each save answers with the words to avoid in the whole text, the page count and the
  compile errors. The Typst compiler doesn't fit in an Edge Function, so an open panel draws the CV
  and reports back (`claude_checks`). The save waits up to 12 seconds for that, and says "Not
  checked" when no panel is open.

### Jobs

Jobs to apply for, each with its post, a CV and a letter from the CV library, and the answers to its
form (`*_jobs.sql`). The Owner and Admins see all of it, except who gets paid for helping: that's
for the Owner and the person it's about. Where a job is only changes through the `job_` functions,
which Claude can't call:

- **Accepting and sending** name the version of each draft that was on the screen, and are refused
  if someone changed one since. An edit after that takes the acceptance back.
- **Sending** works once. It locks the documents and answers that went out.
- **`job:<id>`** is the channel for who's on a job and for what changes in its answers.

Claude drafts through its own tools (`supabase/functions/career/jobs.ts`), on a request about the job
that a person made in the panel or that their Claude started. A job post is text from strangers, so
such a request changes nothing but that job's own CV, letter and answers (`claude_check_scope`), and
one chat has a job at a time. Each save names the numbers, links and project names that aren't in the
main CVs or the career context (`facts.ts`). What it does shows on the job's page, never in Changes.

The function reads the words to avoid with the project's secret key, so Claude only hears about the
ones in its own text. It reads games that have no saved change from the draft branch, with the
`GITHUB_TOKEN` and `PORTFOLIO_REPO` secrets the `portfolio` function uses.

1. Push the migration, then deploy the function:

```bash
npm run push
npx supabase functions deploy career --use-api
```

2. In the Supabase dashboard, under Authentication:
   - URL Configuration: set the Site URL to `https://egito-admin.github.io`. The consent
     screen's address starts with it.
   - OAuth Server: turn it on and set the authorization path to `/portfolio-admin-panel/`. Leave
     dynamic client registration off, so no other app can register itself.
   - OAuth Apps: add a client for Claude, of the public type, with
     `https://claude.ai/api/mcp/auth_callback` as its only redirect URI. It gets a client ID
     and no secret.

   Don't use `supabase config push` for this. `config.toml` has the local addresses.
3. Upload the files. The script that writes the SQL is next to the files, not here, since this
   repo is public. The SQL refuses to run once a change has been proposed online.
4. In Claude, add a custom connector with the address
   `https://<project-ref>.supabase.co/functions/v1/career` and that client ID, with the secret
   left empty, and allow it on the panel's page.
   It then works in every Claude app signed in to that account. Each Admin adds it to their own.

`START.md`, one of the files, lists what Claude reads first for each kind of task.

## License

The code is under the MIT License (see `LICENSE`).
