import path from 'node:path';
import fs from 'node:fs';

export const ROOT = path.resolve(import.meta.dirname, '..');
// JOB_AGENT_DATA / JOB_AGENT_SETTINGS let tests run on a copy without touching real data.
export const DATA_DIR = process.env.JOB_AGENT_DATA ? path.resolve(process.env.JOB_AGENT_DATA) : path.join(ROOT, 'data');
export const SETTINGS_FILE = process.env.JOB_AGENT_SETTINGS ? path.resolve(process.env.JOB_AGENT_SETTINGS) : path.join(ROOT, 'settings.json');
// JOB_AGENT_PROFILES: test runs can use a copy of the profiles folder.
export const PROFILES_DIR = process.env.JOB_AGENT_PROFILES ? path.resolve(process.env.JOB_AGENT_PROFILES) : path.join(ROOT, 'profiles');
export const SECRETS_DIR = path.join(ROOT, 'secrets');
export const REPORTS_DIR = process.env.JOB_AGENT_DATA ? path.join(DATA_DIR, 'reports') : path.join(ROOT, 'reports');

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
