-- 0016: new plan limits chosen by the owner on 2026-11-29.
--  * Pro (id 'basic'): 2 full searches a day. Max (id 'pro'): 3 a day. Other paid limits unchanged.
--  * Free: 3 searches in total (lifetime), each shows only its 20 best jobs (the rest are counted but withheld by
--    the server), no automatic daily search and no daily email.
-- New plan columns (null = no limit):
--   total_runs       searches allowed in total (lifetime). Counted like runs_per_day (a search only counts when it
--                    found something or is still running) since user_settings.free_searches_since.
--   results_per_run  jobs shown per search (best score first); the others stay in the database but the API never
--                    returns their details while this limit applies. Upgrading lifts it at once (read-time rule).
--   allow_schedule   the daily automatic search and the daily email.
-- Lifetime count starts fresh with this release: free_searches_since is set to the time this migration runs for
-- every existing user (so everyone gets a full 3) and to the sign-up time for new users. Support can give a user
-- 3 new searches with: update public.user_settings set free_searches_since = now() where user_id = '...';

alter table public.plans
  add column if not exists total_runs integer,
  add column if not exists results_per_run integer,
  add column if not exists allow_schedule boolean not null default true;

update public.plans set runs_per_day = 1, total_runs = 3, results_per_run = 20, allow_schedule = false where id = 'free';
update public.plans set runs_per_day = 2, total_runs = null, results_per_run = null, allow_schedule = true where id = 'basic';
update public.plans set runs_per_day = 3, total_runs = null, results_per_run = null, allow_schedule = true where id = 'pro';

alter table public.user_settings add column if not exists free_searches_since timestamptz not null default now();

-- Same rule as 0015; re-created so the function's row type picks up the new plan columns.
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
