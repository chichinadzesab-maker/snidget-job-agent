-- 0003: outgoing email (login links, daily digest) + one-time login tokens.
-- user_settings.email_report_to_self (from 0001) is the "daily email" on/off switch for the hosted app.

create table public.email_log (
  id bigserial primary key,
  user_id uuid references auth.users(id) on delete cascade,  -- null for login emails to new addresses
  kind text not null check (kind in ('login', 'digest')),
  to_email text not null,
  subject text not null default '',
  provider text not null,              -- resend | outbox
  provider_id text,
  status text not null check (status in ('sent', 'failed', 'outbox')),
  error text,
  html text,                           -- kept only for the preview outbox
  text_body text,
  headers jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index email_log_user_idx on public.email_log (user_id, created_at desc);
create index email_log_created_idx on public.email_log (created_at desc);
alter table public.email_log enable row level security;  -- server only (no policies)

-- Server-issued magic links are single use: the hash of a used token is stored until it expires.
create table public.login_tokens_used (
  token_hash text primary key,
  expires_at timestamptz not null
);
alter table public.login_tokens_used enable row level security;
