-- QA / security review 2026-11-25.
-- The browser never writes tables directly: every change goes through the server API, which checks sizes and
-- plan limits (server/src/mappers.ts). The anon key is public (it is sent to the login page), so with a user's
-- own access token anyone could call Supabase's REST API directly and, with the old grants:
--   * write a huge profile (summary/notes of megabytes) that is then sent with every AI request (AI cost abuse),
--   * insert many queued runs, or cv_files rows pointing at any path inside their own folder.
-- From now on browser roles may only READ their own rows (the row-level policies stay as they are).
revoke insert, update, delete on public.profiles, public.user_settings, public.marks, public.cv_files, public.runs
  from anon, authenticated;
