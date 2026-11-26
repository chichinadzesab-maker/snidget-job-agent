-- 0012: thumbs up / down on job matches (Snidget learns the user's taste) + the date a job was first marked applied
-- (for the gentle weekly progress on Home). Server: server/src/feedback.ts. Notes: docs/FEATURES-FEEDBACK-BADGES.md.

-- One vote per user and job. Title, company and location are copied in, so the taste survives the cleanup of old
-- jobs (that is also why job_id has no foreign key: the shared jobs table is pruned, the user's taste is not).
create table if not exists public.match_feedback (
  user_id    uuid not null references auth.users(id) on delete cascade,
  job_id     text not null check (length(job_id) between 1 and 300),
  vote       text not null check (vote in ('up', 'down')),
  reason     text check (reason in ('level', 'field', 'location', 'company')),
  title      text not null default '' check (length(title) <= 300),
  company    text not null default '' check (length(company) <= 200),
  location   text not null default '' check (length(location) <= 300),
  created_at timestamptz not null default now(),
  primary key (user_id, job_id)
);
create index if not exists match_feedback_recent_idx on public.match_feedback (user_id, created_at desc);

-- Same rules as the other user tables: the browser may only READ its own rows; every write goes through the server.
alter table public.match_feedback enable row level security;
drop policy if exists match_feedback_own_read on public.match_feedback;
create policy match_feedback_own_read on public.match_feedback for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.match_feedback from anon, authenticated;
grant select on public.match_feedback to authenticated;
grant all on public.match_feedback to service_role;

-- marks.created_at moves on every stage change (applied -> interviewing), so it can't say WHEN the user applied.
-- applied_at is set once, the first time a job gets a tracking mark, and kept through stage changes.
alter table public.marks add column if not exists applied_at timestamptz;
update public.marks set applied_at = created_at where applied_at is null and mark <> 'hidden';

create or replace function public.marks_keep_applied_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- An update that does not name applied_at carries the old value in NEW, so stage changes keep the first date.
  if new.mark <> 'hidden' then
    new.applied_at := coalesce(new.applied_at, now());
  elsif tg_op = 'INSERT' then
    new.applied_at := null; -- hidden without ever applying
  end if;
  return new;
end $$;
revoke execute on function public.marks_keep_applied_at() from public, anon, authenticated;

drop trigger if exists marks_applied_at on public.marks;
create trigger marks_applied_at before insert or update on public.marks
  for each row execute function public.marks_keep_applied_at();
