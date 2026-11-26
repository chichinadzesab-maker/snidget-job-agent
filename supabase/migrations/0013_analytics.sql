-- 0013: first-party, privacy-friendly analytics (no cookies, no IP stored). See docs/ANALYTICS.md.
-- Rows come from the server only (POST /api/e beacon + product events); the browser roles get nothing.
create table if not exists public.analytics_events (
  id           bigint generated always as identity primary key,
  ts           timestamptz not null default now(),
  name         text not null,
  path         text,
  ref_domain   text,
  utm_source   text,
  utm_medium   text,
  utm_campaign text,
  device       text check (device in ('mobile', 'desktop')),
  country      text check (country ~ '^[A-Z]{2}$'),
  visitor_hash text,                 -- sha256(daily salt + ip + user agent), only on website events; null on product events
  user_id      uuid,                 -- only on signed-in product events; no foreign key (like webhook_events): account deletion clears it
  props        jsonb not null default '{}'::jsonb
);
create index if not exists analytics_events_ts_idx on public.analytics_events (ts);
create index if not exists analytics_events_name_ts_idx on public.analytics_events (name, ts);
create index if not exists analytics_events_user_idx on public.analytics_events (user_id) where user_id is not null;

-- Today's random salt. Rows older than today are deleted by the server, so yesterday's visitors cannot be re-identified.
create table if not exists public.analytics_salts (
  day  date primary key,
  salt text not null
);

alter table public.analytics_events enable row level security;
alter table public.analytics_salts enable row level security;
revoke all on public.analytics_events from anon, authenticated;
revoke all on public.analytics_salts from anon, authenticated;
