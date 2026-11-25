# Job Agent

Finds remote jobs that fit a CV, checks they are open to the user's country, prepares applications
(Gmail drafts while testing), and sends a daily report. Built to grow into a product.

## Easiest: the control panel

Double-click **Job Agent** on the desktop (or `Start Job Agent.cmd` in this folder, or `npm start`).
It opens http://localhost:4317 with forms for profile, CV, settings, Gmail, daily schedule, a
"Find jobs now" button and the jobs list. Keep the black window open while using it.

## Command line

```
npm run daily            # full run: fetch → filter → AI match → applications → report
npm run agent -- run --open   # same, and open the report in the browser
npm run agent -- stats
```

Reports: `reports/latest.html`. Data: `data/job-agent.db` (SQLite).

## How it works

| Step | What | Cost |
|---|---|---|
| 1. Fetch | ~700 job sites (`src/sources/`): 40+ job boards (remote, tech, country, research, freelance; RSS + public APIs) and 650+ company career sites on 11 hiring systems (Greenhouse, Lever, Ashby, SmartRecruiters, Recruitee, Teamtailor, Personio, BambooHR, Rippling, Breezy, Workable; list in `src/sources/company-list.ts`). 8 more aggregators (Adzuna, Jooble, …) switch on with a free key (`src/sources/keyed.ts`) | free |
| 2. Pre-filter | Work type (remote/hybrid/office) + countries from the profile, keyword score (`src/pipeline/eligibility.ts`, `prefilter.ts`) | free |
| 3. AI match | Top candidates, 10 per AI call; score, eligibility, scam risk (`src/pipeline/match.ts`) | Claude Pro plan (personal) |
| 4. Apply | Finds the apply route: email / public form / account / link (`resolve.ts`). Email jobs → Gmail draft with CV attached | free |
| 5. Report | HTML report + email to yourself | free |

Jobs are evaluated once per user; unevaluated good candidates carry over to the next run.

## Setup

1. **Profile**: upload your CV (PDF) in *My profile*. The fields fill themselves in from the CV
   (anything not in the CV stays empty); edit and save any time.
2. **AI** (`settings.json` → `llm.provider`):
   - `anthropic` (default, for the product): **Claude Haiku 5.5**, $0.10 / $0.50 per million tokens. Key in
     Settings (saved to `secrets/anthropic-key.txt`) or `ANTHROPIC_API_KEY`. A run of ~400 jobs costs about $0.04.
   - `claude-cli`: the Claude Code on this PC and its plan. Personal testing only.
   - `gemini`: Google AI Studio key in `secrets/gemini-key.txt` or `GEMINI_API_KEY`.
3. **Applications** (Settings): *show in the app* (default, no Gmail) · *Gmail drafts, I press Send* · *send automatically*.
4. **Gmail (optional)**: users just press **Connect Gmail** and Allow. The app owner sets up the app's Google
   sign-in once (see below).
5. **Daily schedule** (optional): Gmail & schedule tab, or `powershell -ExecutionPolicy Bypass -File scriptsschedule-daily.ps1 -Time 10:00`

### Gmail sign-in for the app (app owner, one time)

1. Google Cloud project → enable **Gmail API**.
2. Google Auth Platform → Branding (app name, support email) → Audience **External** → **Publish app** (In production).
   In "Testing" mode sign-ins expire after 7 days and only listed test users can connect.
3. Clients → Create → **Desktop app** → download JSON → choose it in the app (Gmail & schedule → App owner setup),
   or save it as `secrets/google-oauth-client.json`.
4. Before selling: Google verification. The app uses `gmail.compose` (drafts + send), a *restricted* scope →
   verification + yearly security assessment (CASA). Until verified: "unverified app" warning and max 100 users.
   Cheaper path: offer only "send" + in-app review and request `gmail.send` (a *sensitive* scope: verification, no CASA).

## Settings

- `applyMode`: `show` | `draft` | `send`.
- `bold`: on = only real blockers (licence, language, country, scam) stop a job; seniority/degree never do.
- `limits.minScore`: AI score needed to prepare an application (0–100).
- `limits.maxCandidatesPerRun`: how many jobs the AI checks per run.
- `llm.batch`: `true` (Claude API only) sends all AI checks as one Message Batch: 50% cheaper but results take minutes to ~1 hour; default `false`.
- `sources`: a site is searched unless set to `false` here.

## Towards a product (notes)

- Multi-user ready: all results are keyed by profile id.
- Same core can be exposed as an **MCP server** (agent inside Claude / ChatGPT) or a web API.
- AI cost: matching uses Claude Haiku 5.5 with the rules + profile cached; the Message Batches API would halve it again for scheduled runs.
- Feed terms: Remotive forbids commercial reuse without its paid API; Remote OK and Jobicy require credit + link back
  (each source file states its terms).
- Gmail `gmail.compose` is a restricted scope: a public product needs Google verification, or send from the
  product's own email domain with the user as Reply-To.
- Roadmap: Georgian boards (hr.ge, jobs.ge, rivo.ge, often "send CV by email"), public form filling
  (Greenhouse/Lever), reading recruiter replies.
