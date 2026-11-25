# Data retention

Internal. Matches the code as of 2026-11-26 (`server/src/maintenance.ts`, `server/src/http.ts` `deleteAccount`, `server/src/backup.ts`, `server/src/worker.ts`, `server/src/config.ts`). The public promise is in `site/privacy.html` section 8; keep both in sync.

## What is kept, and for how long

| Data | Retention | Code |
|---|---|---|
| Account, profile, settings, CV file, matches, applications, marks, usage | While the account exists. Removed on account deletion. | `deleteAccount` (http.ts) |
| Matches the user did not act on (good fits/maybes) | Their jobs are kept `KEEP_MATCHED_DAYS` (default 180) days, then purged. | maintenance.ts `IN_USE`, config |
| "Skip" match texts (reasons, missing) | Texts cleared after 3 days; the skip verdict is kept so the AI does not re-judge. | `cleanupLogs` |
| Jobs (public data, not about users) | Removed when older than `JOB_MAX_AGE_DAYS` (60) or the longest "max job age" any active user asked for (smaller wins), or not seen for `JOB_UNSEEN_DAYS` (7). Never removed while tracked (applied, marked, waiting in an AI request). | `purgeJobs` |
| Waiting AI requests | Prompt texts removed early; request rows kept 7 days for support. | worker.ts |
| AI batches (processed/canceled) | 30 days | `cleanupLogs` |
| Run logs | 14 days | `cleanupLogs` |
| Email log (address, subject, status) | 40 days (the monthly cap needs the month). Message bodies (html/text) cleared after 3 days. | `cleanupLogs` |
| Payment webhook events | 90 days. Also deleted on account deletion. | `cleanupLogs`, `deleteAccount` |
| Daily summaries | Only the newest day keeps its full HTML report; older days keep counts and headline. | `cleanupLogs` |
| Fetch runs (shared download stats) | 30 days | `cleanupLogs` |
| Used sign-in tokens | Until they expire (15 min after issue) | `cleanupLogs` |
| Usage counters | About 400 days | `cleanupLogs` |
| Server logs (Render) | About 14 days (provider setting; check) | privacy page |
| Weekly backups (user data, Gmail tokens still encrypted) | Newest 8 kept (`BACKUP_EVERY_DAYS` 7), so up to about 8 weeks | backup.ts |
| Payment and tax records | Held by Paddle (Merchant of Record) and by us only where the law requires | privacy page |
| Sessions | Cookie lasts 7 days | http.ts `SESSION_DAYS` |

## Account deletion (what happens right away)

1. Gmail connection revoked and its token deleted.
2. CV files removed from Storage (`<user id>/` prefix).
3. Rows in `public.email_log` for the user's email address removed (includes login emails).
4. Payment events (`public.webhook_events`) for the user removed.
5. The Supabase auth user is deleted; database rows tied to the user cascade.
6. Not touched: weekly backups (overwritten within about 8 weeks), Paddle's own records, mail provider logs (Resend retention is theirs).

If a deleted user is restored from a backup by accident (see RUNBOOK section 6), delete them again. Do not restore backups older than a deletion request without re-applying the deletion.

## Requests from users

- Export: Account, "Download my data" (`GET /api/account/export`).
- Delete: Account, "Delete my account". By email: delete from the Supabase dashboard (auth user) plus the steps above, reply within 45 days (privacy page promise).

## Checks

- When changing any interval in code, update `site/privacy.html` section 8 and this file.
- Verify after each change: `cd server && npm test` (maintenance tests).
