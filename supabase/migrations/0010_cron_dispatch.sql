-- Reliable schedule for the GitHub Actions worker (2026-11-26).
-- GitHub's own "schedule" trigger is best-effort: on this repo it skipped most hourly runs and every daily run.
-- Supabase's pg_cron fires on time and pg_net calls GitHub's "workflow_dispatch" API. The workflows' own cron
-- lines stay as a backup; duplicates are harmless (hourly-tick has a concurrency group, daily-fetch skips if a
-- fetch ran < 20 h ago).
-- The GitHub token lives encrypted in Supabase Vault under the name 'github_dispatch_token' (set outside this
-- file, never in git; rotate it before it expires: docs/RUNBOOK.md).
-- Only on real Supabase: the local test database (PGlite) has no pg_cron / pg_net / vault, so this is skipped there.
do $outer$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net')
     or not exists (select 1 from pg_namespace where nspname = 'vault') then
    raise notice 'pg_cron / pg_net / vault not available: skipping the cron dispatch setup';
    return;
  end if;

  create extension if not exists pg_cron;
  create extension if not exists pg_net;

  -- Private schema: not exposed through the public REST API, so nobody can call this from outside.
  create schema if not exists private;
  revoke all on schema private from public, anon, authenticated;

  execute $fn$
    create or replace function private.dispatch_workflow(workflow text) returns bigint
    language plpgsql security definer set search_path = '' as $body$
    declare tok text; req bigint;
    begin
      if workflow not in ('hourly-tick.yml', 'daily-fetch.yml') then raise exception 'unknown workflow %', workflow; end if;
      select decrypted_secret into tok from vault.decrypted_secrets where name = 'github_dispatch_token';
      if tok is null then raise notice 'github_dispatch_token missing in vault'; return null; end if;
      select net.http_post(
        url := 'https://api.github.com/repos/chichinadzesab-maker/snidget/actions/workflows/' || workflow || '/dispatches',
        headers := jsonb_build_object('Authorization', 'Bearer ' || tok, 'Accept', 'application/vnd.github+json',
                                      'X-GitHub-Api-Version', '2022-11-28', 'User-Agent', 'snidget-cron', 'Content-Type', 'application/json'),
        body := '{"ref":"main"}'::jsonb,
        timeout_milliseconds := 10000) into req;
      return req;
    end $body$;
  $fn$;
  revoke all on function private.dispatch_workflow(text) from public, anon, authenticated;

  -- Same minutes as the workflow files (hourly at :17; daily at 10:07 UTC). Re-running replaces the jobs.
  perform cron.schedule('snidget-hourly-tick', '17 * * * *', $$select private.dispatch_workflow('hourly-tick.yml')$$);
  perform cron.schedule('snidget-daily-fetch', '7 10 * * *', $$select private.dispatch_workflow('daily-fetch.yml')$$);
end
$outer$;
