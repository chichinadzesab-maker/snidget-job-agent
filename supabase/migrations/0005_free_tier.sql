-- 0005: fit the Supabase Free plan (500 MB database). Measured with real jobs (research_notes/free-tier.md):
-- before this migration one job row took ~4.9 KB (descriptions up to 30,000 characters, 9 indexes) and every user
-- had one "filtered" row in matches for EVERY job the free rules dropped (~385 bytes per job per user:
-- 120,000 jobs x 100 users = ~4.4 GB). After it: descriptions are cut to 1,500 characters (what the AI reads) and stored compressed,
-- only the indexes the server really uses are kept, and dropped jobs are not stored per user any more
-- (a per-user "checked until" time + a small queue of good jobs waiting for tomorrow's AI allowance).

-- ---------------------------------------------------------------- jobs: smaller rows, fewer indexes
-- Unused by any query (checked in server/src): full-text title search, posted/first/work_mode/company/countries indexes.
drop index if exists public.jobs_title_fts;
alter table public.jobs drop column if exists title_tsv;
drop index if exists public.jobs_posted_idx;
drop index if exists public.jobs_work_mode_idx;
drop index if exists public.jobs_countries_gin;
drop index if exists public.jobs_company_idx;
-- last_seen is updated for every job on every daily fetch; with no index on it Postgres can do "HOT" updates
-- in place (no index churn, much less bloat). The daily purge scans the table once, which is cheap.
drop index if exists public.jobs_last_seen_idx;
-- id = 'source:source_id', so (source, source_id) is already unique through the primary key.
alter table public.jobs drop constraint if exists jobs_source_unique;
-- first_seen stays indexed: the prefilter reads "jobs new since my last check" with it.
-- Room on each page for the daily last_seen update (HOT updates).
alter table public.jobs set (fillfactor = 90);
-- Descriptions are stored deflate-compressed by the server (description_z; 'description' stays '' for new rows).
-- Postgres' own TOAST compression only starts above ~2 KB per row and saved just ~24 % on these texts (measured).
alter table public.jobs add column if not exists description_z bytea;
update public.jobs set description = left(description, 1500) where length(description) > 1500;

-- ---------------------------------------------------------------- per-user prefilter state (replaces 'filtered' rows)
alter table public.user_settings add column if not exists prefilter_seen_at timestamptz;
-- Jobs that passed the free rules but did not fit into today's AI allowance (best first, at most 2,000 per user).
create table if not exists public.prefilter_queue (
  user_id uuid not null references auth.users(id) on delete cascade,
  job_id text not null references public.jobs(id) on delete cascade,
  score real not null default 0,
  created_at timestamptz not null default now(),
  primary key (user_id, job_id)
);
create index if not exists prefilter_queue_job_idx on public.prefilter_queue (job_id);
alter table public.prefilter_queue enable row level security;   -- server only (no policies)
revoke all on public.prefilter_queue from anon, authenticated;
grant all on public.prefilter_queue to service_role;
delete from public.matches where verdict = 'filtered';
update public.user_settings set prefilter_hash = null;          -- next run does one full check per user
-- matches.run_id is only read together with user_id (served by the user index); runs are never deleted on their own.
drop index if exists public.matches_run_idx;

-- ---------------------------------------------------------------- digests can wait for the email cap (Resend free: 100/day)
alter table public.daily_summaries add column if not exists digest_status text;  -- null | deferred | sent | failed

-- ---------------------------------------------------------------- small key/value state for the worker (last purge, last backup)
create table if not exists public.worker_state (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.worker_state enable row level security;      -- server only (no policies)
revoke all on public.worker_state from anon, authenticated;
grant all on public.worker_state to service_role;

-- ---------------------------------------------------------------- private Storage bucket for weekly backups (user data only)
do $$ begin
  if exists (select 1 from information_schema.tables where table_schema = 'storage' and table_name = 'buckets') then
    insert into storage.buckets (id, name, public) values ('backups', 'backups', false) on conflict (id) do nothing;
  end if;
end $$;
-- No storage.objects policies for 'backups': only the service-role key (the worker) can read or write it.
