# Thumbs up/down, job badges, weekly progress

These are three features the owner approved in November 2026. This note covers what each one does, where the code lives, and why it is built this way.

## 1. Thumbs up / down: Snidget learns your taste

- **What the user sees:** two quiet thumb buttons on every job card.
  - Thumbs up shows a toast: "Noted. More like this."
  - Thumbs down shows "Got it. Fewer of these." and an optional one-tap reason row: Not my level / Wrong field / Location / Company / Skip.
  - Tapping the same thumb again takes the vote back.
  - A thumbs down does **not** hide the job. Hide stays a separate, explicit action.
- **Storage:** table `match_feedback`, added by `supabase/migrations/0012_match_feedback.sql`.
  - One row per user and job. Each row copies the job's title, company and location, so the user's taste survives the cleanup of old jobs.
  - The browser can only read its own rows (RLS); every write goes through the server.
  - Rows cascade when the account is deleted (checked in `server/test/security.test.ts`) and are included in the data export.
  - Votes are rate-limited to 600 an hour.
- **How the votes are used.** Both uses are free or cheap, and both live in `src/pipeline/taste.ts`:
  - **AI prompt:** up to 10 recent examples (5 liked, 5 disliked, with the reason) go at the end of the system prompt, about 150 tokens. The titles are JSON-quoted as data, and quotes and newlines are stripped, so a posting can't inject instructions. The prompt tells the AI to nudge scores by about 10 points at most, and never to change eligibility, scam risk or real blockers. With no feedback, the prompt is byte-for-byte the old one.
  - **Free prefilter:** the keyword score moves by -5 to +5.
    - Liked title words and liked companies add points.
    - "Not my level" lowers jobs with the same seniority words.
    - "Wrong field" lowers jobs with the same title words.
    - "Company" lowers that company; "Location" lowers that location.
    - A thumbs down with no reason has a light effect.
    - The nudge only **re-orders** jobs. A job the keyword rules kept is never dropped: its score is clamped to at least 1. The tests check this with a user who dislikes everything.
- **Server code:** `server/src/feedback.ts` holds the routes (`POST /api/jobs/feedback`, `GET /api/progress`), `loadTaste` for the worker, and `jobExtras` for `/api/jobs`. `http.ts` has one dispatch line plus the job fields, and `worker.ts` passes the taste to `prefilter()` and `matchSystemPrompt()`.

## 2. Badges on job cards

`src/pipeline/badges.ts` works out the badges with plain text rules (no AI cost). Each card shows at most 3, most valuable first:

| Badge | Rule |
|---|---|
| **Salary** (`$90k–120k`) | Taken from the salary field, or from a description sentence that has pay words in it. Funding, revenue and "competitive salary" never count. |
| **Visa sponsor** | Only an offer ("we offer / will sponsor / sponsorship available"). Any sentence about visas that contains a negation (no, not, can't, unable, without…) cancels the badge for the whole posting. "Will you require sponsorship?" is not an offer. |
| **Remote anywhere** | A remote job that says worldwide / anywhere / any country, with no region limit. Jobs limited to a region show a plain tag instead, e.g. "Remote · US only". "US" must be in capitals, so "join us" doesn't count. |
| **Fresh** | Posted in the last 24 hours. |
| **Easy apply** | The job takes applications by email. This replaces the "Apply by email" tag, and the email address is in the badge's description. |
| **Fit 90+** | AI match score of 90 or more. It is the lowest priority, because the score ring already shows it. |

The tricky cases are tested in `server/test/feedback.test.ts`. Design notes:

- Every badge has a hairline border, small caps text and a 1.6-stroke line icon.
- Only the **first** badge gets the champagne "metal" edge with a still sheen: no glow, no motion.
- Each badge has a screen-reader description and a tooltip.
- In forced-colors (high contrast) mode, badges fall back to a plain outline.
- The styles sit in a marked section at the end of `src/ui/app.css`. The only new values are three `--lux-*` colors, set for both dark and light themes.

## 3. Gentle weekly progress on Home

- **What it shows:** "3 applications this week, nice." Two or more weeks in a row add a small "N weeks in a row" pill. Eight quiet bars show the last 8 weeks.
- **What counts as an application:** the first time a job is marked "I applied", or an application email that was sent.
  - Weeks run Monday to Sunday in the user's time zone.
  - The new column `marks.applied_at` is set once by a trigger. Stage changes such as applied → interviewing keep the first date.
- **Never guilt:**
  - The card stays hidden until the first application.
  - A week with no applications yet says "New week, clean slate." The streak there means the weeks up to last week, and it is never "lost".
  - No warnings, no notifications.
  - At 10 or more applications: "Rest counts too."

## Research behind it

- **Two-way thumbs beat stars.** In tests, Netflix saw about 200% more ratings after moving from stars to thumbs. Thumbs feed a personal "% match", and a thumbs down removes a title from suggestions. We use it the same way: a simple signal that shapes ranking. ([Netflix](https://about.netflix.com/en/news/goodbye-stars-hello-thumbs), [TechCrunch](https://techcrunch.com/?p=1473048))
- **Optional reasons after a negative vote.** We copied the pattern of LinkedIn's and YouTube's "Not interested → tell us why": the reason is one tap and can be skipped, so the main action stays effortless.
- **Badges.** Design systems agree on these rules:
  - Status badges are not interactive and must not look clickable.
  - Avoid overloading a card with chips; give badges clear, specific names.

  That is why we cap at 3, put the most valuable first, and give only one badge visual weight. ([Smart Interface Design Patterns](https://smart-interface-design-patterns.com/articles/badges-chips-tags-pills/), [Coloplast tags](https://designsystem.coloplast.com/latest/build/components/tag/usage-and-guidelines-9FIcyMVR), [DXC Halstack chip](https://developer.assure.dxc.com/halstack/16/components/chip/))
- **Streaks without guilt.** Streaks work through loss aversion, which is exactly what stressed job seekers don't need. We followed the healthier patterns:
  - A low bar: one application a week, not a day.
  - Recovery instead of punishment: the streak is still shown while the new week has nothing yet.
  - Celebrate what was done, not the break (the peak-end rule).
  - No pushy prompts.

  ([Smashing Magazine, 2026](https://smashingmagazine.com/2026/02/designing-streak-system-ux-psychology/), [Duolingo](https://blog.duolingo.com/how-duolingo-streak-builds-habit), [UX Collective](https://uxdesign.cc/3-reframing-streaks-on-duolingo-5-ideas-for-a-more-healthy-and-flexible-approach-to-language-8fd89545771e))

## Not in the local app (yet)

The local app (`src/ui/server.ts`) shows the badges. It has no thumbs or weekly card, because it sends no `vote` field and has no `/api/progress`.
