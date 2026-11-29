-- 0017: "Report this job" (server: server/src/reports.ts, button on the job card in src/ui/app.js).
-- A report hides the job for the reporter at once; 3 reports from different people hide it for everyone
-- (public.hidden_jobs). Both rules are applied when reading (server/src/repo.ts VISIBLE_MATCHES, pendingJobs,
-- matchesToApply, upsertJobs and the public "try it" search in server/src/public.ts).

-- One report per user and job. No foreign key to jobs: the shared jobs table is pruned, a report must survive that.
create table if not exists public.job_reports (
  job_id     text not null check (length(job_id) between 1 and 300),
  user_id    uuid not null references auth.users(id) on delete cascade,
  reason     text check (reason is null or length(reason) <= 300),
  created_at timestamptz not null default now(),
  primary key (job_id, user_id)
);
create index if not exists job_reports_user_idx on public.job_reports (user_id);

-- Jobs hidden for everyone. dedupe_key also keeps the same post from coming back under another source's id, and
-- the row stays after the job itself is pruned, so a re-posted copy with the same id or key is not stored again.
create table if not exists public.hidden_jobs (
  job_id     text primary key check (length(job_id) between 1 and 300),
  dedupe_key text,
  reports    integer not null default 0,
  hidden_at  timestamptz not null default now()
);
create index if not exists hidden_jobs_dedupe_idx on public.hidden_jobs (dedupe_key);

-- Same rules as the other user tables: the browser may only READ its own reports; every write goes through the server.
alter table public.job_reports enable row level security;
drop policy if exists job_reports_own_read on public.job_reports;
create policy job_reports_own_read on public.job_reports for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.job_reports from anon, authenticated;
grant select on public.job_reports to authenticated;
grant all on public.job_reports to service_role;

-- Hidden jobs: server only (who reported what is not public, and the list is moderation data).
alter table public.hidden_jobs enable row level security;
revoke all on public.hidden_jobs from anon, authenticated;
grant all on public.hidden_jobs to service_role;
