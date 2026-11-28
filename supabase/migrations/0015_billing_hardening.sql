-- 0015: payments hardening (2026-11-28).
--  * Disputes: subscriptions.disputed_at / dispute_id. While a PayPal dispute is open, paid features are paused
--    (user_entitlements ignores a disputed row); winning the dispute restores them, losing it ends the plan.
--  * Checkout consent records (California auto-renewal law / dispute evidence): what was shown and agreed to.
--  * billing_emails: each billing email (receipt, renewal, failed payment, reminder) goes out once.
--  * billing_alerts: throttle for owner alert emails.
--  * email_log.kind gains 'billing' and 'alert'.

alter table public.subscriptions
  add column if not exists disputed_at timestamptz,   -- open payment dispute: paid features paused
  add column if not exists dispute_id text;

-- Same rule as 0001, plus: an open dispute pauses paid access.
create or replace function public.user_entitlements(uid uuid)
returns public.plans language sql stable security definer set search_path = '' as $$
  select p.* from public.plans p
  where p.id = coalesce(
    (select s.plan_id from public.subscriptions s
      where s.user_id = uid
        and s.disputed_at is null
        and (s.status in ('active','trialing')
             or (s.status in ('past_due','canceled') and coalesce(s.current_period_end, now() - interval '1 second') > now()))),
    'free');
$$;
revoke all on function public.user_entitlements(uuid) from public, anon, authenticated;
grant execute on function public.user_entitlements(uuid) to service_role;

alter table public.email_log drop constraint if exists email_log_kind_check;
alter table public.email_log add constraint email_log_kind_check check (kind in ('login', 'digest', 'billing', 'alert'));

-- What the buyer agreed to when the checkout started (dispute evidence). No name or email, only a keyed hash of
-- the IP. Deleted with the account.
create table if not exists public.checkout_consents (
  id bigserial primary key,
  user_id uuid references auth.users(id) on delete cascade,
  plan_id text not null,
  provider text not null,
  price_cents integer not null,
  currency text not null default 'USD',
  terms_version text not null,
  consent_text text not null,
  ip_hash text,
  provider_subscription_id text,
  created_at timestamptz not null default now()
);
create index if not exists checkout_consents_user_idx on public.checkout_consents (user_id, created_at desc);
create index if not exists checkout_consents_sub_idx on public.checkout_consents (provider_subscription_id);

create table if not exists public.billing_emails (
  kind text not null,          -- welcome | renewal | failed | reminder
  ref text not null,           -- subscription id, sale id, ...
  user_id uuid references auth.users(id) on delete cascade,
  sent_at timestamptz not null default now(),
  primary key (kind, ref)
);

create table if not exists public.billing_alerts (
  key text primary key,
  last_sent_at timestamptz not null default now(),
  suppressed integer not null default 0
);

alter table public.checkout_consents enable row level security;
alter table public.billing_emails enable row level security;
alter table public.billing_alerts enable row level security;
revoke all on public.checkout_consents, public.billing_emails, public.billing_alerts from anon, authenticated;
revoke all on sequence public.checkout_consents_id_seq from anon, authenticated;
