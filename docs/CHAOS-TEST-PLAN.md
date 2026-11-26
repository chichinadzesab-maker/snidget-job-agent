# Snidget chaos test plan (charter)

Goal: before selling, learn what happens when users behave in unusual or ugly ways. Expected result for every case: a friendly message, no crash, no data corruption, no security hole, no stuck screen.

Scope and rules: local preview only (`node src/main.ts preview`, port 4397, own scratch folder, mock AI). One server and at most one headless browser at a time. No load or stress tests. Product code is not changed by testers; findings go to the lead with severity, steps, root cause and a proposed fix.

## Sources used to build this plan

- OWASP Web Security Testing Guide (WSTG): INPV (input validation, XSS, SQL injection, HTTP parameter pollution), ATHN/SESS (authentication and session management), BUSL (business logic: BUSL-08 file type upload, BUSL-09 malicious file upload, rate limits and workflow bypass), CLNT (client side: DOM XSS, clickjacking, CORS).
- OWASP Top 10 (2021): A01 broken access control, A03 injection, A04 insecure design, A05 misconfiguration, A07 identification and authentication failures, A08 integrity failures.
- OWASP File Upload Cheat Sheet: check type by content not name, size limits, store outside web root, never trust the file name, scan or sandbox parsing.
- OWASP Top 10 for LLM applications: LLM01 prompt injection (an uploaded CV is untrusted data that reaches the model), LLM02 insecure output handling (model output shown in the page or stored), LLM04 model denial of service (huge inputs, cost), LLM06 sensitive information disclosure (system prompt leakage), LLM10 unbounded consumption (our monthly AI budget guard).
- Malformed-file corpora and PDF attack knowledge: truncated or corrupt xref, wrong header, encrypted PDFs, `/OpenAction` and `/JS` scripts, `/EmbeddedFile`, huge page counts and decompression bombs, image-only (scanned) PDFs, polyglots (a .zip or .exe renamed to .pdf), RTL and CJK text, zero-width characters. The parser here is `unpdf` (pdf.js), which does not run PDF JavaScript, so the real risks are CPU, memory and bad text, not code execution.
- Exploratory testing heuristics: James Bach's SFDPOT (Structure, Function, Data, Platform, Operations, Time) and the tours (money tour, back-alley tour, saboteur tour, antisocial tour, garbage-collector tour, all-nighter tour), plus boundary/zero/one/many/none and "interrupt it" heuristics.
- Accessibility edge cases: keyboard-only use of every button, focus after errors, 200 percent zoom, reduced motion, screen-reader names, right-to-left text, long unbroken strings that overflow the layout.
- Typical real-user mistakes: uploading the wrong file (a photo, the cover letter, an invoice), a scanned CV, a CV in a language the AI does not expect, pasting from Word with odd characters, double clicking everything, pressing Back during onboarding, two tabs, a laptop that sleeps mid-run, a phone on a weak network, an old bookmarked sign-in email, deleting the account then returning.

## Test areas, why, and how

| # | Area | Why it matters | How (preview, API plus a small amount of browser) |
|---|------|----------------|-------------------|
| 1 | CV upload abuse | Largest untrusted input; costs AI money; overwrites stored data | Generated PDFs: non-CV, scanned, corrupt, truncated, JS/OpenAction, 0 byte, renamed exe/zip/png, 9.9 MB and 10.1 MB, 300 pages, CJK and RTL, prompt injection text, HTML in name. Check response, message, stored profile, stored file, rate counter |
| 2 | Prompt injection through the CV | LLM01/LLM02: CV text must never change scoring or leak the system prompt; output must be escaped | Read system prompt and schema in `src/cv.ts`; confirm model output is only data (zod schema), then check how fields render. The mock AI cannot prove model behaviour, so real-model behaviour is listed as a manual check |
| 3 | Profile and settings abuse | Server must clamp or reject, never 500 | Empty, null, arrays, wrong types, spaces only, 10,000 roles, NaN/negative/huge numbers, NUL and control characters, `__proto__`, invalid time and time zones, 1 MB strings |
| 4 | Flow abuse | Races and half-finished flows corrupt state | Concurrent run clicks, concurrent saves, concurrent account delete, mid-request sign out, stale cookie after deletion, two tabs, back/forward in onboarding, offline and slow network in the browser |
| 5 | Sign-in links and sessions | OWASP A07, login CSRF, open redirect | Forged, truncated, reused, expired links; missing, null and foreign Origin; `next` redirect tricks; logout then reuse of the cookie |
| 6 | Output encoding | Stored XSS from profile fields, job titles from third-party feeds | Store script and HTML payloads, then load the real UI in a headless browser and check no script runs and text appears literally; check job titles with odd characters; check report page and emails |
| 7 | Injection strings | A03 | SQL-like strings in every field and query parameter, control characters, RTL override, zero-width, 1 MB strings |
| 8 | Unsubscribe, export, delete | Legal and data-protection promises | Unsubscribe twice, forged token, export content and size, delete then reuse the session, delete twice at once |
| 9 | Access control | A01 | One user reading or marking another user's data (job ids, report, storage path), calling billing and Gmail endpoints without a plan |
| 10 | Accessibility and layout | Real users, also legal | Long unbroken names, RTL names, keyboard focus on error, zoom (browser, last, only if time allows) |

## Severity scale

- Critical: data of another user exposed, account takeover, script runs in a user's browser, money lost.
- High: data loss for the user, app unusable for a user, bill-run-up (AI cost) by one user.
- Medium: wrong or misleading message, silent data change, 500 on plausible input.
- Low: cosmetic, rare, or unclear wording.

## Execution record

Results, reproduction steps and proposed fixes are reported to the lead in the final report; regression tests for clear bugs are in `server/test/chaos.test.ts` (known failures are marked `todo` with the reason).
