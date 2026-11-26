-- 0014: uptime watch with self-heal, run by Supabase (pg_cron + pg_net), independent of the Render server (2026-11-26).
-- Every 10 minutes: GET https://snidget.online/health (this also keeps the free Render server awake).
--   * 2 failed checks in a row  -> an "incident" starts, and Render's deploy hook is called ONCE (restart/redeploy).
--   * still down 15 minutes after that restart -> ONE alert email (Resend) + ONE GitHub issue "Snidget is down" (with the timeline).
--   * first good check afterwards -> incident closed; if an alert had gone out: "back up" email, issue comment + closed.
-- Everything is written to private.incidents / private.uptime_checks, so the lead can read the history at the start of each session.
-- Secrets live in Supabase Vault (never in git): 'resend_alert_key', 'render_deploy_hook', and the existing 'github_dispatch_token'
-- (the GitHub token needs "Issues: read and write" for the issue; without it the API answers 403, which is recorded in
-- incidents.issue_note, and the email still goes out). A missing secret is skipped silently (noted in incidents.notes).
-- Only on real Supabase: the local test database (PGlite) has no pg_cron / pg_net / vault, so this is skipped there.
do $outer$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net')
     or not exists (select 1 from pg_namespace where nspname = 'vault') then
    raise notice 'pg_cron / pg_net / vault not available: skipping the uptime watch setup';
    return;
  end if;

  create extension if not exists pg_cron;
  create extension if not exists pg_net;
  create schema if not exists private;
  revoke all on schema private from public, anon, authenticated;

  create table if not exists private.uptime_checks (
    id         bigint generated always as identity primary key,
    ts         timestamptz not null default now(),
    request_id bigint,
    ok         boolean,          -- null until the answer is in
    status     int,
    error      text
  );
  create index if not exists uptime_checks_ts_idx on private.uptime_checks (ts);

  create table if not exists private.incidents (
    id             bigint generated always as identity primary key,
    started_at     timestamptz not null,   -- time of the first failed check
    restart_at     timestamptz,            -- when the deploy hook was called (null: no hook configured)
    restart_req    bigint,
    restart_status text,                   -- HTTP status Render answered
    alerted_at     timestamptz,            -- email + GitHub issue sent
    issue_req      bigint,
    issue_number   int,
    issue_node     text,                   -- GitHub GraphQL id, needed to close the issue (pg_net cannot send PATCH)
    issue_note     text,                   -- e.g. 'created #12' or 'GitHub answered 403 (token lacks Issues permission)'
    recovered_at   timestamptz,
    notes          text not null default ''
  );
  alter table private.uptime_checks enable row level security;
  alter table private.incidents enable row level security;
  revoke all on private.uptime_checks, private.incidents from public, anon, authenticated;

  execute $fn$
    create or replace function private.vault_secret(secret_name text) returns text
    language sql security definer set search_path = '' as $body$
      select decrypted_secret from vault.decrypted_secrets where name = secret_name limit 1
    $body$;
  $fn$;
  revoke all on function private.vault_secret(text) from public, anon, authenticated;

  execute $fn$
    create or replace function private.uptime_timeline(inc_id bigint) returns text
    language plpgsql security definer set search_path = '' as $body$
    declare i private.incidents%rowtype; t text; c record;
    begin
      select * into i from private.incidents where id = inc_id;
      t := 'First failed check: ' || to_char(i.started_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC' || E'\n';
      if i.restart_at is not null then
        t := t || 'Automatic restart (Render deploy hook) at ' || to_char(i.restart_at at time zone 'UTC', 'HH24:MI') || ' UTC, Render answered: ' || coalesce(i.restart_status, 'no answer yet') || E'\n';
      else
        t := t || 'No automatic restart was made (render_deploy_hook missing in Vault, or not needed).' || E'\n';
      end if;
      t := t || E'Latest checks (UTC):\n';
      for c in select ts, status, error, ok from private.uptime_checks order by ts desc limit 6 loop
        t := t || '  ' || to_char(c.ts at time zone 'UTC', 'HH24:MI') || '  ' ||
             case when c.ok is null then 'waiting' when c.ok then 'ok ' || coalesce(c.status::text, '') else 'FAILED ' || coalesce(c.status::text, '') || ' ' || coalesce(c.error, '') end || E'\n';
      end loop;
      return t;
    end $body$;
  $fn$;
  revoke all on function private.uptime_timeline(bigint) from public, anon, authenticated;

  execute $fn$
    create or replace function private.uptime_email(subject text, body text) returns void
    language plpgsql security definer set search_path = '' as $body$
    declare k text := private.vault_secret('resend_alert_key');
    begin
      if k is null then raise notice 'resend_alert_key missing in vault'; return; end if;
      perform net.http_post(
        url := 'https://api.resend.com/emails',
        body := jsonb_build_object('from', 'Snidget alerts <hello@snidget.online>', 'to', jsonb_build_array('hello@snidget.online'), 'subject', subject, 'text', body),
        headers := jsonb_build_object('Authorization', 'Bearer ' || k, 'Content-Type', 'application/json', 'User-Agent', 'snidget-uptime'),
        timeout_milliseconds := 15000);
    end $body$;
  $fn$;
  revoke all on function private.uptime_email(text, text) from public, anon, authenticated;

  execute $fn$
    create or replace function private.uptime_tick() returns void
    language plpgsql security definer set search_path = '' as $body$
    declare
      inc private.incidents%rowtype; last2 boolean[]; hook text; gh text; req bigint; rec record;
      repo constant text := 'chichinadzesab-maker/snidget';
      gh_headers jsonb;
    begin
      -- 1. Read the answers of earlier checks (pg_net answers arrive later, in net._http_response).
      update private.uptime_checks c
         set status = x.status_code,
             error = coalesce(x.error_msg, case when x.timed_out then 'timed out' end),
             ok = (coalesce(x.status_code, 0) between 200 and 299 and x.error_msg is null and not coalesce(x.timed_out, false))
        from net._http_response x where c.ok is null and x.id = c.request_id;
      update private.uptime_checks set ok = false, error = 'no answer after 3 minutes' where ok is null and ts < now() - interval '3 minutes';
      delete from private.uptime_checks where ts < now() - interval '14 days';

      -- 2. Answers for the restart call and the GitHub issue of open incidents.
      update private.incidents i set restart_status = coalesce(x.status_code::text, x.error_msg, 'no status')
        from net._http_response x where i.restart_req = x.id and i.restart_status is null;
      for rec in select i.id, x.status_code, x.content, x.error_msg from private.incidents i join net._http_response x on x.id = i.issue_req
               where i.issue_number is null and i.issue_note is null loop
        begin
          if rec.status_code = 201 then
            update private.incidents set issue_number = (rec.content::jsonb ->> 'number')::int, issue_node = rec.content::jsonb ->> 'node_id', issue_note = 'created #' || (rec.content::jsonb ->> 'number') where id = rec.id;
          else
            update private.incidents set issue_note = 'GitHub answered ' || coalesce(rec.status_code::text, rec.error_msg, '?')
              || case when rec.status_code in (401, 403, 404) then ' (the token probably lacks the "Issues: read and write" permission)' else '' end where id = rec.id;
          end if;
        exception when others then
          update private.incidents set issue_note = 'could not read the GitHub answer' where id = rec.id;
        end;
      end loop;

      -- 3. The state machine.
      select array_agg(ok order by ts desc) into last2 from (select ok, ts from private.uptime_checks where ok is not null order by ts desc limit 2) s;
      select * into inc from private.incidents where recovered_at is null order by id desc limit 1;

      if inc.id is null and coalesce(array_length(last2, 1), 0) = 2 and not last2[1] and not last2[2] then
        insert into private.incidents (started_at, notes)
          values ((select min(ts) from (select ts from private.uptime_checks where ok is not null order by ts desc limit 2) f), 'two failed checks in a row; ')
          returning * into inc;
        hook := private.vault_secret('render_deploy_hook');
        if hook is null then
          update private.incidents set notes = notes || 'no render_deploy_hook in Vault, no automatic restart; ' where id = inc.id;
        else
          select net.http_get(url := hook, timeout_milliseconds := 20000) into req;
          update private.incidents set restart_at = now(), restart_req = req, notes = notes || 'restart requested; ' where id = inc.id;
        end if;
        select * into inc from private.incidents where id = inc.id;
      end if;

      if inc.id is not null then
        if coalesce(last2[1], false) then
          -- Recovered.
          update private.incidents set recovered_at = now(), notes = notes || 'recovered' || case when inc.alerted_at is null then ' without an alert (the restart helped); ' else '; ' end where id = inc.id;
          if inc.alerted_at is not null then
            perform private.uptime_email('Snidget is back up', 'Snidget answers again (checked ' || to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || E' UTC).\n\n' || private.uptime_timeline(inc.id));
            gh := private.vault_secret('github_dispatch_token');
            if gh is not null and inc.issue_number is not null then
              gh_headers := jsonb_build_object('Authorization', 'Bearer ' || gh, 'Accept', 'application/vnd.github+json', 'X-GitHub-Api-Version', '2022-11-28', 'User-Agent', 'snidget-uptime', 'Content-Type', 'application/json');
              perform net.http_post(url := 'https://api.github.com/repos/' || repo || '/issues/' || inc.issue_number || '/comments',
                body := jsonb_build_object('body', 'Back up at ' || to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || E' UTC.\n\n' || private.uptime_timeline(inc.id)), headers := gh_headers, timeout_milliseconds := 15000);
              if inc.issue_node is not null then -- closing needs PATCH, which pg_net cannot send: use the GraphQL mutation
                perform net.http_post(url := 'https://api.github.com/graphql',
                  body := jsonb_build_object('query', 'mutation { closeIssue(input: {issueId: "' || inc.issue_node || '"}) { issue { number } } }'), headers := gh_headers, timeout_milliseconds := 15000);
              end if;
            end if;
          end if;
        elsif inc.alerted_at is null and now() >= coalesce(inc.restart_at + interval '15 minutes', inc.started_at) then
          -- Still down 15 minutes after the restart (or there was no restart to wait for): tell the owner and open the issue, once.
          update private.incidents set alerted_at = now(), notes = notes || 'alert sent; ' where id = inc.id;
          perform private.uptime_email('Snidget is down', 'The website has not answered for a while' || case when inc.restart_at is not null then ' and a restart did not help' else '' end || E'.\n\n' || private.uptime_timeline(inc.id)
            || E'\nThe lead (Claude) reads this at the start of the next session; GitHub issue: see the repo.');
          gh := private.vault_secret('github_dispatch_token');
          if gh is not null then
            select net.http_post(url := 'https://api.github.com/repos/' || repo || '/issues',
              body := jsonb_build_object('title', chr(128680) || ' Snidget is down', 'body', private.uptime_timeline(inc.id)),
              headers := jsonb_build_object('Authorization', 'Bearer ' || gh, 'Accept', 'application/vnd.github+json', 'X-GitHub-Api-Version', '2022-11-28', 'User-Agent', 'snidget-uptime', 'Content-Type', 'application/json'),
              timeout_milliseconds := 15000) into req;
            update private.incidents set issue_req = req where id = inc.id;
          end if;
        end if;
      end if;

      -- 4. Start the next check.
      select net.http_get(url := 'https://snidget.online/health', timeout_milliseconds := 30000) into req;
      insert into private.uptime_checks (request_id) values (req);
    end $body$;
  $fn$;
  revoke all on function private.uptime_tick() from public, anon, authenticated;

  perform cron.schedule('snidget-uptime', '*/10 * * * *', $$select private.uptime_tick()$$);
end
$outer$;
