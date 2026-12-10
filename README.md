# Snidget: an AI job agent that reads 2,700 job sites so you don't have to

**Live at [snidget.online](https://snidget.online)**

Upload a CV once. Every morning Snidget has already gone through every new listing on ~2,700 job boards and company career pages. It throws out the ones you legally can't take (wrong country, a licence you don't hold, a language you don't speak), flags the scams, and shows you the few that fit, each with a sentence on *why* it fits. If the job takes applications by email, the application is already drafted in your Gmail.

It started as a script I ran for myself. It is now a multi-user product with paid plans, designed to run on **$0 a month** of infrastructure until paying users arrive.

TypeScript on Node 24 · Supabase (Postgres, Auth, Storage, RLS) · Claude Haiku (Message Batches) · Paddle / PayPal / Dodo billing · GitHub Actions as the job scheduler · Render

## How a day works

```
 GitHub Actions (daily)          GitHub Actions (hourly)                 Render (API, sleeps when idle)
 ┌──────────────────────┐        ┌───────────────────────────────┐       ┌──────────────────────────┐
 │ fetch ~2,700 sources │──────▶ │ per user:                     │ ────▶ │ app, login, CV upload,    │
 │ dedupe, store small  │ jobs   │  eligibility (country, remote)│ match │ billing webhooks,         │
 │ (~1.4 KB per job)    │        │  keyword pre-filter (free)    │       │ Gmail connect             │
 └──────────────────────┘        │  AI match in batches (paid)   │       └──────────────────────────┘
                                 │  resolve apply route, draft   │
                                 └───────────────────────────────┘
```

- **Sources** ([`src/sources/`](src/sources)): 40+ boards via public APIs and RSS (remote, tech, research, government, freelance and Georgian boards), plus 650+ companies across 11 applicant-tracking systems (Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Personio…). Each source file states that feed's terms of use.
- **The cheap filters run first.** Eligibility (work type, allowed countries) and a keyword score are free. Only the top candidates reach the model, 10 jobs per call, with the rules and the profile in a cached prompt prefix. A day of ~400 candidate jobs costs about **$0.04** per user. Scheduled runs go through the Message Batches API at half price.
- **The model's verdict is constrained.** The match returns a zod-validated object: score, eligibility, **scam risk**, reasons. "Apply" requires a score ≥ 60, eligibility not "no" *and* scam risk "low". The prompt spells out what counts as a real blocker (a legally required licence, a language you don't speak). Seniority and degree requirements are deliberately *not* blockers, because people self-reject from jobs they would get.
- **Finding the apply route** ([`src/pipeline/resolve.ts`](src/pipeline/resolve.ts)): email, public ATS form, account-required or plain link. Email jobs become Gmail drafts with the CV attached.

## Running a SaaS on free tiers, on purpose

Every free tier has a limit that will eventually bite, so the code is built around each one ([`server/README.md`](server/README.md) has the full table):

| Limit | What the code does |
|---|---|
| Supabase 500 MB | Jobs stored compactly, a daily purge, and a `DB_BUDGET_MB` guard. Measured: 100 users × a month of history = **296 MB** (it was ~5 GB before the redesign). |
| Render sleeps after 15 min | The API does no background work. Fetching and matching run as GitHub Actions. Paddle retries webhooks and each event is applied once by id, so a sleeping server never loses a payment. |
| Resend 100 emails a day | Sign-in emails get priority. Digests stop at a cap and resume the next day. |
| AI spend | A monthly budget. When it's reached, matching pauses and users see "taking a short break" instead of an error. |

## Security and money

- **Gmail refresh tokens are encrypted** with AES-256-GCM, using the user id as associated data, so a token can't be moved to another row. A stored key version allows key rotation ([`server/src/crypto.ts`](server/src/crypto.ts)).
- **Row-level security on every table** ([`supabase/migrations/`](supabase/migrations)). The browser key is read-only, and the sign-up trigger function can't be called over the REST API.
- **Billing behind one interface** ([`server/src/billing/`](server/src/billing)) with Paddle, PayPal and Dodo adapters. Webhook signatures are verified, events are idempotent, and failed renewals, plan switches and cancellations each have their own tests.
- **Link safety at ingestion** ([`src/linksafety.ts`](src/linksafety.ts)): conservative rules for scam patterns and lookalike domains (Unicode domains are decoded), with an optional Google Web Risk lookup on the server.

## Tests

32 server test files (`node --test`): billing per provider, free-tier limits, plan limits, an end-to-end user journey, security, Gemini fallback, a **chaos suite** written from a chaos-test plan (known failures stay in as `todo` tests until they are fixed), and **search relevance**: 25 real queries from the landing page, each with titles a person would call a match and the wrong titles the live site once returned ("nurse" must not find *Nursery Manager*). They run in CI on every push.

```bash
cd server && npm install && npm test
```

## Try it locally (no accounts needed)

```bash
cd server
npm install
npm run preview        # http://localhost:4318: magic-link login shown on screen, fake checkout, mock AI
```

The preview refuses to start if it detects production settings, and it only listens on 127.0.0.1.

The original single-user desktop agent, with a CLI, a local control panel and Gmail drafts, still lives in [`src/`](src) and is documented in [`docs/LOCAL-AGENT.md`](docs/LOCAL-AGENT.md).

## Repository map

```
src/            local agent: sources, pipeline (eligibility → prefilter → match → resolve → apply), CLI, local UI
server/         hosted multi-user version: API, worker, billing, email, analytics, backups, tests
supabase/       SQL migrations (schema, RLS, worker, email, free-tier changes)
site/           landing page and legal pages
docs/           runbook, incident response, data retention, payments, launch checklist
design/         brand exploration and landing-page motion studies
video/          the product video, generated from code
.github/        daily fetch, hourly worker, tests
```
