-- 0009: defense in depth found by the security review (no behavior change for the app: the server uses the DB owner / service role).
-- email_log and login_tokens_used had RLS on and no policy (so anon/authenticated already read 0 rows), but they still held
-- full table grants (INSERT/UPDATE/DELETE/TRUNCATE...). Remove them: RLS is no longer the only lock.
revoke all on public.email_log from anon, authenticated;
revoke all on public.login_tokens_used from anon, authenticated;

-- Supabase performance advisor: foreign keys without a covering index (slow cascades when a run or an account is deleted).
create index if not exists applications_run_id_idx on public.applications (run_id);
create index if not exists daily_summaries_run_id_idx on public.daily_summaries (run_id);
create index if not exists matches_run_id_idx on public.matches (run_id);
create index if not exists oauth_states_user_id_idx on public.oauth_states (user_id);
create index if not exists subscriptions_plan_id_idx on public.subscriptions (plan_id);
