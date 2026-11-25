import type { Config } from './config.ts';
import type { Q } from './db.ts';

// Free-tier guards that need the database: AI spend this month and emails sent today / this month.

/** Estimated AI cost of this calendar month (UTC) from the token counters. Message Batches cost half. */
export async function aiSpendThisMonth(q: Q, cfg: Config): Promise<number> {
  const r = await q.query(`select coalesce(sum(ai_input_tokens), 0)::float8 i, coalesce(sum(ai_output_tokens), 0)::float8 o
    from public.usage_counters where day >= date_trunc('month', now() at time zone 'utc')::date`);
  const { i, o } = r.rows[0];
  const usd = (i * cfg.ai.priceInPerMTok + o * cfg.ai.priceOutPerMTok) / 1e6;
  return cfg.ai.batch ? usd / 2 : usd;
}

export async function aiBudgetState(q: Q, cfg: Config): Promise<{ spentUsd: number; budgetUsd: number; paused: boolean }> {
  const budgetUsd = cfg.ai.monthlyBudgetUsd;
  const spentUsd = await aiSpendThisMonth(q, cfg);
  return { spentUsd, budgetUsd, paused: budgetUsd > 0 && spentUsd >= budgetUsd };
}

/** Emails handed to the provider today (UTC) and this month. Failed sends do not count (the provider refused them). */
export async function emailCounts(q: Q): Promise<{ today: number; month: number }> {
  const r = await q.query(`select
      count(*) filter (where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')::int today,
      count(*)::int mon
    from public.email_log where status in ('sent', 'outbox')
      and created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'`);
  return { today: r.rows[0].today, month: r.rows[0].mon };
}

/** Sign-in emails always have priority: they may use the whole provider limit. */
export async function canSendLogin(q: Q, cfg: Config): Promise<boolean> {
  const c = await emailCounts(q);
  return c.today < cfg.email.dailyHard && c.month < cfg.email.monthlyHard;
}

/** Digests stop early, so there is always room for sign-in emails. */
export async function canSendDigest(q: Q, cfg: Config): Promise<boolean> {
  const c = await emailCounts(q);
  return c.today < Math.min(cfg.email.dailyCap, cfg.email.dailyHard) - cfg.email.loginReserve && c.month < cfg.email.monthlyCap;
}
