# Snidget runbook

Internal. Private repo. Never write secret VALUES in this file, only names. Verified against the repo on 2026-11-26; items marked (check) depend on dashboard settings that cannot be seen from the code.

## 1. How production is wired

| Part | Where | Notes |
|---|---|---|
| Web app + site | **Render** web service `snidget-api` (`render.yaml`, free plan, Virginia) | Serves `site/` at `/`, app at `/app`, API at `/api`, webhooks at `/webhooks/paddle`. Sleeps after 15 min idle (about 1 min to wake). Health check: `/health`. Start: `node src/main.ts all` with `WORKER_MODE=external`. Auto-deploy from `main`, set to "after CI checks pass" (check). |
| Scheduled work | **GitHub Actions** (private repo) | `daily-fetch.yml` (10:07 UTC: download all job sites, clean-up), `hourly-tick.yml` (minute 17: queue/prepare runs, AI batches, daily emails, weekly backup), `test.yml` (tests on push/PR). Dependabot in `.github/dependabot.yml`. |
| Database, login, CV files, backups | **Supabase** (us-east-1) | Migrations in `supabase/migrations`, applied with `cd server && npm run migrate` (needs `DATABASE_URL`). Storage buckets: CVs (private), `backups` (private). |
| DNS | **Cloudflare**, DNS only (grey cloud, no proxy) | `snidget.online` points to Render; Resend DNS records also live here. |
| Email | **Resend** (free: 100/day, 3000/month) | Domain verified via DNS. Supabase Auth SMTP also uses Resend (check). |
| Payments | **Paddle** (Merchant of Record) | Sandbox until live. Webhook: `https://snidget.online/webhooks/paddle`. |
| AI | Anthropic (launch) or Google Gemini (testing only) | Selected by `AI_PROVIDER`. |

### Environment variable names

Same value on Render and in GitHub Actions where listed in both.

- Core: `NODE_ENV`, `NODE_VERSION`, `WORKER_MODE`, `APP_URL` (https://snidget.online), `REDIRECT_OTHER_HOSTS`, `SESSION_SECRET` (must be identical on Render and GitHub: it signs unsubscribe links and sessions), `PORT`.
- Database/Supabase: `DATABASE_URL` (Session pooler, port 5432), `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_JWT_SECRET` (only with legacy JWT secret).
- AI: `AI_PROVIDER`, `AI_MODEL`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `MONTHLY_AI_BUDGET_USD`.
- Email: `RESEND_API_KEY`, `EMAIL_FROM`, `MAIL_POSTAL_ADDRESS`, `EMAIL_DAILY_CAP`.
- Paddle: `PADDLE_ENV`, `PADDLE_API_KEY`, `PADDLE_CLIENT_TOKEN`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_PRICE_IDS_BASIC` (shown as Pro), `PADDLE_PRICE_IDS_PRO` (shown as Max).
- Gmail (off for now): `GMAIL_ENABLED`, `GMAIL_SEND_ENABLED`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GMAIL_TOKEN_KEY`, `GMAIL_TOKEN_KEY_VERSION`, `GMAIL_TOKEN_KEYS_OLD`.
- Optional: `GITHUB_REPO`, `GITHUB_DISPATCH_TOKEN` ("Run now" starts the worker at once), `DB_BUDGET_MB`, `BACKUP_EVERY_DAYS`.
- Full list with defaults: `server/.env.example`, `server/src/config.ts`.

Internal plan ids vs names: `basic` = Pro ($17.99), `pro` = Max ($34.99) (migration 0018).

## 2. Deploy

1. Push to `main`. GitHub `test` workflow runs; Render deploys after it passes (check the setting).
2. New migration files: run `cd server && DATABASE_URL=... npm run migrate` BEFORE or right after the deploy (it only applies new files). Never paste SQL by hand in addition.
3. Check `https://snidget.online/health` returns `{"ok":true}`, then sign in once.
4. Worker code runs from the repo in GitHub Actions: it updates with the push, no separate deploy.

## 3. Roll back

- **Code on Render:** Render dashboard, service, Events (or Deploys), find the last good deploy, "Rollback". Then turn auto-deploy off until fixed, or revert the commit on `main` (`git revert <sha>` and push).
- **Worker:** `git revert` and push; the next hourly run uses it. Disable a workflow in the Actions tab to stop it.
- **Database:** migrations are forward only. Fix with a new migration. For data loss use section 6.

## 4. Rotate keys

After any rotation, redeploy or restart Render, and re-run a workflow by hand to check. Rotate immediately if a key may have leaked (see INCIDENT-RESPONSE.md).

| Key | How |
|---|---|
| `SESSION_SECRET` | Generate new: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. Set on Render AND GitHub secrets. Effect: everyone is signed out, old unsubscribe links stop working. |
| `DATABASE_URL` | Supabase, Database settings, reset database password. Update the connection string on Render and GitHub. |
| `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `SUPABASE_JWT_SECRET` | Supabase, project settings, API keys / JWT keys: create new, update Render and GitHub, then revoke old. |
| `ANTHROPIC_API_KEY` | console.anthropic.com, create a new key, update Render and GitHub, delete the old one. |
| `GEMINI_API_KEY` | Google AI Studio, new key, same steps. |
| `RESEND_API_KEY` | Resend, API keys, create new, update Render, GitHub (and Supabase SMTP password if it uses the same key), delete old. |
| `PADDLE_API_KEY`, `PADDLE_CLIENT_TOKEN` | Paddle, Developer tools, Authentication: new key, update Render, revoke old. |
| `PADDLE_WEBHOOK_SECRET` | Paddle notification destination: the variable accepts several comma separated secrets, so add the new one, rotate in Paddle, then remove the old one. |
| `GMAIL_TOKEN_KEY` | Put the old key into `GMAIL_TOKEN_KEYS_OLD`, set the new key and raise `GMAIL_TOKEN_KEY_VERSION` (see `server/src/crypto.ts`). |
| `GITHUB_DISPATCH_TOKEN` | GitHub, fine-grained token, repo only, Actions read and write: create new, update Render, delete old. |
| Cloudflare / GitHub / Render / Supabase / Paddle logins | Change password, keep 2FA on, review sessions and members. |

## 5. Switch the AI to Claude

1. Have credit and a monthly spend limit at console.anthropic.com. Create `ANTHROPIC_API_KEY`.
2. Render: set `AI_PROVIDER=anthropic`, clear `AI_MODEL` (default `claude-haiku-5-5`), set `MONTHLY_AI_BUDGET_USD` a little below the Anthropic limit.
3. GitHub Actions: the worker reads the same names. Set `ANTHROPIC_API_KEY` secret and make sure `AI_PROVIDER` is not set to `gemini` there (add it as a repository variable only if it was set before).
4. Do this BEFORE real customers sign up: Gemini free tier must never see real CVs. Privacy page and `ai.html` already name Anthropic as the real-customer provider.
5. Run daily-fetch and hourly-tick by hand and check the log shows Anthropic batches.

## 6. Restore a backup

Weekly gzipped user-data backups are in the private Supabase Storage bucket `backups` (newest 8 kept).

```
cd server
export DATABASE_URL=... SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=...
node scripts/restore-backup.ts list
node scripts/restore-backup.ts latest          # dry run: shows what is inside
node scripts/restore-backup.ts latest --yes    # writes into DATABASE_URL
```

Rows are inserted or overwritten by primary key; nothing is deleted. On a new database run `npm run migrate` first. Jobs come back with the next daily fetch. Auth users (Supabase `auth.users`) are not in the backup: if the whole project is lost, users must sign in again by email (new accounts), so also use Supabase's own project backups if you are on a paid plan. Take a backup copy of the current state first if the database still works.

## 7. When something breaks

**Site is down**
1. Open `https://snidget.online/health`. If it takes up to a minute, Render is just waking up.
2. Render dashboard: service status, Logs, last deploy. Failed deploy: Rollback (section 3).
3. Check Render status page, then Cloudflare DNS (records exist, DNS only), then the domain and certificate in Render, Custom Domains.
4. Supabase paused? Free projects pause after 7 days of no activity (the hourly job normally prevents it). Restore from the Supabase dashboard.
5. Visit `https://snidget.onrender.com/health` (old host) to tell Render problems from DNS problems.

**Daily matching or emails not happening**
1. GitHub, Actions: did `daily-fetch` and `hourly-tick` run and pass? Re-run by hand ("Run workflow"). Exit code 2 means the time limit was reached and the next run continues.
2. GitHub may disable scheduled workflows after 60 days without repo activity; re-enable them.
3. Check Actions minutes in GitHub billing.

**Emails fail (sign-in links, daily email)**
1. Resend dashboard: logs, domain still verified, daily (100) or monthly (3000) limit reached. The app stops daily mails at `EMAIL_DAILY_CAP` and keeps a reserve for sign-in links.
2. Is `RESEND_API_KEY` valid and `EMAIL_FROM` on the verified domain? Cloudflare DNS records for Resend still present?
3. In the database, `public.email_log` shows status and error per message (kept 40 days).
4. Tell users to check spam; unsubscribe and sign-in links are signed with `SESSION_SECRET` (changed secret breaks old links).

**Payments fail or plan does not change**
1. Paddle dashboard, Developer tools, Notifications: are webhook deliveries to `/webhooks/paddle` succeeding? Failed ones are retried by Paddle; the app applies each event once.
2. Check `PADDLE_WEBHOOK_SECRET` matches the destination, `PADDLE_ENV` matches the keys (the server refuses to start with mixed live and sandbox keys), and price ids match `PADDLE_PRICE_IDS_*`.
3. Table `public.webhook_events` (kept 90 days) shows what arrived.
4. Past-due renewals keep access for `PAST_DUE_GRACE_DAYS` (7) days.
5. Refunds and invoices are handled in Paddle.

**AI says it is "taking a short break"**: `MONTHLY_AI_BUDGET_USD` was reached (matching resumes next month or raise the value), or the AI key/credit is exhausted.

**Database nearly full**: warning "over the budget" in the daily-fetch log (`DB_BUDGET_MB`, 400 of 500 MB on Free). Upgrade Supabase to Pro.

## 8. Contacts and routines

- Owner and only operator: Saba Tchitchinadze, hello@snidget.online.
- Monthly: Supabase database size, GitHub Actions minutes, Resend usage, AI spend.
- Yearly: renew `site/.well-known/security.txt` (its Expires date), review legal pages and `site/subprocessors.html`.
- A lawyer review of Terms, Privacy and Refund pages is still recommended.

## Reliable schedule (Supabase pg_cron → GitHub workflow_dispatch)
GitHub's own `schedule:` trigger is best-effort and skipped most runs on this repo, so since 2026-11-26 the database
triggers the workers (migration `supabase/migrations/0010_cron_dispatch.sql`):
- `snidget-hourly-tick` at minute 17 every hour → `hourly-tick.yml`; `snidget-daily-fetch` at 10:07 UTC → `daily-fetch.yml`.
- Function `private.dispatch_workflow(workflow)` (not reachable from the public API) reads the GitHub token from
  Supabase Vault secret `github_dispatch_token` and calls the GitHub API with pg_net.
- Check: `select jobname, schedule, active from cron.job;` and the last calls: `select status_code, error_msg from net._http_response order by id desc limit 5;` (204 = OK, 401 = token expired).
- Rotate the token (fine-grained, repo snidget only, "Actions: read and write"; it also serves Render's
  `GITHUB_DISPATCH_TOKEN` for the "Run now" button): `select vault.update_secret((select id from vault.secrets where name='github_dispatch_token'), '<new token>');`
  and update `GITHUB_DISPATCH_TOKEN` on Render. Current token expires about 2027-11-29 (created 2026-11-29).
