// Core data shapes. Everything is keyed by userId so the same engine can serve many users later.

export type Eligibility = 'yes' | 'maybe' | 'no';

/** How an application can be made.
 *  email       – the posting gives an address to send a CV to (agent can do it alone)
 *  public_form – an application form with no login (Greenhouse, Lever, ...)
 *  account     – needs a login on a platform (LinkedIn, Workday, OpenTrain, ...)
 *  unknown     – only an aggregator link; the user opens it */
export type ApplyChannel = 'email' | 'public_form' | 'account' | 'unknown';

export type WorkMode = 'remote' | 'hybrid' | 'onsite';

export interface Job {
  id: string; // `${source}:${sourceId}`
  workMode: WorkMode | 'unknown';
  source: string;
  sourceId: string;
  url: string; // listing URL on the source (always shown, sources require credit)
  applyUrl: string | null;
  applyEmail: string | null;
  title: string;
  company: string;
  locationText: string; // as written by the source
  countries: string[]; // explicit country restrictions, [] = none given
  employmentType: string | null;
  salary: string | null;
  description: string; // plain text
  postedAt: string | null; // ISO date
  dedupeKey: string;
}

export interface Profile {
  id: string;
  name: string;
  email: string;
  phone?: string;
  linkedin?: string;
  website?: string;
  location: { country: string; city?: string; utcOffset: number };
  cvFile: string; // file name inside the profile folder
  summary: string;
  education: string;
  experience: string[];
  skills: string[];
  /** Languages the user can work in (a job requiring another language is a real blocker). */
  languages: string[];
  targetRoles: string[];
  searchTerms: string[];
  preferences: {
    /** Which kinds of work the user wants. */
    workModes: WorkMode[];
    /** Extra countries where the user can work (has the right to work / will move).
     *  The home country (location.country) is always included. */
    countries: string[];
    /** @deprecated replaced by workModes; still read for old profiles */
    remoteOnly?: boolean;
    employmentTypes: string[];
    notes: string;
    avoidInTitle: string[];
  };
  application: { subjectTemplate: string; bodyTemplate: string };
  /** filled in by the loader */
  dir?: string;
}

export interface Settings {
  llm: { provider: 'anthropic' | 'claude-cli' | 'gemini'; model: string; batchSize: number; batch?: boolean };
  /** Bold mode: no "am I qualified enough?" filtering. Seniority, years of experience and degree
   *  requirements never block an application; only real blockers do (licence, language, work permit, scam). */
  bold: boolean;
  /** Stop the AI step once this many "apply" leads are found in one run. */
  dailyGoal: number;
  limits: {
    maxCandidatesPerRun: number;
    maxEmailsPerRun: number;
    minScore: number;
    maxJobAgeDays: number;
    /** At most this many leads from the same company per run (avoids looking like spam). */
    maxPerCompany: number;
  };
  /** 'show' = only list jobs in the app (no Gmail needed); 'draft' = also put email applications in
   *  Gmail Drafts for the user to send; 'send' = send email applications automatically. */
  applyMode: 'show' | 'draft' | 'send';
  emailReportToSelf: boolean;
  sources: Record<string, boolean>;
  /** Company job boards read by the "companies" source: ATS platform -> company slugs
   *  (greenhouse, lever, ashby, smartrecruiters, recruitee, workable, teamtailor, personio, breezy, bamboohr, rippling). */
  companies: Record<string, string[]>;
}

export interface MatchResult {
  jobId: string;
  score: number;
  verdict: 'apply' | 'maybe' | 'skip';
  eligibility: Eligibility;
  scamRisk: 'low' | 'medium' | 'high';
  reasons: string;
  missing: string;
}
