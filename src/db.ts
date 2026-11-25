import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { DATA_DIR, ensureDir } from './paths.ts';
import type { ApplyChannel, Job, MatchResult } from './types.ts';

export type DB = DatabaseSync;

export function openDb(file = path.join(ensureDir(DATA_DIR), 'job-agent.db')): DB {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, url TEXT NOT NULL,
      apply_url TEXT, apply_email TEXT, title TEXT NOT NULL, company TEXT NOT NULL,
      location_text TEXT, countries TEXT, employment_type TEXT, salary TEXT, description TEXT,
      posted_at TEXT, dedupe_key TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_dedupe ON jobs(dedupe_key);
    CREATE TABLE IF NOT EXISTS matches (
      user_id TEXT NOT NULL, job_id TEXT NOT NULL, rule_eligibility TEXT, prefilter_score REAL,
      score INTEGER, verdict TEXT NOT NULL, eligibility TEXT, scam_risk TEXT, reasons TEXT,
      missing TEXT, model TEXT, run_id INTEGER, created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, job_id)
    );
    CREATE TABLE IF NOT EXISTS applications (
      user_id TEXT NOT NULL, job_id TEXT NOT NULL, channel TEXT NOT NULL, status TEXT NOT NULL,
      target TEXT, gmail_id TEXT, run_id INTEGER, created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, job_id)
    );
    CREATE TABLE IF NOT EXISTS marks (
      user_id TEXT NOT NULL, job_id TEXT NOT NULL, mark TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, job_id)
    );
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, started_at TEXT NOT NULL,
      finished_at TEXT, stats TEXT
    );
  `);
  // Migrations for databases created by older versions.
  const cols = (db.prepare('PRAGMA table_info(jobs)').all() as any[]).map((c) => c.name);
  if (!cols.includes('work_mode')) db.exec(`ALTER TABLE jobs ADD COLUMN work_mode TEXT DEFAULT 'remote'`);
  return db;
}

const now = () => new Date().toISOString();

export function upsertJobs(db: DB, jobs: Job[]): { added: number; seen: number; duplicates: number } {
  const getById = db.prepare('SELECT id FROM jobs WHERE id = ?');
  const getByKey = db.prepare('SELECT id FROM jobs WHERE dedupe_key = ? AND id <> ? LIMIT 1');
  const touch = db.prepare('UPDATE jobs SET last_seen = ? WHERE id = ?');
  const insert = db.prepare(`INSERT INTO jobs (id, source, source_id, url, apply_url, apply_email, title,
      company, location_text, countries, employment_type, salary, description, posted_at, dedupe_key,
      first_seen, last_seen, work_mode) VALUES
    (:id,:source,:source_id,:url,:apply_url,:apply_email,:title,:company,:location_text,:countries,
     :employment_type,:salary,:description,:posted_at,:dedupe_key,:t,:t,:work_mode)`);
  let added = 0, seen = 0, duplicates = 0;
  const t = now();
  db.exec('BEGIN');
  try {
    for (const j of jobs) {
      if (getById.get(j.id)) { touch.run(t, j.id); seen++; continue; }
      if (getByKey.get(j.dedupeKey, j.id)) { duplicates++; continue; }
      insert.run({
        id: j.id, source: j.source, source_id: j.sourceId, url: j.url, apply_url: j.applyUrl,
        apply_email: j.applyEmail, title: j.title, company: j.company, location_text: j.locationText,
        countries: JSON.stringify(j.countries), employment_type: j.employmentType, salary: j.salary,
        description: j.description, posted_at: j.postedAt, dedupe_key: j.dedupeKey, t,
        work_mode: j.workMode,
      });
      added++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { added, seen, duplicates };
}

export function rowToJob(r: any): Job {
  return {
    id: r.id, workMode: r.work_mode ?? 'unknown', source: r.source, sourceId: r.source_id, url: r.url, applyUrl: r.apply_url,
    applyEmail: r.apply_email, title: r.title, company: r.company, locationText: r.location_text ?? '',
    countries: JSON.parse(r.countries ?? '[]'), employmentType: r.employment_type, salary: r.salary,
    description: r.description ?? '', postedAt: r.posted_at, dedupeKey: r.dedupe_key,
  };
}

/** Jobs the AI has not judged yet. Jobs dropped by the free rules are re-checked every run,
 *  so changing work type, countries or bold mode takes effect immediately. */
export function pendingJobs(db: DB, userId: string): Job[] {
  return db
    .prepare(`SELECT j.* FROM jobs j LEFT JOIN matches m ON m.job_id = j.id AND m.user_id = ?
              WHERE m.job_id IS NULL OR m.verdict = 'filtered'`)
    .all(userId)
    .map(rowToJob);
}

/** Lets the AI judge skipped jobs again (used when bold mode is switched on). */
export function forgetSkipped(db: DB, userId: string): number {
  return Number(db.prepare(`DELETE FROM matches WHERE user_id = ? AND verdict = 'skip'`).run(userId).changes);
}

export function saveFiltered(db: DB, userId: string, runId: number, jobId: string, ruleElig: string, reason: string) {
  db.prepare(`INSERT OR REPLACE INTO matches (user_id, job_id, rule_eligibility, verdict, reasons, run_id, created_at)
              VALUES (?, ?, ?, 'filtered', ?, ?, ?)`).run(userId, jobId, ruleElig, reason, runId, now());
}

export function saveMatch(db: DB, userId: string, runId: number, m: MatchResult, extra: { ruleElig: string; prefilterScore: number; model: string }) {
  db.prepare(`INSERT OR REPLACE INTO matches VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    userId, m.jobId, extra.ruleElig, extra.prefilterScore, m.score, m.verdict, m.eligibility,
    m.scamRisk, m.reasons, m.missing, extra.model, runId, now(),
  );
}

/** includeListed: also return email jobs that were only listed earlier (Gmail turned on since). */
export function matchesToApply(db: DB, userId: string, minScore: number, includeListed = false): Array<{ job: Job; score: number }> {
  return db
    .prepare(`SELECT j.*, m.score AS m_score FROM matches m JOIN jobs j ON j.id = m.job_id
              LEFT JOIN applications a ON a.user_id = m.user_id AND a.job_id = m.job_id
              LEFT JOIN marks k ON k.user_id = m.user_id AND k.job_id = m.job_id
              WHERE m.user_id = ? AND m.verdict = 'apply' AND m.score >= ? AND m.eligibility <> 'no'
                AND m.scam_risk = 'low' AND (a.job_id IS NULL OR (? = 1 AND a.status = 'listed')) AND k.job_id IS NULL
              ORDER BY m.score DESC`)
    .all(userId, minScore, includeListed ? 1 : 0)
    .map((r: any) => ({ job: rowToJob(r), score: r.m_score }));
}

export function saveApplication(db: DB, userId: string, runId: number, jobId: string, channel: ApplyChannel, status: string, target: string | null, gmailId: string | null = null) {
  db.prepare(`INSERT OR REPLACE INTO applications VALUES (?,?,?,?,?,?,?,?)`).run(
    userId, jobId, channel, status, target, gmailId, runId, now(),
  );
}

export interface ReportRow {
  job: Job; score: number; verdict: string; eligibility: string; scamRisk: string;
  reasons: string; missing: string; channel: ApplyChannel | null; status: string | null;
  target: string | null; runId: number; mark: string | null; foundAt: string;
}

export function reportRows(db: DB, userId: string, fromRunId: number): ReportRow[] {
  return db
    .prepare(`SELECT j.*, m.score AS m_score, m.verdict AS m_verdict, m.eligibility AS m_elig,
                     m.scam_risk AS m_scam, m.reasons AS m_reasons, m.missing AS m_missing, m.run_id AS m_run,
                     m.created_at AS m_created,
                     a.channel AS a_channel, a.status AS a_status, a.target AS a_target, k.mark AS k_mark
              FROM matches m JOIN jobs j ON j.id = m.job_id
              LEFT JOIN applications a ON a.user_id = m.user_id AND a.job_id = m.job_id
              LEFT JOIN marks k ON k.user_id = m.user_id AND k.job_id = m.job_id
              WHERE m.user_id = ? AND m.verdict IN ('apply','maybe') AND m.run_id >= ?
              ORDER BY m.score DESC`)
    .all(userId, fromRunId)
    .map((r: any) => ({
      job: rowToJob(r), score: r.m_score, verdict: r.m_verdict, eligibility: r.m_elig,
      scamRisk: r.m_scam, reasons: r.m_reasons ?? '', missing: r.m_missing ?? '',
      channel: r.a_channel, status: r.a_status, target: r.a_target, runId: r.m_run,
      mark: r.k_mark, foundAt: r.m_created,
    }));
}

/** User's own tracking: application stage ('applied' → 'interviewing' → 'offer' / 'rejected') or 'hidden' (not interested). */
export type Mark = 'applied' | 'interviewing' | 'offer' | 'rejected' | 'hidden';
export function setMark(db: DB, userId: string, jobId: string, mark: Mark | null) {
  if (!mark) db.prepare('DELETE FROM marks WHERE user_id = ? AND job_id = ?').run(userId, jobId);
  else db.prepare('INSERT OR REPLACE INTO marks VALUES (?,?,?,?)').run(userId, jobId, mark, now());
}

export function lastRun(db: DB, userId: string): { finishedAt: string | null; stats: any } | null {
  const r: any = db.prepare('SELECT * FROM runs WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
  return r ? { finishedAt: r.finished_at, stats: r.stats ? JSON.parse(r.stats) : null } : null;
}

export function startRun(db: DB, userId: string): number {
  const r = db.prepare('INSERT INTO runs (user_id, started_at) VALUES (?, ?)').run(userId, now());
  return Number(r.lastInsertRowid);
}

export function finishRun(db: DB, runId: number, stats: object) {
  db.prepare('UPDATE runs SET finished_at = ?, stats = ? WHERE id = ?').run(now(), JSON.stringify(stats), runId);
}

/** minScore: the user's minimum match score; 'apply' below it counts as a maybe (see isGoodFit in report.ts). */
export function totals(db: DB, userId: string, minScore = 0) {
  const q = (sql: string, ...more: number[]) => (db.prepare(sql).get(userId, ...more) as any).n as number;
  return {
    jobsInDb: (db.prepare('SELECT COUNT(*) n FROM jobs').get() as any).n as number,
    evaluated: q(`SELECT COUNT(*) n FROM matches WHERE user_id = ? AND verdict <> 'filtered'`),
    fits: q(`SELECT COUNT(*) n FROM matches WHERE user_id = ? AND verdict = 'apply' AND COALESCE(score, 0) >= ?`, minScore),
    maybes: q(`SELECT COUNT(*) n FROM matches WHERE user_id = ? AND (verdict = 'maybe' OR (verdict = 'apply' AND COALESCE(score, 0) < ?))`, minScore),
    drafted: q(`SELECT COUNT(*) n FROM applications WHERE user_id = ? AND status IN ('drafted','sent')`),
  };
}
