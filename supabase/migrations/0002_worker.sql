-- Job Agent hosted version: second migration (worker, AI batches, payments, Gmail OAuth, summaries).
-- Run after 0001_init.sql. Safe to read top to bottom; only the worker (service_role) writes these tables.

-- ---------------------------------------------------------------- payments (Paddle)
alter table public.subscriptions
  add column if not exists provider_price_id text,
  add column if not exists last_event_at timestamptz,          -- occurred_at of the newest provider event applied
  add column if not exists provider_status text;               -- raw status from the provider (for support)
create unique index if not exists subscriptions_provider_sub_unique
  on public.subscriptions (provider, provider_subscription_id) where provider_subscription_id is not null;

-- Every webhook we received (idempotency by event id; Paddle retries and may send duplicates).
create table public.webhook_events (
  event_id text primary key,
  provider text not null default 'paddle',
  event_type text not null,
  occurred_at timestamptz,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  user_id uuid,                                  -- no FK: keep the audit row if the user is deleted
  outcome text,                                  -- applied | ignored_old | ignored_type | no_user | error
  payload jsonb not null
);
create index webhook_events_received_idx on public.webhook_events (received_at desc);

-- ---------------------------------------------------------------- runs: phase + retry time
alter table public.runs
  add column if not exists phase text not null default 'queued'
    check (phase in ('queued','prepare','ai','apply','done')),
  add column if not exists next_attempt_at timestamptz;

-- ---------------------------------------------------------------- user settings: skip re-checking "filtered" jobs when nothing changed
alter table public.user_settings add column if not exists prefilter_hash text;

-- ---------------------------------------------------------------- AI: Anthropic Message Batches (pooled across users)
create table public.ai_batches (
  id text primary key,                           -- Anthropic batch id (msgbatch_...)
  status text not null default 'in_progress' check (status in ('in_progress','ended','processed','canceled')),
  request_count integer not null default 0,
  submit_token uuid,                             -- links the batch to the ai_requests rows sent with it
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  processed_at timestamptz
);

-- One row per AI request (= one chunk of up to llm batch size jobs for one run).
-- custom_id = '<run_id>-<chunk_no>' (Anthropic allows only [A-Za-z0-9_-], max 64, so job ids with ':' cannot be used).
create table public.ai_requests (
  custom_id text primary key,
  run_id bigint not null references public.runs(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  job_ids text[] not null,
  prefilter jsonb not null default '{}'::jsonb,  -- job_id -> {score, ruleElig}
  system text,                                   -- prompt texts; cleared once the request is finished
  prompt text,
  status text not null default 'pending'
    check (status in ('pending','submitting','submitted','succeeded','failed','dead')),
  -- pending: not sent yet; submitting: batch create in flight; submitted: inside batch_id;
  -- succeeded: results saved; failed: batch entry failed, retry once with a normal call; dead: gave up
  batch_id text references public.ai_batches(id) on delete set null,
  submit_token uuid,
  attempts integer not null default 0,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index ai_requests_status_idx on public.ai_requests (status, created_at);
create index ai_requests_run_idx on public.ai_requests (run_id);
create index ai_requests_user_idx on public.ai_requests (user_id);
create index ai_requests_batch_idx on public.ai_requests (batch_id);

-- ---------------------------------------------------------------- daily summary per user (also the "report" page)
create table public.daily_summaries (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  run_id bigint references public.runs(id) on delete set null,
  counts jsonb not null default '{}'::jsonb,
  headline text not null default '',
  report_html text,
  emailed_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (user_id, day)
);

-- ---------------------------------------------------------------- Gmail OAuth (state + PKCE verifier, single use, 10 minutes)
create table public.oauth_states (
  state text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  verifier text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes'
);

-- ---------------------------------------------------------------- simple per-user rate limits for API routes
create table public.rate_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  action text not null,
  at timestamptz not null default now()
);
create index rate_events_idx on public.rate_events (user_id, action, at desc);

-- ---------------------------------------------------------------- RLS: users may read their own summaries; nothing else is visible to browsers
alter table public.webhook_events  enable row level security;
alter table public.ai_batches      enable row level security;
alter table public.ai_requests     enable row level security;
alter table public.daily_summaries enable row level security;
alter table public.oauth_states    enable row level security;
alter table public.rate_events     enable row level security;

create policy summaries_own_read on public.daily_summaries for select to authenticated using (user_id = (select auth.uid()));

revoke all on public.webhook_events, public.ai_batches, public.ai_requests, public.daily_summaries,
  public.oauth_states, public.rate_events from anon, authenticated;
grant select on public.daily_summaries to authenticated;
grant all on public.webhook_events, public.ai_batches, public.ai_requests, public.daily_summaries,
  public.oauth_states, public.rate_events to service_role;
grant usage, select on all sequences in schema public to service_role;
