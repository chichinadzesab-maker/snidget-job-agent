# Landing page audit (live https://snidget.online, 2026-11-27)

Read-only audit of the live landing (site/index.html, site/landing.js, site/landing.css) and the public API
(server/src/public.ts, src/pipeline/keywords.ts). No code, settings or data were changed. Test method: 38 real
`/api/public/try` queries paced at about 18/min, 21 gentle HEAD/GET checks of example links, headless Edge
(puppeteer-core, one browser at a time, closed after each run), axe-core 4.10.2, screenshots in `design/screens/audit-*.png`.

## Summary

| Area | Verdict |
|---|---|
| Relevance of "Send the scout" | About 86% of the 102 examples judged were relevant titles (25 queries "Anywhere": 64.5/75 = 86%; 9 queries with a place: 23/27 = 85%). Worst: graphic designer (0.5/3), marketing manager (1/3), accountant (1.5/3 and 1/3 in New York), UX designer (1.5/3). |
| Location | Must-fix. "Anywhere" (the default) and "Remote" return mostly non-US jobs (Ukraine, India, UK, Malaysia, LATAM) while the product says "US job seekers". |
| Performance | Excellent. 8 requests, about 25 KB over the wire, FCP 0.59 s desktop, no long task on desktop, one 156 ms long task on throttled phone, CLS 0. Two cheap improvements (cache headers, frame cap). |
| Accessibility | Good base (visible focus ring, one h1, lang, labels). 0 axe violations. Issues: live region reads noise, phone loses Sign in and the Pause motion button, no skip link. |
| Visual | Clean at 1440/1280/1024/768/390. Issues: dotted outline boxes cross text on phone, no-WebGL fallback says "Tap one" with no lights, results duplicate their own sentence. |
| Copy / honesty | Prices, quotas, 14-day refund and live numbers match the code and DB. Two soft spots (see section 5). |

---

## Must-fix

### M1. "Anywhere" and "Remote" are not US results (breaks the "for US job seekers" promise)
Evidence (real API, where=Anywhere): of the 75 examples across 25 queries, roughly half are outside the US, many in other
languages or scripts:
- "data analyst": London UK, "віддалено" (Ukrainian), Djinni job with no company or place.
- "software engineer": Dublin Ireland, Noida India, "за кордоном, віддалено".
- "accountant": Paris, Kyiv, Leeds. "customer support": Bangalore, "Asia Only", Sao Paulo. "product manager": Lviv, Gurugram, Singapore.
- where=Remote: "Project Manager - Penang, Malaysia", "Project Manager (LATAM)", "Senior Product Designer - Ho Chi Minh City".
- where=Remote "nurse" returned an on-site job ("Registered Nurse (Surgical Post-Op Triage...) Austin") and one with an empty location,
  so `work_mode = 'remote'` is mis-tagged for some sources.
- Landing meta, JSON-LD and FAQ say "for US job seekers / we start with the USA".
Root cause: `placeCondition` in server/src/public.ts returns `'true'` for `kind: 'any'` and `work_mode = 'remote'` for remote, with no country filter.
Fix (server/src/public.ts):
1. Treat `any` and empty as "United States + remote that is open to the US". Add a country clause for both `any` and `remote`:
   `(j.countries && ARRAY['United States'] or j.location_text ~ '(^|[^A-Za-z])(USA?|United States)($|[^A-Za-z])' or <state regex for any of the 50 state codes/names> or j.location_text ~* '(worldwide|anywhere in the world|north america|americas)')`
   For `remote` also require `j.work_mode = 'remote'` AND the same clause. Keep the existing `country` branch for explicit countries.
2. In site/index.html keep "Anywhere" but relabel it "United States" (first option, selected) and rename the old "United States" option, or add "Worldwide" as an explicit choice that keeps today's behaviour. Add `where=worldwide` to `parseWhere`.
3. Defensive: drop examples whose `location_text` contains no Latin letters (Cyrillic, etc.) from the US-default view.

### M2. Keyword expansion lets wrong titles through (root cause list)
All in src/pipeline/keywords.ts (shared with the real pipeline, so the fixes also help paying users) and titleCondition in server/src/public.ts.
| # | Symptom (live) | Root cause | Fix |
|---|---|---|---|
| a | "marketing manager" returns "Area Manager - Neurovascular ... Distributor **Markets**" | `stem()` turns "marketing" into "market"; the SQL set condition uses prefix-only `\mmarket`, so "Markets" matches; set {market, manager} is any-order | In `titleCondition` end set words with a boundary: `\m${w}(?:s\|es\|ing\|er)?\M`. Add a PROTECTED set (`marketing`, `accounting`, `consulting`) that `stem()` leaves alone. |
| b | "product manager" returns "Manager, Moderation **Product** Support" (Roblox) | Two-word typed roles become an any-order AND set | Replace any-order sets for 2-word roles with an ordered, short-gap regex: `\mproduct\W+(?:\w+\W+){0,2}manager\M`. Keep any-order only for 3+ words. |
| c | "graphic designer" and "UX designer" give identical results, including "Hardware Engineer, **PCB designer**" and "Junior Designer" | GROUPS entry `{triggers: ['designer','design','ux','ui'], titles: ['designer','ux',...]}`: the bare phrase `designer` matches every designer | Split into groups: `ux designer / ux / ui / product design -> ux, ui designer, product designer, interaction designer`; `graphic designer / graphic -> graphic designer, brand designer, visual designer, communication design`. Remove the bare `designer` title. |
| d | "accountant" returns "Workday **Finance** Specialist", "Client Finance Manager", "Strategic Finance" | accountant group lists bare `finance` as a title | Separate triggers: `accountant/accounting -> accountant, accounting, bookkeeper, auditor`; `finance -> financial analyst, finance manager`. |
| e | "data analyst" returns "Financial Manager for **Analytics** and Control" | group lists bare `analytics` | Use `analytics analyst`, `business intelligence`, `bi analyst`; keep bare `analytics` only when the user typed it. |
| f | "marketing manager" includes "Influencer Marketing Internship" and Executive Director | group lists bare `marketing`, `growth`, `seo` | For a typed "marketing manager" keep phrases `marketing manager`, `head of marketing`, `growth marketing`, `digital marketing`; drop bare `growth`. |
| g | Examples are just the 3 newest companies, not the best matches (e.g. nurse -> 2 nurse practitioners first) | `search()` orders by `posted desc` after `distinct on (company)` | Add a match-quality rank before recency: `case when j.title ~* '^(senior\|sr\.?\|lead)? *' \|\| q \|\| '\M' then 0 when j.title ~* '\m'\|\|q\|\|'\M' then 1 else 2 end`. Apply it in the outer `order by` and inside the `distinct on`. |
Expected effect: relevance from about 86% to roughly 95% on this test set. Re-run the 25 queries in this audit as a regression list (put them in a test with expected-title assertions).

### M3. Dead or stale example links and loose freshness
- 1 of 21 sampled links is dead: TeamViewer "Software Engineer" returns HTTP 410. 20 of 21 return 200 (BambooHR pages return 200 even for closed jobs, so the true dead rate is not knowable from HEAD).
- The headline says "posted in the last 7 days" but the freshness filter accepts `last_seen > now() - interval '21 days'`, so a job that disappeared up to 3 weeks ago still counts and can be shown.
Fix (server/src/public.ts, `FRESH`): `last_seen > now() - interval '3 days'` for both the count and the examples (the pipeline refreshes daily). The 410 case then disappears within 3 days.

---

## Should-fix

### S1. Company names look broken
BambooHR slugs are shown as company names: "Brightstarcaresb", "Clhmentalhealth", "Celebreeny", "Cuunderconstruction", "Cwsons", "Bkimechanical", "Costysenergyservices"; Djinni jobs have an empty company ("@ []"). These are on the page that is meant to build trust.
Fix: in the source mapper (src/sources/bamboohr.ts and djinni) fetch the real name where available. In `search()` post-process: if company is empty show "Company not listed"; if company is a single lower-case-after-first token with no spaces and the source is BambooHR, show the title only plus "via BambooHR". Prefer examples with a clean company name in the `distinct on` ordering (rank rows with `company ~ '\s'` or a known brand first).

### S2. Phone (<=860px) loses Sign in and Pause motion
CSS: `@media (max-width:860px){ .links,.motion{display:none} }`. Measured at 390 px: `#motion` display none, no visible "Sign in" link anywhere in the header or footer. Returning users have no obvious way in, and the animation (runs forever) has no pause control (WCAG 2.2.2 expects one for motion over 5 s; OS reduced-motion is honoured, which helps).
Fix: keep `.motion` visible on phones (move it into the footer or make it a 44x44 icon next to "Try it free"), and add `<a href="/login">Sign in</a>` as a small text link left of "Try it free" at all widths.

### S3. Screen reader gets noise from the results region
`#catch` is `aria-live="polite"` and its text during the count-up is "230 / nurse jobs posted... · 93 companies / 289 nurse jobs posted... across 93 companies." (measured). It announces a half-counted number, then repeats the same sentence twice. The same duplicate is visible on screen (see `audit-1440-results-after-wait.png`, `audit-390-results.png`).
Fix (site/landing.js render of results): remove the second sentence (`.catch-msg`) when the count block already says it, or keep only `.catch-msg`. Put `aria-hidden="true"` on the animated number and let the live region contain only the final sentence; set the live text after the count finishes. Move keyboard focus to the first result link only on explicit "Enter" if desired; at minimum announce "3 examples below".

### S4. No-WebGL fallback shows copy for something that is not there
With WebGL off (`audit-nowebgl-hero.png`) the sky is empty black but the hint still says "Every light is a job site. Tap one." The search itself works (3 results). Fix: in landing.js when `gl` is null, set `#hint` text to "" (or "Type a job title above") and set `#hint` display none.

### S5. Phone: particle outline boxes cross the result text
On phone (`audit-390-results.png`) the dotted particle "outline" rectangle runs through the count and message text, reducing legibility. On desktop the dotted frames are neat (`audit-1440-results-after-wait.png`). Fix: when `small` (viewport <= 860) skip `outlineOn` or draw the outline only behind the cards with 40% lower alpha.

### S6. Frame loop is uncapped
Measured about 165 fps idle, worst frame 7 ms (this PC's high-refresh display). The full-screen WebGL loop runs at display refresh rate, so on 120/144/165 Hz screens it does 2-3x the needed GPU work. Fix: in `frame()` skip if `t - last < 16` (cap about 60 fps) and pause the loop when the hero is far out of view or the tab is hidden (visibility is already handled, scroll position is not).

### S7. Static assets are `Cache-Control: no-store`
All of `/`, `/landing.js`, `/landing.css`, `/app/ui/tokens.css`, `/brand.js`, `/app/ui/a.js` return `no-store` (checked with curl). Only 25 KB, so it is cheap, but every visit re-downloads and a repeat visit gets no instant render. Fix: serve `/landing.js`, `/landing.css`, `/brand.js`, favicon with `Cache-Control: public, max-age=300, stale-while-revalidate=86400` (or fingerprint file names and use `immutable`). Keep the HTML short-lived.

### S8. "Anywhere" dropdown and focus ring
Input and select use `outline:none` and rely on the container glow (it is visible, ok), but the select shows no ring of its own in the sequence trace (outline none). Visible focus does exist on the container; add `:focus-visible` outline on `.ask-row:focus-within` explicitly (2px cyan, same as buttons) so it passes with any browser theme.

### S9. Small tap targets on phone
At 390 px: "Try it free" 87x33, footer links 22 px tall (Help 29x22, AI 13x22), "Upload your CV" link 14 px tall. Fix: `padding:11px 6px` on footer links and `.or a`, and `min-height:44px` on `.btn.sm`.

---

## Nice-to-have

- N1. No skip link (`<a class="skip" href="#top">Skip to main content</a>`). Header has 7 tab stops before the search.
- N2. Hero h1 wraps as "Every job / site." and the lede leaves "why." alone on a line at 1440 (`audit-1440-hero.png`). Fix: `h1{max-width:12ch}` is making "site." break; raise to 15ch or add `text-wrap:balance`; add `text-wrap:pretty` on `.lede`.
- N3. Contrast: measured text colours over the animated sky (background hidden, real pixels sampled, three animation moments): `--mut` text mean ratio 6.5-7.9, `--faint` text 5.4, all above 4.5. Worst single pixel under a bright star dips to 1.3-2.2 for `.kicker`/`.lede` but that is one pixel. `.dim` (#5d6280, "Cancel any time.") is 3.4:1 against the page but it is large text (passes 3:1). axe lists 24 colour-contrast items as "incomplete" only because the background is a canvas; no violations. Optional: darken the veil behind `.lede` a little.
- N4. `document.documentElement.scrollWidth` is 1.5x the viewport at every width (2160 at 1440, 585 at 390). Real horizontal scroll did not happen (`scrollX` stays 0, body has `overflow-x:hidden`), but iOS Safari sometimes lets the page pan sideways in this situation. Find the over-wide fixed or transformed element (likely `#sky`, `.scout` or particle layer) and clip with `html{overflow-x:clip}` as well.
- N5. Light OS setting: the page stays dark (by design: `<meta name="color-scheme" content="dark">`, `audit-light-hero.png` identical to dark). Fine; mention it in the design doc.
- N6. Stats: `newThisWeek` equals `jobsCheckedThisWeek` (76,434 both), because the query only counts rows seen in the last 7 days. It is not shown on the page today; fix the query before any future use (`count(*) filter (where first_seen > now() - interval '7 days')` over a table that is purged weekly) or drop the field.
- N7. Add the 25 audit queries as a regression test of `titleKeywords` + a fixture with expected top-title patterns.

---

## 1. Relevance data (real API, 2026-11-27, window 7 days)

Counts and example quality (R = relevant of 3):

| Query (Anywhere) | Count | R | Notes |
|---|---|---|---|
| nurse | 289 | 3 | 2 nurse practitioners + RN |
| registered nurse | 99 | 3 | |
| software engineer | 1366 | 2.5 | "Forward Deployed Engineering Tech Lead" borderline; Dublin, Noida, Ukraine |
| data analyst | 509 | 2 | "Financial Manager for Analytics and Control" wrong |
| product manager | 588 | 2 | "Manager, Moderation Product Support" wrong |
| accountant | 576 | 1.5 | "Workday Finance Specialist" wrong; "Accounting Advisory" borderline |
| teacher | 280 | 3 | |
| electrician | 20 | 3 | "Westport, MO, Ireland" odd location |
| truck driver | 28 | 3 | |
| customer support | 115 | 3 | all non-US |
| marketing manager | 1068 | 1 | "Area Manager ... Markets" wrong; Influencer Marketing Internship |
| UX designer | 300 | 1.5 | "Junior Designer", PCB designer |
| sales representative | 242 | 3 | |
| cashier | 11 | 3 | |
| warehouse associate | 15 | 3 | |
| mechanical engineer | 88 | 2.5 | "Lead Design Engineer ... ECU Mechanical" borderline |
| pharmacist | 26 | 3 | |
| HR generalist | 13 | 3 | Philippines first |
| project manager | 369 | 3 | Canada, Austria, UK |
| graphic designer | 300 | 0.5 | identical list to UX designer, none is graphic |
| devops | 369 | 3 | |
| barista | 7 | 3 | Malta first |
| lawyer | 9 | 3 | 1 company only (Carta) |
| receptionist | 34 | 3 | |
| nurse practitioner | 81 | 3 | |

With a place: nurse/Texas 35 (3/3), software engineer/California 300 (3/3), data analyst/Remote 140 (2.5/3, UK, Ukraine), teacher/Texas 7 (3/3),
electrician/California 0, truck driver/TX 0, project manager/Remote 66 (3/3 but Malaysia, LATAM, UK), accountant/New York 59 (1/3: Client Finance Manager,
Sr Accountant, Strategic Finance), software engineer/United States 564 (3/3), nurse/Remote 34 (3/3, one is on-site Austin), UX designer/Remote 86 (1.5/3),
pharmacist/Florida 0, warehouse associate/Ohio 0. Zero counts look genuine (small niches) but the empty-state message handles them well.

Other odd results: duplicates are handled (one example per company). Counts of 0 and 7-15 are honest. Cadence Health "Anywhere in the World" shows for US-only licence jobs ("MS License Required").
Link check (21 URLs, 7 hosts, 1 s spacing): 20 OK (one needed GET after HEAD 403, one 202), 1 dead (TeamViewer 410).

## 2. Performance (headless Edge, Intel UHD, one browser at a time)

| Metric | Desktop 1440x900 | Phone 390x844, CPU 4x, 1.6 Mbps/150 ms |
|---|---|---|
| Requests | 8 | 8 |
| Transfer (brotli) | about 25 KB total (html 3.7, landing.js 13.1, landing.css 4.3, tokens 1.7, brand 0.5, a.js 1.1, favicon 0.35, stats 0.2) | same |
| TTFB | 214 ms | 193 ms |
| First paint / FCP / LCP | 592 / 592 / 592 ms | 788 / 788 / 788 ms |
| DOMContentLoaded / load | 964 / 965 ms | 871 / 877 ms |
| Long tasks (>50 ms) | none | 1 (156 ms at 721 ms) |
| CLS | 0 | 0 (0.002-0.003 while scrolling) |
| FPS idle, 5 s | 165 (worst frame 7 ms) | 165 (worst 18 ms) |
| FPS while typing, 4 s | 165 (worst 7 ms) | 165 (worst 12 ms) |
| JS heap at ~30 s | 1.4 MB | 1.7 MB |
| DOM nodes / listeners | 617 / 16 | 617 / 16 |

Notes: the lab network throttle is light because the page is tiny; the real risk on a low-end phone is the GPU, not bytes or CPU (the throttle does not slow the GPU, and this headless test used the PC GPU).
No memory growth signal (single sample, not a leak test). The full-screen shader loop is uncapped (see S6). Nothing heavy to flag.

## 3. Accessibility

- axe-core (default and prefers-reduced-motion): 0 violations; 1 "incomplete" rule (colour-contrast, 24 nodes) caused by the canvas background; measured manually in N3.
- Keyboard path: logo > How it works > Pricing > Help > Sign in > Pause motion > Try it free > search input > place select > "Send the scout" (10 tabs; visible 2 px cyan outline on links and buttons; the input and select rely on the container glow). Enter in the input starts the search; results arrive after about 3 s; after results Tab goes select > Send > Upload CV > the 3 result links (all with visible outline). Focus stays in the input after search (acceptable) but nothing announces cleanly (S3).
- Structure: `lang=en`, one h1, sensible h2/h3 order, form has a `role=search` label and a real `<label>`, 0 unnamed links or buttons, decorative canvas and scout are `aria-hidden`, Pause motion has `aria-pressed`. Reduced motion: page loads still, button shows "Play motion" with aria-pressed true.
- Gaps: S2 (phone lost Pause/Sign in), S3 (live region noise), N1 (skip link), S9 (tap sizes).

## 4. Visual QA (screenshots in design/screens/)

Files: `audit-{1440,1280,1024,768,390}-{hero,results,how,pricing,footer}.png`, `audit-light-hero.png`, `audit-light-pricing.png`, `audit-reduced-hero.png`, `audit-nowebgl-hero.png`, `audit-nowebgl-results.png`, `audit-1440-results-after-wait.png`.
Reviewed 1440, 768 and 390 heroes, results at 1440 and 390, pricing at 390, no-WebGL and light. Findings: no overlap or clipping of the form, buttons or pricing cards; layout is stable (CLS 0); results appear top right on desktop and below the form on phone (the page scrolls to them); phone shows a large empty particle area above the headline (first screen has little copy, about 340 px of sky before the kicker); h1 and lede wrap issues (N2); outline box overlap (S5); duplicate sentence in results (S3); no-WebGL hint (S4). Light OS setting does not change the page (N5).

## 5. Copy and honesty

Verified against code/DB:
- Prices Pro $17.99, Max $34.99 match supabase/migrations/0018 (1799/3499 cents). Free 50 / Pro 300 / Max 600 AI jobs per day match plans (0001). Max "2 full searches a day" matches `runs_per_day` 2; Pro 1.
- Free plan "One-click Open in Gmail emails and a tracker": "Open in Gmail" is a client-side compose link (src/ui/compose.js), not the paid Gmail drafts feature, so it is true.
- Live numbers (69,028 checked in 24 h, 6,404 companies, 2,150 new today) come straight from `/api/public/stats` (cached 5 min) and render correctly; the fallback "About 2,700 job sites" is static.
- "Try me" results are real and from the shared table (FAQ says this and says matching starts at sign-up, accurate).
Soft spots:
- C1. "About 2,700 job sites" (hero, features, meta) vs live stats showing 36 sources and 6,404 companies hiring: the 2,700 is the number of company boards (comment in server/src/fetch.ts), a different unit from "companies hiring this week". Fix: change the stat label to "companies with an open job this week" (already the API label) and keep "about 2,700 job boards" instead of "job sites" in one place so the units are consistent.
- C2. "An AI job agent for US job seekers" plus global/Ukrainian results in the demo (M1). Fixing M1 resolves this.
- C3. "Checked every day" and "posted in the last 7 days" stay true after S3/M3 fixes; keep the 21-day last_seen window out of the headline.

Cleanup check: no browser or node processes from this audit remain running (checked by command line match on the host-resolver flag).
