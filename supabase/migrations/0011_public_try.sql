-- Public "try it now" search on the landing page (2026-11-26): title matching with regex on ~75k+ jobs.
-- A trigram index makes those title searches fast. Only where pg_trgm exists: the local test database (PGlite) may
-- not have it, and then the query still works (a sequential scan over a few thousand rows is fine there).
do $outer$
declare
  ext_schema text;
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_trgm') then
    raise notice 'pg_trgm not available: skipping the title trigram index';
    return;
  end if;
  ext_schema := case when exists (select 1 from pg_namespace where nspname = 'extensions') then 'extensions' else 'public' end;
  execute format('create extension if not exists pg_trgm with schema %I', ext_schema);
  execute format('create index if not exists jobs_title_trgm on public.jobs using gin (title %I.gin_trgm_ops)', ext_schema);
end
$outer$;
