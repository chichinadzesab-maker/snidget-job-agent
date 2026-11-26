# Analytics and uptime watch

Built 2026-11-26. Code: `server/src/analytics.ts`, `server/src/analytics-report.ts`, `src/ui/a.js`, migrations `0013_analytics.sql` and `0014_uptime.sql`.

## 1. Research notes (short)

Privacy-friendly analytics (Plausible, Fathom, Umami) all work the same way, and so does ours:

- No cookies, no local storage, no device ID. Nothing is stored on the visitor's computer.
- A "unique visitor" is a hash of IP address + browser string + a random salt that changes every day. The salt is deleted, so a visitor cannot be followed from one day to the next and the IP cannot be recovered. The IP address itself is never written down.
- No personal data in the events (page, referrer domain, device type, country), so no consent banner is needed. In the US (CCPA/CPRA, CalOPPA) the duty is honest disclosure: say in the privacy policy what is counted and how long it is kept, and honor "Do Not Track" / Global Privacy Control signals (we simply do not count those visitors). Done in `site/privacy.html`, section 10. (Not legal advice; EU/UK ePrivacy rules are looser than people think for cookie-free first-party counting but vary by country. If we market in the EU, re-check.)
- Country: Render sits behind Cloudflare, which normally adds `CF-IPCountry`. We read that header if it is present and store `null` otherwise. **Not verified on Render yet**: after deploy, look at `select country, count(*) from analytics_events group by 1`; if it is all null, the header is not forwarded and country stays empty (nothing breaks).

Funnel events that matter for a SaaS like this (what we count):

| Step | Event | Where it comes from |
|---|---|---|
| Visit | `pageview` | browser script |
| Interest | `try_it_used`, `cta_clicked`, `pricing_viewed`, `login_viewed` | browser script |
| Sign-up | `signed_up` | server (first sign-in of a new account) |
| Activation | `cv_uploaded`, `cv_not_a_cv`, `onboarding_done` | server |
| First value | `search_started`, `search_finished` (with number of fits) | server |
| Real use | `job_applied` (marked applied, or sent/drafted by the agent) | server |
| Money | `plan_checkout_opened`, `plan_upgraded`, `plan_canceled` | server (checkout + Paddle webhook) |

Browser events are allow-listed; the server-only events cannot be sent from the browser (they answer 400).

## 2. How it works

- `POST /api/e` (no login): allow-listed names, body at most 2 KB, query strings and odd paths removed, props limited to 5 short keys, rate limit 60/min per visitor and 180/min per IP, bots (user-agent) and DNT/GPC requests dropped silently (204), foreign `Origin` refused.
- Table `public.analytics_events` (RLS on, no grants for browser roles). `user_id` is only set on signed-in product events and has no foreign key. Deleting an account sets it to null (`anonymiseUser` in `deleteAccount`), the counts stay.
- Retention: 13 months, deleted by the daily cleanup (`purgeAnalytics`, called from `cleanupLogs`).
- "Visitors" are counted once per visitor per day and summed over the period (a returning visitor on two days counts twice; that is the price of not tracking people).
- Owner page: `https://snidget.online/admin/stats?days=7|30|90`. Only for signed-in (cookie session) emails listed in the Render env var `ADMIN_EMAILS` (comma separated). Everybody else gets the normal 404.
- Lead report (plain English, read-only):
  `cd server && DATABASE_URL=<supabase connection string> node scripts/analytics-report.ts 7`  (days: 1, 7, 14, 30, 90, 365)

### Sample output (fixture data)

```
Snidget, 7 days (2026-11-19 to 2026-11-26)
================================================

20 visitors looked at 20 pages. (A visitor is counted once per day; nobody is tracked across days.)

What I would look at first:
  - Most visitors came from newsletter (8 of 20).
  - Biggest drop: 10 people reached "Clicked "Try it free"" but only 4 went on to "Signed up" (60% left). That is the first place to improve.
  - 2 files uploaded as a CV were not CVs. The upload page may need clearer wording.

The journey (how many people got to each step):
     20  Visited the website
     10  Clicked "Try it free"  (50% of the step before, 50% left)
      4  Signed up  (40% of the step before, 60% left)
      2  Uploaded a CV  (50% of the step before, 50% left)
      2  Started a first search  (100% of the step before, 0% left)
      1  Applied to a job  (50% of the step before, 50% left)
      1  Paid  (100% of the step before, 0% left)
...
```

## 3. Turning it on (steps for the lead)

1. Merge/deploy the code (the tracking script `/app/ui/a.js` is already included on the site pages, the login page and the app).
2. Apply migration 0013 to production (creates the tables). Via the Management API (token in `secrets/deploy-keys.txt`, never print it) or `cd server && DATABASE_URL=... node ... main.ts migrate` as in docs/RUNBOOK.md.
3. On Render add env var `ADMIN_EMAILS=hello@snidget.online` (the email the owner signs in with). Redeploy.
4. Check: open the website, then `node scripts/analytics-report.ts 1` shows 1 visitor. (Your own visits count unless your browser sends Do Not Track.)
5. At the start of weekly sessions run the report and write the owner a short summary plus 2 or 3 improvement ideas: look at "Biggest drop" first, then sources (which channel brings people who sign up), devices (phone share), and `cv_not_a_cv`.

## 4. Uptime watch with self-heal (migration 0014)

What runs, inside Supabase (independent from Render): `pg_cron` job `snidget-uptime`, every 10 minutes, calls `private.uptime_tick()`.

1. GET `https://snidget.online/health` through pg_net. (Side benefit: this ping every 10 minutes keeps the free Render server awake, so visitors do not wait for a cold start.)
2. 2 failed checks in a row start an **incident** and call the Render **deploy hook once** (this redeploys/restarts the service). A missing hook is skipped and noted.
3. Still failing 15 minutes after the restart: **one** alert email to hello@snidget.online (Resend) and **one** GitHub issue "Snidget is down" in `chichinadzesab-maker/snidget` with the timeline (first failure, restart time and Render's answer, last checks with status codes/errors). If the restart was not possible (no hook), the alert goes out right away.
4. First good check afterwards: the incident is closed. If an alert had gone out: "Snidget is back up" email, a comment on the issue and the issue is closed (GraphQL, because pg_net cannot send PATCH). If the restart alone fixed it, nothing is sent; it is only in the table.
5. History: `select * from private.incidents order by id desc limit 10;` and `select * from private.uptime_checks order by ts desc limit 20;`. **The lead should read incidents at the start of every session** and tell the owner about anything new (and fix the cause).

### Steps to enable (the lead does these; nothing was applied or created)

1. Render dashboard, service, Settings, **Deploy Hook**: copy the URL.
2. Put three secrets in Supabase Vault (SQL editor or Management API `/database/query`; do not echo the values):
   ```sql
   select vault.create_secret('<Render deploy hook URL>', 'render_deploy_hook');
   select vault.create_secret('<Resend API key, same as RESEND_API_KEY on Render>', 'resend_alert_key');
   ```
   `github_dispatch_token` already exists. To get the issue, that token needs **Issues: read and write** on the repo (fine-grained token settings). Without it GitHub answers 403; this is recorded in `incidents.issue_note` and the email still goes out.
   (Re-creating a secret: `select vault.update_secret(id, '<new>')` or delete the old one first.)
3. Apply `supabase/migrations/0014_uptime.sql` to production (it also creates the pg_cron job). It needs pg_cron, pg_net and vault, which the project already uses for migration 0010.
4. Test: wait 10 minutes, then `select * from private.uptime_checks order by ts desc limit 3;` should show `ok = true, status = 200`.
5. To test the alert chain safely, temporarily change nothing in production: the logic is covered by `server/test/analytics.test.ts` (stand-in for pg_net).

Notes: the Render deploy hook redeploys the latest commit (a few minutes). If a bad deploy is the cause of the outage, a redeploy will not help; then the alert after 15 minutes is what reaches the lead and owner. The Resend sender `hello@snidget.online` must stay a verified sender.
