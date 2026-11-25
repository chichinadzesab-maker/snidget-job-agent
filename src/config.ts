import fs from 'node:fs';
import path from 'node:path';
import { PROFILES_DIR, SETTINGS_FILE } from './paths.ts';
import type { Profile, Settings } from './types.ts';
import { DEFAULT_COMPANIES } from './sources/company-list.ts';

const DEFAULT_SETTINGS: Settings = {
  // New users: cheapest Claude model, bold mode (show many options, the user decides), jobs only shown in the app.
  llm: { provider: 'anthropic', model: 'claude-haiku-5-5', batchSize: 15 },
  bold: true,
  dailyGoal: 100,
  limits: { maxCandidatesPerRun: 400, maxEmailsPerRun: 20, minScore: 60, maxJobAgeDays: 45, maxPerCompany: 3 },
  applyMode: 'show',
  emailReportToSelf: true,
  sources: {
    himalayas: true, workable: true, jobsge: true, companies: true,
    remotive: true, remoteok: true, jobicy: true, arbeitnow: true,
    // Freelancer.com terms forbid automated access, including the API (research_notes/night/source-terms.md).
    freelancer: false,
  },
  // Verified public company job boards per ATS platform (no login needed): see sources/company-list.ts.
  companies: DEFAULT_COMPANIES,
};

export function loadSettings(): Settings {
  const file = SETTINGS_FILE;
  if (!fs.existsSync(file)) return DEFAULT_SETTINGS;
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    llm: { ...DEFAULT_SETTINGS.llm, ...s.llm },
    limits: { ...DEFAULT_SETTINGS.limits, ...s.limits },
    sources: { ...DEFAULT_SETTINGS.sources, ...s.sources },
    companies: Object.fromEntries(
      Object.entries({ ...DEFAULT_SETTINGS.companies, ...s.companies } as Record<string, string[]>)
        .map(([k, list]) => [k, (list ?? []).filter((slug) => /^[A-Za-z0-9._-]+$/.test(slug))]),
    ),
  };
}

/** Fills preference fields that older profiles may not have. */
function normalizeProfile(p: Profile): Profile {
  const prefs = p.preferences ?? ({} as Profile['preferences']);
  return {
    ...p,
    languages: p.languages?.length ? p.languages : ['English'],
    preferences: {
      ...prefs,
      workModes: prefs.workModes?.length ? prefs.workModes : prefs.remoteOnly === false ? ['remote', 'hybrid', 'onsite'] : ['remote'],
      countries: prefs.countries ?? [],
      employmentTypes: prefs.employmentTypes ?? [],
      notes: prefs.notes ?? '',
      avoidInTitle: prefs.avoidInTitle ?? [],
    },
  };
}

/** Score an "apply" lead needs before an application is prepared. */
export function applyThreshold(s: Settings): number {
  return s.bold ? Math.min(s.limits.minScore, 40) : s.limits.minScore;
}

/** Home country + chosen extra countries, without duplicates. */
export function allowedCountries(p: Profile): string[] {
  return [...new Set([p.location.country, ...p.preferences.countries].map((c) => c.trim()).filter(Boolean))];
}

export function listProfiles(): string[] {
  if (!fs.existsSync(PROFILES_DIR)) return [];
  return fs
    .readdirSync(PROFILES_DIR)
    .filter((d) => d !== 'example' && fs.existsSync(path.join(PROFILES_DIR, d, 'profile.json')));
}

export function loadProfile(id?: string): Profile {
  const ids = listProfiles();
  const pick = id ?? ids[0];
  if (!pick) throw new Error('No profile found. Copy profiles/example to profiles/<your-id> and fill it in.');
  const dir = path.join(PROFILES_DIR, pick);
  const file = path.join(dir, 'profile.json');
  if (!fs.existsSync(file)) throw new Error(`Profile not found: ${file}`);
  const p = normalizeProfile(JSON.parse(fs.readFileSync(file, 'utf8')) as Profile);
  return { ...p, id: pick, dir };
}

export function cvPath(p: Profile): string | null {
  const f = path.join(p.dir!, p.cvFile);
  return fs.existsSync(f) ? f : null;
}
