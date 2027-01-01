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
| `supabase/migrations/*_claude_chats.sql` | Requests that a chat with Claude starts by itself, and what waits until a person allows it |
| `supabase/migrations/*_claude_site.sql` | What Claude can do with the site's settings and pictures, and which request a context proposal came from |
| `supabase/migrations/*_claude_media.sql` | Clips and larger pictures for Claude, deleting media, the header's picture, and the CV PDFs it asks for |
| `supabase/migrations/*_claude_replies.sql` | Which texts a reply to Claude is about, and the chat a request goes on in |
| `supabase/migrations/*_claude_one_answer.sql` | Requests about one answer to a job's form, and which applications to review in Changes |
| `supabase/migrations/*_voice.sql` | Who edited an application by hand, and Claude's first drafts next to what was sent |
| `supabase/migrations/*_job_proposals.sql` | What Claude wants to change about a job, which waits in Changes until a person approves it |
| `supabase/migrations/*_job_add_and_edit.sql` | Adding and editing a job from the panel or by Claude, and the reasons a person gives |
| `supabase/migrations/*_emails.sql` | Emails as a kind of document of their own, and the older ones that were letters |
| `supabase/migrations/*_answers_live.sql` | Live typing, versions and comments on the answers to a job's form |
| `supabase/migrations/*_context_editor.sql` | Saving a context file as it's typed, marking it ready, and comments on it |
| `supabase/migrations/*_job_discovery.sql` | The job boards to read, what counts as a match, and the schedule that starts the reading |
| `supabase/migrations/*_direct_messages.sql` | Direct messages with their conversation, and documents that go with a job on another day than the application |
| `supabase/migrations/*_job_alerts.sql` | Who gets an email about new jobs, and what goes in the next one |
| `supabase/migrations/*_job_rater*.sql` | When Claude rates the new jobs by itself, and that only 4 and 5 stars go out by email |
| `supabase/migrations/*_linkedin_alerts.sql` | When LinkedIn's own alert emails are read, and what came of it |
| `supabase/migrations/*_job_sources.sql` | Every source that had each job, the jobs that didn't match, and the services that sell job posts |
| `supabase/migrations/*_job_dates.sql` | When each job was posted and last edited |
| `supabase/migrations/*_job_times.sql` | When each source is read, the quiet time, and searches started by hand |
| `supabase/migrations/*_job_shared_times.sql` | The random times that the sources share, and when each is next read |
| `supabase/migrations/*_owner_emails.sql` | Only the Owner sees people's email addresses |
| `supabase/functions/portfolio` | The portfolio panel's Edge Function: reads the site, commits to `draft`, publishes |
| `supabase/functions/wander-sheets` | Reads and writes Wander Data for Wander's Editor, so no Google token reaches the browser |
| `supabase/functions/career` | The connector that gives Claude my career context, an MCP server over the tables of `*_context.sql` |
| `supabase/functions/discover` | Reads studios' public job boards, job sites and services, saves the new jobs that match, starts Claude's rating of them and emails the best ones |
| `alert-mail` | The script that sends those emails and hands over LinkedIn's alerts, to paste into a Google account |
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

It also works on CVs, layouts, game posts, the site's settings and pictures, but only for a request, and only while that request is
open (`claude_requests`). Someone makes one with "Edit with Claude" in the panel, or asks for a change
in any chat, where Claude starts it with `start_request`. Reading and searching need no request. It can
list, read, create, duplicate, rename, edit and delete CVs, layouts and posts, with one set of tools
(`supabase/functions/career/requests.ts`). The settings are only edited (`site.ts`). Pictures and MP4
clips are added from a file sent in the panel, set behind the header, and deleted when no game uses
them (`media.ts`). Files sent along are in the request too, clips in the `claude-files` bucket, and only that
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
- **What waits for a yes:** a request from a chat can't delete something it didn't make, or change a
  layout that CVs use, until a person presses Allow in the panel. A request from within 15 minutes of
  that person's Claude working on a job can't change anything until then, since a job post is text
  from strangers (`claude_holds` in `*_claude_chats.sql`).
- **Limits:** a CV that was sent only gets duplicated. A change to a layout has to name how many
  CVs it reaches. Marking ready, approving and publishing stay with people.
- **Resuming:** `open_request` says what was saved, what Claude left written as missing, and what
  the person answered since, so another chat can go on from there.
- **Replies:** the panel says which texts a reply is about (`claude_messages.about`), and `open_request`
  gives only those, the person's words, a summary and the rules for them (`focus.ts`). The rest is named, with
  how to open it. The rules come from the "Editing" lists in `START.md`, which can name one section of a file (`rules.ts`).
- **Follow-ups:** a request about a text Claude worked on before says what was asked and answered then, and what
  changed in the text since Claude last saved or read it (`followUp.ts`, `claude_earlier` and `claude_had`), so only that is
  checked again. What it read without saving is kept with its answer (`claude_messages.had`).
- **One answer:** a request made with `job_ask_answer` has an `answer_id`. It opens with only that answer, and
  `claude_check_scope` refuses to save anything else for it.
- **What a save adds:** the checks compare the new text with the one that's there. Only what's added stops a save or
  gets a warning, and older problems are named apart. `save_answers` takes pieces of an answer, like `save_edit`.
- **Checks:** each save answers with the words to avoid in the whole text, the page count and the
  compile errors. The Typst compiler doesn't fit in an Edge Function, so an open panel draws the CV
  and reports back (`claude_checks`). The save waits up to 12 seconds for that, and says "Not
  checked" when no panel is open. A post has to compile as MDX and pass the panel's rules (`pages.ts`),
  or it isn't saved. A setting is checked the same way, and an edit only answers for what it breaks.
- **CV PDFs for the site** need the Typst compiler too, so Claude asks for one and an open panel makes it,
  checks it and puts it in review (`claude_pdfs`).
- **Pictures** too big for an answer show as a smaller copy, which an open panel makes once
  (`claude_views`).
- **Context proposals** made during a request are listed with it. They still wait for the Owner, and
  reverting the request doesn't touch them.

### Jobs

Jobs to apply for, each with its post, a CV and a letter from the CV library, and the answers to its
form (`*_jobs.sql`). The Owner and Admins see all of it, except who gets paid for helping: that's
for the Owner and the person it's about. Where a job is only changes through the `job_` functions,
which Claude can't call:

- **Accepting and sending** name the version of each draft that was on the screen, and are refused
  if someone changed one since. An edit after that takes the acceptance back.
- **Sending** works once. It locks the documents and answers that went out.
- **Favorites** (`is_favorite`) are the same for everyone who works on the jobs.
- **`job:<id>`** is the channel for who's on a job and for what changes in its answers.

Claude drafts through its own tools (`supabase/functions/career/jobs.ts`), on a request about the job
that a person made in the panel or that their Claude started. A job post is text from strangers, so
such a request changes nothing but that job's own CV, letter and answers (`claude_check_scope`), and
one chat has a job at a time. Each save names the numbers, links and project names that aren't in the
main CVs or the career context (`facts.ts`). The drafts are on
the job's page.

Claude also learns how I sound (`voice.ts`, `*_voice.sql`):

- **Edits by hand** to an answer, a CV or a letter of a job are rows of `job_hand_edits`, with who made them and
  the text before and after. Triggers write them, one for all that a person changes in a row.
- **First drafts:** once an application is sent with changes I made or asked for, `start` tells my Claude to call
  `compare_drafts` before it writes the next one. It proposes what it learns for the "How I sound" section of the
  drafting rules, which waits for my approval like any other context proposal. `job_lessons` has the ones that
  were compared, and how many sentences of each first draft went out as they were.
- **Anyone else's edits** teach nothing. When an Admin asks for something in an application, `open_request` gives
  what they changed by hand and asks Claude to say where it sounds less like me. It never undoes it.

For a job on Greenhouse, `form.ts` gives Claude the form's own questions, in its order and with their options,
so each answer can be copied into its field. `job_facts.board` finds the form of a studio that shows its jobs on
its own site, and `job_search.details` keeps what every form asks for.

Claude adds a job right to the list, so its rating and drafts have a job to be tied to. Changing what a job
says, moving it to another status, its fit, and its drafts being ready are only proposals
(`job_proposals`). The panel shows them right away, marked as waiting, and `jobs` changes once a person
approves it in Changes. `rate_jobs` proposes the fit of many jobs at once, from the posts `unrated_jobs`
gives, and `job_decide_many` approves them together. What the same Claude starts within 15 minutes of
reading posts needs a person's OK first. One that a person got ahead of, by moving the job since, can only be discarded.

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

`START.md`, one of the files, lists what Claude reads first for each kind of task. What it can change and
how to go on are in `supabase/functions/career/texts.ts`, next to the tools they name.

### Finding jobs

Each board is read twice a day, at a random time. The database's schedule starts the `discover` function every
2 minutes, if one is due, so each run only takes some of them:

1. **Claims** the boards that are due (`discover_claim`), up to 60, plus 5 that are new to the list. That
   keeps a run inside what a free function gets, 2 seconds of processing and 256 MB.
2. **Reads** them (`boards.ts`, `run.ts`), one request a second to each address, and only what changed
   where the board can say so.
3. **Filters** the new jobs without AI (`filter.ts`): a title I'd take, whether it can be done from where I
   live, and what to warn about.
4. **Saves** the matches (`discover_save`).
5. **Notes** the ones that didn't match, without their text, and why (`job_misses`). They're there to see
   whether the filter is too strict, and the panel can keep one anyway. A row takes about 435 bytes.

The studios and the filter's words are private, so they're only in `job_boards` and `job_search`, which
the Owner and Admins see and edit in the panel. A board that a run took and didn't get to the end of
(`job_boards.tries`, `discover_done`) is taken again after 10 minutes, up to 3 times.

The key between the schedule and the function is made by the migration and stays in Vault.

```bash
npm run push
npx supabase functions deploy discover --use-api
npx supabase db query --remote -f <the private file with the boards, the rules and the function's address>
```

Nothing is read until that file is loaded, once. After that, the panel's Jobs page changes all of it.

#### Jobs that are rejected by themselves

`job_reject_by_rule` runs with the schedule, before anything is rated or sent. It moves two kinds of new jobs to Rejected:
an on-site one abroad whose whole post was read and doesn't mention a visa or a work permit ("The place or the visa"), and
any post older than a month ("Too old"). It skips favorites, what a person added or works on, and what was put back.

#### When each source is read

`job_times` has a row for each source: the studios' boards, LinkedIn's emails and each service. All times
are Brazil's (`job_local`), and so is the day a service's share is counted by.

- **Twice a day at most.** That's for the studios' boards and every site. Only TheirStack, which has a key and
  is made for it, runs every 3 hours, and LinkedIn's emails come from my own inbox.
- **First and last run.** The emails are read 8, 10 or 12 minutes after the last time (`job_soon`), between
  them (`job_is_open`). A source with a window runs in the hour of the first one and then at each step
  after it, up to the last (`job_runs`). A run that was missed starts as soon as it can. Without times, it's all day.
- **Random times, together.** Each hour has its own random minute, and every service read in that hour is read
  at it (`job_moment`). The ones read once a day also share the hour, a random one of the 4 after their first
  run. The studios and the sites are read twice: with those, and in the 4 hours that start 8 hours later. The times come from
  `job_search.seed`, so they're known ahead, and `job_next_reads` tells the panel the next one of each.
- **Shared settings.** `job_set_times` changes all that are read as often as each other, and the ones read once
  or twice a day all start together, so only the Owner changes them.
- **Quiet time** (`job_search.quiet_from`). No run starts in it. A search that already started is still
  collected.
- **By hand** (`job_search_now`). It runs in the quiet time too, counts toward the limits and leaves the
  day's runs as they are. What came of it is in `job_times.result`.

`job_set_times` and `job_set_quiet` refuse a first or last run inside the quiet time, and a last run that
isn't one of the steps. A change only counts for the runs after it, so it never starts one.

#### Stars for them

When there are jobs without stars, `discover` starts a cloud task of the Owner's Claude account that rates
them through the career connector (`discover_rater`, `rater.ts`). It uses that account's plan, so
new jobs share a run: it starts 4 minutes after the last one came in, at most once every two hours
(`job_rater_due`), and never in the quiet time or while the search is paused. A run that couldn't rate some jobs is only repeated for them
when a new job comes, or after a day. If it doesn't start, the panel says why and the next try is in
half an hour. The stars wait for a yes on the Changes page, like any others from Claude.

To set it up on [claude.ai/code/routines](https://claude.ai/code/routines):

1. Make a task that rates the jobs of `unrated_jobs` with `rate_jobs`, and give it only the career connector,
   since it reads posts from strangers.
2. Edit it, add an API trigger and generate its token, which is shown once. The task has to be on.
3. In the panel, Jobs, Alerts: connect it with its address and the token. The token is kept in Vault.

The API that starts a task is [experimental](https://platform.claude.com/docs/en/api/claude-code/routines-fire),
so it can change.

#### Emails about them

A new job that gets 4 or 5 stars goes out by email, also before anyone says yes to them (`jobs.alert_at`).
Claude rates in batches, so the email waits until 10 minutes went by without a new one (`discover_alert`,
`alerts.ts`), and has 40 jobs at most. A Google account sends it, through a small script, because a free
Edge Function can't send email by itself. If it fails, the panel says why and the next try is in 10 minutes. An answer that got lost
on the way counts as a failure too, so an email can come twice, but none goes missing.

To set up the account, signed in to it:

1. On [script.google.com](https://script.google.com), make a new project and replace what's in it with
   `alert-mail/Code.js`.
2. Pick `start` next to Run and run it. Google asks for permission to read, send and delete the account's
   email, since it has none for less, and warns that it hasn't verified the app, which is your own script.
   The script only sends the alerts and reads LinkedIn's, but use an account made for this. The log then
   shows the key.
3. Deploy, New deployment, type Web app. Execute as **Me**, and access for **Anyone**. The key is what
   keeps others out.
4. In the panel, Jobs, Alerts: connect the account with the web app's address and the key, add who gets
   the emails, and send a test.

A free account can write to 100 recipients a day, so to 2 people 50 times. After that it stops until the
next day, without a bill. To change the script later, use Manage deployments and give the same
deployment a new version, so its address stays.

#### LinkedIn's alerts

LinkedIn doesn't let scripts read its site, so its jobs come from the alert emails it sends itself. With
them arriving in the same Google account, and "Read LinkedIn's job alerts" on in the panel, `discover`
asks the script for them every 10 minutes (`discover_inbox`, `linkedin.ts`). Each email has the title,
company and place of its jobs, which go through the same filter. The post itself isn't read, so every one
of these jobs says so. A job that doesn't look like the others is counted in the panel, not guessed.

The script hands over only what `jobalerts-noreply@linkedin.com` sent, and no other email.

#### Services that sell job posts

TheirStack reads many sites, Indeed and LinkedIn among them. Two tools on Apify read LinkedIn. `discover`
searches for games companies and for the titles of the filter, remote and in my country (`services.ts`),
and what they give goes through the same filter:

- **TheirStack** gets all four searches.
- **Fantastic Jobs** gets the games companies. It filters its own copy of LinkedIn's jobs, so it doesn't
  depend on what LinkedIn's search takes.
- **LinkedIn Jobs Scraper** gets them too, for less than a third of the price, but it needs LinkedIn's
  own industry filter. LinkedIn was ignoring that on 2026-12-26, so keep it off. Its searches can
  take longer than `discover` may wait, so one run starts them and a later one collects them (`pending`).

Each job's own industry decides if it's at a games company, and the panel warns when most of a search isn't.
The ones on Apify share one key (`key_of`) and Apify's free $5 a month. Fantastic Jobs and Reddit fit in it
with their limits in `*_job_sites.sql`, as long as LinkedIn Jobs Scraper is off.

- **Reddit** (`reddit.ts`) gets the new posts of the subreddits in `SUBREDDITS` once a day, through a tool on
  Apify, because Reddit refuses scripts. It keeps the posts that hire or pay, and leaves out people who
  offer their own work. Every post counts toward the limit, also those.

Each one needs a free account **without a card**, so it can't charge, and its key in the panel's
Services view. The key goes to Vault. A month's jobs are spread over its days, and each stops at the
limit in the panel. Every job they give counts, even one that was known already.

`job_people` has who posted a job that matched, when the service says so, and who a person adds. It's for writing to them by
hand, and nothing here sends anything.

#### Job sites with a feed

Remote Game Jobs, Work With Indies and GameJobs.co have a public feed, which `discover` reads twice a day
(`sites.ts`). They're rows of `job_services` with no key and no limit, and they start off. Only the jobs that
the feed didn't have last time (`seen`) are looked at, and a job's page is only opened when its title is one to
look for, up to 15 in a run and one to four seconds apart. A refusal stops the run.

Work With Indies' terms forbid crawling, but its owner agreed to those limits on 2026-12-27: only pages of titles that
match, each once, at least a second apart. Its jobs keep the site's own link, so they're applied to through it. The
jobs that were in the panel before that are in `job_services.again` until their page is read, and then Claude rates
the open ones again. A new job whose page is refused is kept with the feed's short text, and waits there too.

#### Games Jobs Index

`gamesindex.ts` reads the one file that has every open job at the studios it follows. Its owner agreed to one
read a day at a random time, so it's `job_times.is_limited`: it's only read in the hour after its moment, and a
day that had a read is over, even when the read failed. "Search now" leaves it out.

The first read goes through the whole file, and the next ones only through what the Index added since
(`searched.until`). The file only has the start of each post, so the rest is read from the job's own link.
A job with no date gets the day the Index found it.

#### Posts that came with only the start

A source that doesn't have the whole post says so (`isShort`), and the job waits in `job_unread`, outside the panel.
`posts.ts` opens its own link, up to 10 jobs in a run and one request a second to each site. It asks the hiring
system's public data (`one` in `boards.ts`), or opens the page when its `robots.txt` allows that. There it takes the
`JobPosting` for search engines, or else the page's own text from where the source's start of the post is (`textFrom`).
A page that only a browser can build, like Notion's, has neither. Then the job goes through the filter again with the whole text, so Claude only rates it once.

A site with a problem is tried three times, and then once a day for a week while the job is open in the panel. A job
that can't be read whole still comes in, with a note that says so, and the function's log says why (`failed`).
LinkedIn and the other sites in `CLOSED` are never opened. When any other source has the whole post of a job that came
in short, the job takes it from there (`discover_add`).

#### Studios that are added by themselves

When a source finds a job I can take at a games or AI company, and says that's what it is, the job goes to `job_leads`.
`leads.ts` finds the studio's board from the job's link, and adds it to `job_boards` (`is_auto`) when it answers and has
jobs. Those boards are read about once an hour, and up to 300 are added. One that was paused stays paused, and one that
was removed isn't added again (`job_boards_removed`).

A job is the same one when its links lead to the same place (`job_link`), however each source writes them.

#### Following the applications

A sent job keeps what to do next (`job_plan`, `job_done`), and `job_events` has what happened, with the notes
people write (`job_note`). `job_undo` takes back the last move, step or note of whoever made it, for 10 minutes.
Sending can't be taken back. With no next step written down, the panel shows a follow-up
`job_search.follow_up_days` after the job was sent.

Claude reads one application with `open_application` and proposes a follow-up or notes to people with
`save_messages`. They wait on the Changes page, and a person copies them and sends them.

`job_add_sent` adds one that was sent without the panel. `job_import` brings in the rows of the old
spreadsheet, only for the Owner, and all of them or none.

#### Comparing the sources

`job_finds` has every source that had a job, and when, not only the first. A job is the same one when the
address is, or the company and the title within 60 days. The panel's job analytics read `job_facts` and
`job_miss_counts`, which only show what the reader may see. `job_find_misses` searches the jobs that didn't
match, with how many there are for each reason.

#### When a post was posted and edited

`posted_at` is the earliest day any source gives, and `edited_at` the last edit. Every job board and
service says when a post went up. LinkedIn's emails don't, so those jobs get it from the next source that
has them. Only Greenhouse and Recruitee say when a post was edited. A board's list has it for every post,
so each reading saves the ones edited since the last (`job_boards.dated_at`, `discover_dates`), also for
the jobs that didn't match.

## License

The code is under the MIT License (see `LICENSE`).
