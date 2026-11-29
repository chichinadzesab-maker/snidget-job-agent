import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DEFAULT_COMPANIES } from '../../src/sources/company-list.ts';
import type { Job, Profile, Settings, WorkMode } from '../../src/types.ts';

// Row <-> object mappers: database rows become the same Profile / Settings / Job objects the
// local app uses, so prefilter.ts, match.ts, report.ts run unchanged.

export interface PlanRow {
  id: string; name: string; price_cents: number;
  max_candidates_per_day: number; max_ai_jobs_per_day: number; max_drafts_per_day: number;
  max_sends_per_day: number; allow_gmail: boolean; allow_custom_sources: boolean; runs_per_day: number;
  /** 0016. null/undefined = no limit. total_runs: searches in total (Free: 3); results_per_run: jobs shown per search
   *  (Free: 20, the rest locked); allow_schedule: daily automatic search + daily email (Free: false). */
  total_runs?: number | null; results_per_run?: number | null; allow_schedule?: boolean;
}
export interface UsageRow { candidates: number; ai_jobs: number; drafts: number; sends: number }

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : []);
/** Control characters (except tab and newline) are dropped: Postgres refuses NUL (0x00), and the others only cause trouble. */
const clean = (v: string) => v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
const str = (v: unknown, max = 5000): string => (typeof v === 'string' ? clean(v).slice(0, max) : '');
const WORK_MODES: WorkMode[] = ['remote', 'hybrid', 'onsite'];

export function profileFromRow(r: any): Profile {
  return {
    id: r.id,
    name: r.name ?? '',
    email: r.email ?? '',
    phone: r.phone ?? undefined,
    linkedin: r.linkedin ?? undefined,
    website: r.website ?? undefined,
    location: { country: r.country ?? '', city: r.city ?? undefined, utcOffset: Number(r.utc_offset ?? 0) },
    cvFile: 'cv.pdf',
    summary: r.summary ?? '',
    education: r.education ?? '',
    experience: r.experience ?? [],
    skills: r.skills ?? [],
    languages: r.languages?.length ? r.languages : ['English'],
    targetRoles: r.target_roles ?? [],
    searchTerms: r.search_terms ?? [],
    preferences: {
      workModes: r.work_modes?.length ? r.work_modes : ['remote'],
      countries: r.extra_countries ?? [],
      employmentTypes: r.employment_types ?? [],
      notes: r.notes ?? '',
      avoidInTitle: r.avoid_in_title ?? [],
    },
    application: { subjectTemplate: r.subject_template ?? '', bodyTemplate: r.body_template ?? '' },
  };
}

/** Profile JSON from the browser -> column values (validated, size-capped). */
export function profileToRow(p: any): Record<string, unknown> {
  const prefs = p?.preferences ?? {};
  const loc = p?.location ?? {};
  const modes = arr(prefs.workModes).filter((m): m is WorkMode => WORK_MODES.includes(m as WorkMode));
  const cap = (a: string[], n = 100) => a.slice(0, n).map((s) => clean(String(s)).trim().slice(0, 300)).filter(Boolean);
  return {
    name: str(p?.name, 200), phone: str(p?.phone, 100) || null, linkedin: str(p?.linkedin, 500) || null,
    website: str(p?.website, 500) || null, country: str(loc.country, 100), city: str(loc.city, 100) || null,
    utc_offset: Number.isFinite(Number(loc.utcOffset)) ? Math.max(-14, Math.min(14, Number(loc.utcOffset))) : 0,
    summary: str(p?.summary, 4000), education: str(p?.education, 4000),
    experience: cap(arr(p?.experience), 50), skills: cap(arr(p?.skills)), languages: cap(arr(p?.languages), 20).length ? cap(arr(p?.languages), 20) : ['English'],
    target_roles: cap(arr(p?.targetRoles)), search_terms: cap(arr(p?.searchTerms), 40),
    work_modes: modes.length ? modes : ['remote'], extra_countries: cap(arr(prefs.countries), 50),
    employment_types: cap(arr(prefs.employmentTypes), 20), notes: str(prefs.notes, 2000),
    avoid_in_title: cap(arr(prefs.avoidInTitle), 50),
    subject_template: str(p?.application?.subjectTemplate, 300), body_template: str(p?.application?.bodyTemplate, 5000),
    onboarding_done: true,
  };
}

/** Same defaults as the local app (src/config.ts), minus the AI choice which the server makes. */
export function settingsFromRow(r: any, ai: { provider: Settings['llm']['provider']; model: string; chunkSize: number }): Settings {
  const userCompanies = (r.companies ?? {}) as Record<string, string[]>;
  const companies: Record<string, string[]> = {};
  const defaults = DEFAULT_COMPANIES as Record<string, string[]>;
  for (const k of new Set([...Object.keys(defaults), ...Object.keys(userCompanies)])) {
    companies[k] = [...new Set([...(defaults[k] ?? []), ...(userCompanies[k] ?? [])])].filter((slug) => /^[A-Za-z0-9._-]+$/.test(slug));
  }
  return {
    llm: { provider: ai.provider, model: ai.model, batchSize: ai.chunkSize },
    bold: r.bold ?? true,
    dailyGoal: r.daily_goal ?? 100,
    limits: {
      maxCandidatesPerRun: r.max_candidates_per_run ?? 400,
      maxEmailsPerRun: r.max_emails_per_run ?? 20,
      minScore: r.min_score ?? 60,
      maxJobAgeDays: r.max_job_age_days ?? 45,
      maxPerCompany: r.max_per_company ?? 3,
    },
    applyMode: r.apply_mode ?? 'show',
    emailReportToSelf: r.email_report_to_self ?? true,
    // Freelancer.com terms forbid automated access (research_notes/night/source-terms.md): always off.
    sources: { ...(r.sources ?? {}), freelancer: false },
    companies,
  };
}

const clampInt = (v: unknown, lo: number, hi: number, d: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
};

/** Settings JSON from the browser -> column values. Returns which fields were lowered to fit the plan. */
export function settingsToRow(s: any, plan: PlanRow, gmailOn: boolean): { row: Record<string, unknown>; clamped: string[] } {
  const clamped: string[] = [];
  const l = s?.limits ?? {};
  let maxCand = clampInt(l.maxCandidatesPerRun, 1, 2000, 400);
  if (maxCand > plan.max_candidates_per_day) { maxCand = plan.max_candidates_per_day; clamped.push('limits.maxCandidatesPerRun'); }
  let maxEmails = clampInt(l.maxEmailsPerRun, 0, 100, 20);
  const emailCap = Math.max(plan.max_drafts_per_day, plan.max_sends_per_day);
  if (maxEmails > emailCap) { maxEmails = emailCap; clamped.push('limits.maxEmailsPerRun'); }
  let applyMode = ['show', 'draft', 'send'].includes(s?.applyMode) ? s.applyMode : 'show';
  if (applyMode === 'draft' && !(plan.allow_gmail && gmailOn)) { applyMode = 'show'; clamped.push('applyMode'); }
  if (applyMode === 'send' && !(plan.allow_gmail && gmailOn && plan.max_sends_per_day > 0)) { applyMode = plan.allow_gmail && gmailOn ? 'draft' : 'show'; clamped.push('applyMode'); }
  const sources: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(s?.sources ?? {})) if (/^[\w-]{1,40}$/.test(k)) sources[k] = v !== false;
  return {
    row: {
      bold: s?.bold !== false,
      daily_goal: clampInt(s?.dailyGoal, 1, 1000, 100),
      max_candidates_per_run: maxCand,
      max_emails_per_run: maxEmails,
      min_score: clampInt(l.minScore, 0, 100, 60),
      max_job_age_days: clampInt(l.maxJobAgeDays, 1, 365, 45),
      max_per_company: clampInt(l.maxPerCompany, 1, 50, 3),
      apply_mode: applyMode,
      email_report_to_self: s?.emailReportToSelf !== false,
      sources,
    },
    clamped,
  };
}

/** Server-side limits for one run: user settings can never exceed the plan or what is left today. */
export function clampToPlan(s: Settings, plan: PlanRow, usage: UsageRow, gmailOn: boolean): { settings: Settings; aiAllowance: number } {
  const candLeft = Math.max(0, plan.max_candidates_per_day - usage.candidates);
  const aiLeft = Math.max(0, plan.max_ai_jobs_per_day - usage.ai_jobs);
  let applyMode = s.applyMode;
  if (applyMode !== 'show' && !(plan.allow_gmail && gmailOn)) applyMode = 'show';
  if (applyMode === 'send' && plan.max_sends_per_day <= 0) applyMode = 'draft';
  const companies = plan.allow_custom_sources ? s.companies : Object.fromEntries(
    Object.entries(DEFAULT_COMPANIES as Record<string, string[]>).map(([k, v]) => [k, [...v]]));
  return {
    settings: {
      ...s,
      applyMode,
      companies,
      limits: { ...s.limits, maxCandidatesPerRun: Math.min(s.limits.maxCandidatesPerRun, candLeft) },
    },
    aiAllowance: Math.min(aiLeft, candLeft),
  };
}

/** Changes to these make jobs dropped by the free rules worth re-checking. */
/** Bump when the free prefilter rules change, so every user gets one full re-check with the new rules. */
const PREFILTER_VERSION = 2;

export function prefilterHash(p: Profile, s: Settings): string {
  const key = JSON.stringify([PREFILTER_VERSION, p.location, p.languages, p.targetRoles, p.searchTerms, p.skills, p.preferences, s.bold, s.limits.maxJobAgeDays]);
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export function jobFromRow(r: any): Job {
  const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d ? String(d) : null);
  return {
    id: r.id, workMode: r.work_mode ?? 'unknown', source: r.source, sourceId: r.source_id, url: r.url,
    applyUrl: r.apply_url, applyEmail: r.apply_email, title: r.title, company: r.company,
    locationText: r.location_text ?? '', countries: r.countries ?? [], employmentType: r.employment_type,
    salary: r.salary, description: r.description_z ? zlib.inflateRawSync(r.description_z).toString('utf8') : r.description ?? '', postedAt: iso(r.posted_at), dedupeKey: r.dedupe_key,
  };
}

/** Public plan shape for the browser. */
export function planOut(p: PlanRow) {
  return {
    id: p.id, name: p.name, priceCents: p.price_cents, maxCandidatesPerDay: p.max_candidates_per_day,
    maxAiJobsPerDay: p.max_ai_jobs_per_day, maxDraftsPerDay: p.max_drafts_per_day, maxSendsPerDay: p.max_sends_per_day,
    allowGmail: p.allow_gmail, allowCustomSources: p.allow_custom_sources, runsPerDay: p.runs_per_day,
    totalRuns: p.total_runs ?? null, resultsPerRun: p.results_per_run ?? null, allowSchedule: p.allow_schedule !== false,
  };
}
