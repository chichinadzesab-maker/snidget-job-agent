# Incident response (security incidents and data breaches)

Internal. One operator (the owner). Not legal advice: for a real breach involving customers, talk to a lawyer early. Write times in UTC and keep notes as you go.

## Contacts

- Owner: Saba Tchitchinadze, hello@snidget.online (also receives reports at `site/.well-known/security.txt`).
- Providers (use the support/security channel in each dashboard): Supabase, Render, GitHub, Cloudflare, Resend, Paddle, Anthropic, Google.
- Lawyer: (fill in a name and phone before launch).

## 1. Detect and triage (first hour)

Typical signals: a report to the security address, unusual Render/Supabase/GitHub logs, an unexpected Anthropic or Resend bill, leaked key found in a repo, a user reporting someone else's data.

Decide: is personal data (emails, CVs, profiles) possibly exposed, or only availability affected? If unsure, treat as exposed.

## 2. Contain

1. Rotate the affected secrets now (list and steps: `docs/RUNBOOK.md` section 4). If a key is in git history, rotate it even if the repo is private.
2. Change `SESSION_SECRET` to sign everyone out if sessions may be stolen.
3. Pause what is needed: disable the GitHub workflows, set Render to suspend the service, or turn off the affected feature (for example `GMAIL_ENABLED=false`).
4. Revoke suspicious access: GitHub tokens and members, Supabase API keys, Render API keys, Cloudflare tokens, Paddle keys.
5. Do not delete logs or data that show what happened. Export Render logs, Supabase logs, Resend logs and the GitHub audit log.

## 3. Investigate

- What data, which users, what time window, how it happened, is it still happening?
- Useful sources: Supabase logs and auth logs, `public.email_log`, `public.webhook_events`, Render logs (kept about 14 days, export quickly), GitHub Actions logs, Cloudflare audit log, Paddle events.
- Write down: timeline, root cause, number of affected users, data types (email only? CV content? Gmail tokens, which are stored encrypted?).
- Card data is not stored by us (Paddle). Passwords are not used.

## 4. Fix and recover

Patch the cause, add a test where possible, deploy, rotate again if needed, restore from backup only if data was damaged (RUNBOOK section 6), then re-enable services and watch logs for a few days.

## 5. Notify

Decide with a lawyer. Our promise (Privacy Policy section 11): "we will tell affected users as the law requires". The service is for people in the United States. Basics (US):

- All 50 states, DC and US territories have breach notification laws. The law that applies is that of the state where each affected person lives, not where we are.
- Typical trigger: unauthorized acquisition of unencrypted personal information, usually a name plus a sensitive element (government ID number, financial account or card number, in some states also medical data, biometrics, usernames/emails with passwords, or login credentials). A CV can contain such items (for example a national ID or date of birth). Encrypted data with an uncompromised key is often exempt.
- Deadlines: many states say "without unreasonable delay"; several set fixed limits (for example 30 days in Colorado, Florida, Washington; 45 days in several others; some require it within 60 days). Plan to notify within 30 days.
- Notice usually says: what happened, what data, what we did, what users can do (change passwords, watch for phishing, credit monitoring where the law requires), and our contact (hello@snidget.online). Send by email (allowed in most states when that is how we normally contact people) and post a notice on the site if many people are affected.
- Regulators: many states require telling the state attorney general when a threshold is passed (often 500 or 1,000 residents), and the three credit bureaus above 1,000 people in many states. Check each state.
- Payment card data: Paddle is the Merchant of Record; if payment data is involved tell Paddle at once.
- Georgia (our home country) has its own personal data law and a supervisory authority; ask the lawyer whether a report is required.
- If any EU/UK user is somehow affected (the service is not offered there), GDPR requires telling the authority within 72 hours; treat as urgent.
- Tell the providers involved if their service was the cause or is involved.

Template email (edit):

> Subject: Security notice about your Snidget account
> On [date] we found that [what happened]. This may have exposed [data types] for [who]. We [what we did: fixed it, rotated keys, signed everyone out]. What you can do: [steps]. Questions: hello@snidget.online. We are sorry.

## 6. After the incident

- Short written review within a week: cause, timeline, what worked, what to change. Keep it with the incident notes.
- Update `docs/RUNBOOK.md`, tests, and the public pages if promises changed (`site/security.html`, `site/privacy.html`).
- Keep incident records for at least 3 years.
