# Snidget online server (hosted version)

This folder is the **online, multi-user version** of the job agent: one small server that
1. shows the website and the app (the same screens as the local app),
2. keeps every user's data in **Supabase** (database + login + CV files),
3. once a day downloads jobs from all job sites for everybody, then for each user filters them, asks the AI
   (Claude Haiku, batch = half price), and lists the good fits,
4. takes payments with **Paddle**.

The local app (`Start Job Agent.cmd`, `src/cli.ts`, `src/ui/server.ts`) is not changed and keeps working.

---------------------------------------------------------------------------------------------------
## A. Try it on this PC first (no accounts needed)

Double-click **`server/Start Preview.cmd`** (or in a terminal: `cd server`, `npm install` once, `npm run preview`).

- The browser opens `http://localhost:4318/login`. Type any email. No email is sent: the sign-in link is
  shown on the screen. Click it. You are a new user. Use a second email to be a second user.
- Upload a CV, press **Run now**. The first start copies ~30,000 recent jobs from your local app's database
  (read only, nothing is changed there), so you see results at once.
- AI: if Claude Code is installed on this PC, the preview uses it (your Pro plan, personal use only).
  Otherwise a simple offline "mock AI" scores jobs by word overlap. Force one with `PREVIEW_AI=mock` or `PREVIEW_AI=claude-cli`.
- Payments: choose a plan → a **fake checkout** page → "Pay (test card)". It sends the same signed webhook
  Paddle would send, so the plan really changes. "Manage billing" opens a fake portal (cancel, failed renewal, switch plan).
- Gmail is off in preview.
- Everything is stored in `server/.preview-data`. Delete that folder to start again from zero.
- Preview cannot run on a server: it refuses to start when `DATABASE_URL` or `NODE_ENV=production` is set,
  and it only listens on this PC (127.0.0.1).

---------------------------------------------------------------------------------------------------
## Free start ($0 a month until paying users arrive)

Chosen in `research_notes/free-stack.md`; numbers in `research_notes/free-tier.md`.

| Part | Free service | Limit that matters | What the code does about it |
|---|---|---|---|
| Database, login, CV files | **Supabase Free** | 500 MB database, 1 GB Storage, pauses after 7 days without activity, no backups | jobs stored small (~1.4 KB each), daily purge, `DB_BUDGET_MB=400` guard, weekly backup; the hourly job keeps it active |
| Daily job download + worker | **GitHub Actions** (private repo) | ~2,000 minutes/month, a job may run 6 h | `fetch-once` daily (~1.5 min), `tick-once` hourly (seconds of work + ~30 s setup), hard time limits |
| API + app pages | **Render free** web service | 512 MB RAM, sleeps after 15 min, ~1 min to wake up | API only (~100 MB measured), no background work (`WORKER_MODE=external`) |
| Landing page + domain | **Render** serves `site/` itself at `https://snidget.online`; **Cloudflare** is DNS only | none that matters | the server answers `/`, `/app`, `/login` and the legal pages; with `REDIRECT_OTHER_HOSTS=true` the old `*.onrender.com` address redirects page visits to `APP_URL` |
| Email | **Resend free** | 100/day, 3,000/month | sign-in emails first; daily emails stop at `EMAIL_DAILY_CAP` (90) minus 15 and wait |
| AI | Anthropic (pay as you go) | your money | `MONTHLY_AI_BUDGET_USD` (default 25): AI matching pauses, users see "taking a short break" |
| Payments | **Paddle sandbox**, then live | - | nothing to pay until you sell |

Measured database size with 100 users (all on the Free plan, 50 AI answers a day each, a month of history,
160,000 jobs): **296 MB** (limit 500, budget 400). Before these changes the same would have been ~5 GB.
If most users pay (150 AI answers a day each) it is ~393 MB: move to Supabase Pro ($25) when the warning
"over the budget" appears in the GitHub Actions log, or earlier when you have income.

Backups: every week the worker writes all USER data (profiles, settings, CV list, matches, applications, marks,
plans, usage, Gmail connections still encrypted, and the few jobs users track) as one gzipped file into the private
Storage bucket `backups` and keeps the newest 8. With 100 users one file is ~19 MB, so 8 use ~155 MB of the 1 GB
Storage (CV PDFs use the rest: ~200 KB each). Restore: `node scripts/restore-backup.ts list`, then
`node scripts/restore-backup.ts latest` (dry run) and `... latest --yes` (writes into `DATABASE_URL`).

### Owner steps (in this order)
1. **GitHub**: create a **private** repository and upload this folder. `.gitignore` keeps `data/`, `secrets/`,
   `profiles/`, `settings.json`, `server/.env` and `server/.preview-data/` out; check that none of them is uploaded.
2. **Supabase**: new project (Free), region East US. Copy URL, anon key, service_role key, the Session pooler
   connection string (`DATABASE_URL`) and, if shown, the legacy JWT secret. On your PC in `server`:
   `set DATABASE_URL=...` then `npm run migrate` (creates all tables, also the private `backups` bucket).
3. **Resend**: sign up (free), add your domain, put the DNS records it shows at your domain seller, create an API key.
   In Supabase → Authentication → SMTP put Resend's SMTP settings (Supabase's own sender allows only 2 emails an hour).
4. **Anthropic**: console.anthropic.com → buy a small amount of credit, set a monthly spend limit, create an API key.
   Set `MONTHLY_AI_BUDGET_USD` a little below that limit.
5. **GitHub → Settings → Secrets and variables → Actions**:
   *Secrets*: `APP_URL`, `SESSION_SECRET` (same value as on Render), `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET`, `ANTHROPIC_API_KEY`, `RESEND_API_KEY` (+ `GMAIL_TOKEN_KEY` only if Gmail is on).
   *Variables*: `EMAIL_FROM`, `MAIL_POSTAL_ADDRESS`, optional `MONTHLY_AI_BUDGET_USD`, `EMAIL_DAILY_CAP`, `DB_BUDGET_MB`.
   Then Actions tab → enable workflows → run **daily-fetch** once by hand ("Run workflow"), then **hourly-tick**.
   The log ends with `fetch-once done in … s, memory … MB (peak … MB)`. Exit code 2 = time limit reached (the next run continues).
6. **Render**: New → Blueprint → this repository (`render.yaml`). Fill the values it asks for (same as step 5, plus the
   `PADDLE_*` ones). Open `https://<name>.onrender.com/health` → `{"ok":true}`. Optional: `GITHUB_REPO` + `GITHUB_DISPATCH_TOKEN`
   (fine-grained token, only this repository, "Actions: read and write") so "Run now" starts the worker at once instead of within the hour.
7. **Domain**: Render → your service → Settings → Custom Domains → add `snidget.online`. In Cloudflare DNS add the records Render shows,
   set to **DNS only** (grey cloud, no proxy). Set `APP_URL=https://snidget.online` and `REDIRECT_OTHER_HOSTS=true` on Render.
   In Resend, verify the domain (add its DNS records the same way, DNS only). The landing page needs nothing else: Render serves `site/`.
8. **Paddle sandbox**: as in section B step 3, webhook URL `https://<render address>/webhooks/paddle`. Paddle retries when the
   free server is asleep; each event is applied once. Go live later (business verification takes days).
9. Once a month: Supabase → Database size (or the `Maintenance done: database … MB` line in the daily-fetch log);
   GitHub → Settings → Billing → Actions minutes.

Minutes: GitHub bills each job rounded up to a whole minute: hourly-tick ≈ 1 minute × 720 + daily-fetch ≈ 2-3 minutes × 30
≈ 800 minutes/month (private free plan: about 2,000). If it ever gets tight, change the tick cron to every 2 hours (`17 */2 * * *`).
When paying users arrive: run the same code as one always-on process (`src/main.ts all`, no `WORKER_MODE`) on Fly.io 1 GB
(section B) or Railway Hobby, switch off the two workflows, and move Supabase to Pro.

---------------------------------------------------------------------------------------------------
## B. Put it online (Supabase + Fly.io), step by step

You need: a credit card, a domain name (e.g. `getsnidget.com`), about 1-2 hours. Cost: Supabase Pro $25/month
(Free works for a private beta), Fly.io about $7/month, Anthropic pay-as-you-go.

### 1. Supabase (database, login, file storage)
1. Go to supabase.com → New project. **Region: East US (North Virginia)**. Save the database password.
2. Project Settings → **API keys**: copy the **URL**, the **anon/publishable** key, and the **service_role/secret** key.
3. Project Settings → **Database → Connection string → Session pooler** (port 5432). Put your password in it.
   This is `DATABASE_URL`. (Do not use the "Transaction pooler" port 6543: the worker needs session features.)
4. Project Settings → **JWT Keys**: if you see a "Legacy JWT secret", copy it as `SUPABASE_JWT_SECRET`.
   If the project uses the new signing keys, leave it empty: the server reads the public keys automatically.
5. Authentication → Providers: turn on **Email** (magic link). Optional: **Google** (needs a Google OAuth client).
   Authentication → URL configuration: Site URL = `https://app.<yourdomain>`, add `https://app.<yourdomain>/login` to redirect URLs.
   Authentication → SMTP: add a real email sender (Supabase's built-in sender is only for testing).
6. Create the tables: on your PC, in the `server` folder:
   ```
   set DATABASE_URL=postgresql://postgres.xxxx:PASSWORD@aws-0-us-east-1.pooler.supabase.com:5432/postgres
   npm run migrate
   ```
   It prints `migration applied: 0001_init.sql` and `0002_worker.sql`. (Run it again after every update; it only applies new files.)
   Do NOT also paste the SQL files in the SQL editor: use one way only.

### 2. Anthropic (AI)
console.anthropic.com → API keys → create a key → `ANTHROPIC_API_KEY`. Set a monthly spend limit there.

### 3. Paddle (payments) — start in the **sandbox**
1. sandbox-vendors.paddle.com → Catalog → Products: create "Snidget Basic" and "Snidget Pro" with monthly prices in USD.
   Copy the price ids (`pri_...`) → `PADDLE_PRICE_IDS_BASIC`, `PADDLE_PRICE_IDS_PRO` (several ids comma separated, e.g. monthly,yearly).
2. Developer tools → Authentication: create an **API key** (`PADDLE_API_KEY`) and a **client-side token** (`PADDLE_CLIENT_TOKEN`).
3. Developer tools → Notifications → New destination: URL `https://app.<yourdomain>/webhooks/paddle`, events:
   `subscription.*` (created, updated, activated, canceled, past_due, paused, resumed, trialing),
   `transaction.completed`, `transaction.paid`, `adjustment.created`, `adjustment.updated`. Copy its **secret key** → `PADDLE_WEBHOOK_SECRET`.
4. Checkout settings → default payment link: `https://app.<yourdomain>/app`. Add your domain to approved domains.
5. Going live later: repeat in the live dashboard (all ids and keys are different), set `PADDLE_ENV=production`.
   The server refuses to start if live and sandbox keys are mixed.

### 4. Fly.io (the server)
1. Install flyctl (fly.io/docs/flyctl/install), then `fly auth signup` (or login).
2. In the **repository root** folder (not in `server`):
   ```
   fly launch --config server/fly.toml --dockerfile server/Dockerfile --no-deploy
   ```
   Accept the app name or choose one; region `iad`.
3. Set the secrets (one line, values from steps 1-3; see `server/.env.example` for every option):
   ```
   fly secrets set --config server/fly.toml APP_URL=https://app.<yourdomain> SESSION_SECRET=<random> DATABASE_URL=<...> SUPABASE_URL=<...> SUPABASE_ANON_KEY=<...> SUPABASE_SERVICE_ROLE_KEY=<...> SUPABASE_JWT_SECRET=<...> ANTHROPIC_API_KEY=<...> PADDLE_API_KEY=<...> PADDLE_CLIENT_TOKEN=<...> PADDLE_WEBHOOK_SECRET=<...> PADDLE_PRICE_IDS_BASIC=<...> PADDLE_PRICE_IDS_PRO=<...>
   ```
   Random secret: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
4. Deploy: `fly deploy . --config server/fly.toml`
5. Domain: `fly certs add app.<yourdomain> --config server/fly.toml`, then add the DNS records it shows at your domain seller.
6. Check: open `https://app.<yourdomain>/health` → `{"ok":true,...}`. Then `/login`, sign up, upload a CV, Run now.
   Logs: `fly logs --config server/fly.toml`.

### 5. Gmail drafts (later)
Needs Google verification of the `gmail.compose` scope (weeks, plus a yearly security assessment; see
`research_notes/night/server-plan.md` section 4). Until then keep `GMAIL_ENABLED=false`. When ready: Google Cloud →
OAuth client type **Web application**, redirect URI `https://app.<yourdomain>/gmail/callback`, then set
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GMAIL_TOKEN_KEY` (32 random bytes, base64), `GMAIL_ENABLED=true`,
and when you trust it `GMAIL_SEND_ENABLED=true` (drafts for Basic/Pro, sending only for Pro, capped per day).

---------------------------------------------------------------------------------------------------
## C. Environment variables
Every variable with an explanation is in **`server/.env.example`**. Required in production:
`APP_URL, SESSION_SECRET, DATABASE_URL, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY`
(+ `SUPABASE_JWT_SECRET` for legacy projects, + the `PADDLE_*` ones to sell). The server lists anything missing and stops.

---------------------------------------------------------------------------------------------------
## D. For developers
- `npm test` — 55 tests on a real Postgres engine (PGlite through a Postgres socket, the same `pg` driver as production).
- `npm run check` — type check (`npx tsc --noEmit` at the root checks the local app).
- Commands: `node src/main.ts all | api | worker | migrate | fetch | fetch-once | tick-once | preview`.
- Size tools: `node scripts/measure-db-size.ts <sqlite copy> <empty dir>` (real jobs → MB per row),
  `node scripts/simulate-steady-state.ts <sqlite copy> <empty dir> [jobs] [users] [aiPerDay]` (whole database at N users).
- Backups: `src/backup.ts`, restore with `scripts/restore-backup.ts`. Clean-up and the size guard: `src/maintenance.ts`. Spend and email caps: `src/budget.ts`.
- Code map: `src/http.ts` (API, contract in `research_notes/night/api-contract.md`), `src/worker.ts` (daily flow),
  `src/ai.ts` (pooled Message Batches, resume, no double paying), `src/paddle.ts` (webhooks), `src/gmail-web.ts`,
  `src/jwt.ts`, `src/repo.ts` (SQL), `src/mappers.ts` (rows ↔ the local app's Profile/Settings), `supabase/migrations/0002_worker.sql`.
- Design notes and open questions: `research_notes/night/backend.md`.
