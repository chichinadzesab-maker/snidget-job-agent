-- Job Agent hosted version: initial schema. Paste the whole file into the Supabase SQL editor and run once.
-- Rules: every table has RLS on. The browser (role "authenticated") only reads/writes its own rows.
-- The worker server uses the service_role key, which bypasses RLS, and is the only writer of jobs/matches/applications.

-- ---------------------------------------------------------------- helpers
create or replace function public.set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end $$;

-- ---------------------------------------------------------------- plans and subscriptions (payments hook)
create table public.plans (
  id text primary key,                         -- 'free' | 'basic' | 'pro'
  name text not null,
  price_cents integer not null default 0,
  max_candidates_per_day integer not null,     -- jobs that pass the free prefilter and may go to the AI
  max_ai_jobs_per_day integer not null,        -- jobs sent to the AI per day
  max_drafts_per_day integer not null,         -- Gmail drafts / mailto prepared per day
  max_sends_per_day integer not null default 0,-- automatic sending (0 = not allowed)
  allow_gmail boolean not null default false,
  allow_custom_sources boolean not null default false,
  runs_per_day integer not null default 1,
  created_at timestamptz not null default now()
);
insert into public.plans (id, name, price_cents, max_candidates_per_day, max_ai_jobs_per_day, max_drafts_per_day, max_sends_per_day, allow_gmail, allow_custom_sources, runs_per_day) values
  ('free',  'Free',  0,    100, 50,  0,  0,  false, false, 1),
  ('basic', 'Basic', 900,  400, 300, 20, 0,  true,  false, 1),
  ('pro',   'Pro',   1900, 800, 600, 50, 30, true,  true,  2);

create table public.subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  plan_id text not null default 'free' references public.plans(id),
  status text not null default 'active'
    check (status in ('active','trialing','past_due','canceled','paused')),
  provider text,                               -- 'stripe' | 'paddle' | 'lemonsqueezy' ... (set by the payments work)
  provider_customer_id text,
  provider_subscription_id text,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index subscriptions_provider_idx on public.subscriptions (provider, provider_subscription_id);
create trigger subscriptions_updated before update on public.subscriptions
  for each row execute function public.set_updated_at();

-- Entitlement check: the plan that applies RIGHT NOW (canceled or past_due after the period end falls back to free).
create or replace function public.user_entitlements(uid uuid)
returns public.plans language sql stable security definer set search_path = '' as $$
  select p.* from public.plans p
  where p.id = coalesce(
    (select s.plan_id from public.subscriptions s
      where s.user_id = uid
        and (s.status in ('active','trialing')
             or (s.status in ('past_due','canceled') and coalesce(s.current_period_end, now() - interval '1 second') > now()))),
    'free');
$$;
revoke all on function public.user_entitlements(uuid) from public, anon, authenticated;
grant execute on function public.user_entitlements(uuid) to service_role;

-- ---------------------------------------------------------------- profile and settings (1:1 with the login)
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  name text not null default '',
  phone text, linkedin text, website text,
  country text not null default '',
  city text,
  utc_offset numeric not null default 0,
  summary text not null default '',
  education text not null default '',
  experience text[] not null default '{}',
  skills text[] not null default '{}',
  languages text[] not null default '{English}',
  target_roles text[] not null default '{}',
  search_terms text[] not null default '{}',
  work_modes text[] not null default '{remote}' check (work_modes <@ array['remote','hybrid','onsite']),
  extra_countries text[] not null default '{}',
  employment_types text[] not null default '{}',
  notes text not null default '',
  avoid_in_title text[] not null default '{}',
  subject_template text not null default '',
  body_template text not null default '',
  onboarding_done boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger profiles_updated before update on public.profiles
  for each row execute function public.set_updated_at();

create table public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  llm_model text not null default 'claude-haiku-5-5',
  bold boolean not null default true,
  daily_goal integer not null default 100 check (daily_goal between 1 and 1000),
  max_candidates_per_run integer not null default 400 check (max_candidates_per_run between 1 and 2000),
  max_emails_per_run integer not null default 20 check (max_emails_per_run between 0 and 100),
  min_score integer not null default 60 check (min_score between 0 and 100),
  max_job_age_days integer not null default 45 check (max_job_age_days between 1 and 365),
  max_per_company integer not null default 3 check (max_per_company between 1 and 50),
  apply_mode text not null default 'show' check (apply_mode in ('show','draft','send')),
  email_report_to_self boolean not null default true,
  sources jsonb not null default '{}'::jsonb,        -- { "remotive": false, ... } missing = on
  companies jsonb not null default '{}'::jsonb,      -- extra ATS slugs the user added
  timezone text not null default 'UTC',
  run_hour smallint not null default 7 check (run_hour between 0 and 23),  -- local hour for the daily run
  paused boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger user_settings_updated before update on public.user_settings
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------- shared jobs (written by the worker only)
create table public.jobs (
  id text primary key,                          -- source:source_id
  source text not null,
  source_id text not null,
  url text not null,
  apply_url text,
  apply_email text,
  title text not null,
  company text not null,
  location_text text not null default '',
  countries text[] not null default '{}',
  work_mode text not null default 'unknown' check (work_mode in ('remote','hybrid','onsite','unknown')),
  employment_type text,
  salary text,
  description text not null default '',
  posted_at timestamptz,
  dedupe_key text not null,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  title_tsv tsvector generated always as (to_tsvector('simple', coalesce(title,'') || ' ' || coalesce(company,''))) stored,
  constraint jobs_dedupe_key_unique unique (dedupe_key),
  constraint jobs_source_unique unique (source, source_id)
);
create index jobs_first_seen_idx on public.jobs (first_seen desc);
create index jobs_last_seen_idx  on public.jobs (last_seen desc);
create index jobs_posted_idx     on public.jobs (posted_at desc nulls last);
create index jobs_work_mode_idx  on public.jobs (work_mode, first_seen desc);
create index jobs_countries_gin  on public.jobs using gin (countries);
create index jobs_title_fts      on public.jobs using gin (title_tsv);
create index jobs_company_idx    on public.jobs (company);

-- ---------------------------------------------------------------- runs and logs
create table public.runs (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued','running','done','failed','canceled')),
  trigger text not null default 'schedule' check (trigger in ('schedule','manual')),
  ai_batch_id text,                              -- Anthropic Message Batch id while waiting for results
  attempts integer not null default 0,
  started_at timestamptz,
  finished_at timestamptz,
  stats jsonb,
  error text,
  created_at timestamptz not null default now()
);
create index runs_user_idx on public.runs (user_id, id desc);
create index runs_queue_idx on public.runs (status, created_at) where status in ('queued','running');

create table public.run_logs (
  id bigint generated always as identity primary key,
  run_id bigint not null references public.runs(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  level text not null default 'info' check (level in ('info','warn','error')),
  message text not null,
  at timestamptz not null default now()
);
create index run_logs_run_idx on public.run_logs (run_id, id);
create index run_logs_user_idx on public.run_logs (user_id);

-- Shared daily fetch (not per user): one row per source per fetch.
create table public.fetch_runs (
  id bigint generated always as identity primary key,
  source text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  jobs_seen integer not null default 0,
  jobs_added integer not null default 0,
  error text
);
create index fetch_runs_idx on public.fetch_runs (started_at desc, source);

-- ---------------------------------------------------------------- per-user results
create table public.matches (
  user_id uuid not null references auth.users(id) on delete cascade,
  job_id text not null references public.jobs(id) on delete cascade,
  rule_eligibility text,
  prefilter_score real,
  score integer,
  verdict text not null check (verdict in ('filtered','skip','maybe','apply')),
  eligibility text check (eligibility in ('yes','maybe','no')),
  scam_risk text check (scam_risk in ('low','medium','high')),
  reasons text,
  missing text,
  model text,
  run_id bigint references public.runs(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (user_id, job_id)
);
create index matches_user_verdict_idx on public.matches (user_id, verdict, score desc);
create index matches_run_idx on public.matches (run_id);
create index matches_job_idx on public.matches (job_id);

create table public.applications (
  user_id uuid not null references auth.users(id) on delete cascade,
  job_id text not null references public.jobs(id) on delete restrict,
  channel text not null check (channel in ('email','public_form','account','unknown')),
  status text not null,                          -- listed | drafted | sent | opened ...
  target text,
  gmail_id text,
  run_id bigint references public.runs(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (user_id, job_id)
);
create index applications_job_idx on public.applications (job_id);

create table public.marks (                      -- the user's own tracking; the user writes this one
  user_id uuid not null references auth.users(id) on delete cascade,
  job_id text not null references public.jobs(id) on delete restrict,
  mark text not null check (mark in ('applied','interviewing','offer','rejected','hidden')),
  created_at timestamptz not null default now(),
  primary key (user_id, job_id)
);
create index marks_job_idx on public.marks (job_id);

-- ---------------------------------------------------------------- CV files (the PDF itself lives in Storage bucket "cvs")
create table public.cv_files (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  storage_path text not null unique,             -- '<user_id>/<file>.pdf'
  file_name text not null,
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 10485760),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
create index cv_files_user_idx on public.cv_files (user_id);
create unique index cv_files_one_active on public.cv_files (user_id) where is_active;

-- ---------------------------------------------------------------- Gmail connection (tokens never reach the browser)
create table public.gmail_connections (
  user_id uuid primary key references auth.users(id) on delete cascade,
  google_email text not null,
  refresh_token_enc bytea not null,              -- AES-256-GCM, key kept in the worker's secrets (see server-plan.md)
  key_version smallint not null default 1,
  scope text not null default 'https://www.googleapis.com/auth/gmail.compose',
  connected_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

-- ---------------------------------------------------------------- usage counters
create table public.usage_counters (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null default (now() at time zone 'utc')::date,
  candidates integer not null default 0,
  ai_jobs integer not null default 0,
  drafts integer not null default 0,
  sends integer not null default 0,
  ai_input_tokens bigint not null default 0,
  ai_output_tokens bigint not null default 0,
  primary key (user_id, day)
);

create or replace function public.add_usage(uid uuid, d_candidates int, d_ai int, d_drafts int, d_sends int, d_in bigint, d_out bigint)
returns void language sql security definer set search_path = '' as $$
  insert into public.usage_counters as u (user_id, day, candidates, ai_jobs, drafts, sends, ai_input_tokens, ai_output_tokens)
  values (uid, (now() at time zone 'utc')::date, d_candidates, d_ai, d_drafts, d_sends, d_in, d_out)
  on conflict (user_id, day) do update set
    candidates = u.candidates + excluded.candidates, ai_jobs = u.ai_jobs + excluded.ai_jobs,
    drafts = u.drafts + excluded.drafts, sends = u.sends + excluded.sends,
    ai_input_tokens = u.ai_input_tokens + excluded.ai_input_tokens,
    ai_output_tokens = u.ai_output_tokens + excluded.ai_output_tokens;
$$;
revoke all on function public.add_usage(uuid,int,int,int,int,bigint,bigint) from public, anon, authenticated;
grant execute on function public.add_usage(uuid,int,int,int,int,bigint,bigint) to service_role;

-- ---------------------------------------------------------------- new login -> profile, settings, free subscription
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email, name)
    values (new.id, new.email, coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name', ''))
    on conflict (id) do nothing;
  insert into public.user_settings (user_id) values (new.id) on conflict do nothing;
  insert into public.subscriptions (user_id, plan_id, status) values (new.id, 'free', 'active') on conflict do nothing;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------- cleanup of old shared jobs (call daily from the worker or pg_cron)
create or replace function public.cleanup_old_jobs(keep_days int default 90) returns bigint
language plpgsql security definer set search_path = '' as $$
declare n bigint;
begin
  delete from public.jobs j
   where j.last_seen < now() - make_interval(days => keep_days)
     and not exists (select 1 from public.applications a where a.job_id = j.id)
     and not exists (select 1 from public.marks m where m.job_id = j.id);
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.cleanup_old_jobs(int) from public, anon, authenticated;
grant execute on function public.cleanup_old_jobs(int) to service_role;

-- ================================================================ ROW LEVEL SECURITY
alter table public.plans             enable row level security;
alter table public.subscriptions     enable row level security;
alter table public.profiles          enable row level security;
alter table public.user_settings     enable row level security;
alter table public.jobs              enable row level security;
alter table public.runs              enable row level security;
alter table public.run_logs          enable row level security;
alter table public.fetch_runs        enable row level security;
alter table public.matches           enable row level security;
alter table public.applications      enable row level security;
alter table public.marks             enable row level security;
alter table public.cv_files          enable row level security;
alter table public.gmail_connections enable row level security;
alter table public.usage_counters    enable row level security;

create policy plans_read on public.plans for select to authenticated using (true);
create policy jobs_read  on public.jobs  for select to authenticated using (true);

create policy subscriptions_own_read on public.subscriptions for select to authenticated using (user_id = (select auth.uid()));

create policy profiles_own_read   on public.profiles for select to authenticated using (id = (select auth.uid()));
create policy profiles_own_update on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy settings_own_read   on public.user_settings for select to authenticated using (user_id = (select auth.uid()));
create policy settings_own_update on public.user_settings for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy runs_own_read on public.runs for select to authenticated using (user_id = (select auth.uid()));
-- A user may request a manual run (status must start as queued; the worker does everything else).
create policy runs_own_request on public.runs for insert to authenticated
  with check (user_id = (select auth.uid()) and status = 'queued' and trigger = 'manual');
create policy run_logs_own_read on public.run_logs for select to authenticated using (user_id = (select auth.uid()));

create policy matches_own_read      on public.matches      for select to authenticated using (user_id = (select auth.uid()));
create policy applications_own_read on public.applications for select to authenticated using (user_id = (select auth.uid()));

create policy marks_own_read   on public.marks for select to authenticated using (user_id = (select auth.uid()));
create policy marks_own_insert on public.marks for insert to authenticated with check (user_id = (select auth.uid()));
create policy marks_own_update on public.marks for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy marks_own_delete on public.marks for delete to authenticated using (user_id = (select auth.uid()));

create policy cv_own_read   on public.cv_files for select to authenticated using (user_id = (select auth.uid()));
create policy cv_own_insert on public.cv_files for insert to authenticated
  with check (user_id = (select auth.uid()) and storage_path like (select auth.uid())::text || '/%');
create policy cv_own_update on public.cv_files for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()) and storage_path like (select auth.uid())::text || '/%');
create policy cv_own_delete on public.cv_files for delete to authenticated using (user_id = (select auth.uid()));

create policy usage_own_read on public.usage_counters for select to authenticated using (user_id = (select auth.uid()));

-- gmail_connections: the browser may read only the harmless columns (column-level grant), never the token.
-- fetch_runs: no policy for browser roles = only service_role can touch it.
create policy gmail_own_read on public.gmail_connections for select to authenticated using (user_id = (select auth.uid()));

-- Safe view for the browser: no token column.
create view public.gmail_status with (security_invoker = true) as
  select user_id, google_email, connected_at, last_used_at, revoked_at from public.gmail_connections;

-- Tighten table grants: browser roles only get what the policies above intend.
revoke all on public.jobs, public.matches, public.applications, public.runs, public.run_logs, public.fetch_runs,
  public.subscriptions, public.plans, public.usage_counters, public.gmail_connections from anon, authenticated;
grant select on public.jobs, public.matches, public.applications, public.run_logs, public.subscriptions,
  public.plans, public.usage_counters to authenticated;
grant select on public.runs to authenticated;
grant insert (user_id, status, trigger) on public.runs to authenticated;  -- no setting of ai_batch_id, stats, error...
grant select (user_id, google_email, connected_at, last_used_at, revoked_at) on public.gmail_connections to authenticated;
revoke all on public.profiles, public.user_settings, public.marks, public.cv_files from anon, authenticated;
grant select, update on public.profiles, public.user_settings to authenticated;
grant select, insert, update, delete on public.marks, public.cv_files to authenticated;
revoke all on public.gmail_status from anon, authenticated;
grant select on public.gmail_status to authenticated;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

-- ================================================================ STORAGE (private bucket for CV PDFs)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('cvs', 'cvs', false, 10485760, array['application/pdf'])
on conflict (id) do nothing;

-- Files live under '<user_id>/...'; a user sees only their own folder.
create policy cvs_own_read on storage.objects for select to authenticated
  using (bucket_id = 'cvs' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy cvs_own_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'cvs' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy cvs_own_update on storage.objects for update to authenticated
  using (bucket_id = 'cvs' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy cvs_own_delete on storage.objects for delete to authenticated
  using (bucket_id = 'cvs' and (storage.foldername(name))[1] = (select auth.uid())::text);
