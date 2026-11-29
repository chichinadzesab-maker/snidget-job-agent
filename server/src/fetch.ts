import type { Source } from '../../src/sources/common.ts';
import type { Job, Profile, Settings } from '../../src/types.ts';
import type { Pool } from './db.ts';
import { settingsFromRow } from './mappers.ts';
import { upsertJobs } from './repo.ts';
import { isOpenSource, screenJobs } from '../../src/linksafety.ts';
import { createWebRisk, type WebRisk } from './webrisk.ts';

// Step A: one shared fetch of all sources for everyone (cost does not grow with users).
// Sources read search words from a profile; we pass a "union profile" of the most common words of active users.

export async function unionProfile(pool: Pool): Promise<Profile> {
  const words = async (col: string, n: number) => (await pool.query(
    `select w, count(*) c from (select unnest(${col}) w from public.profiles p join public.user_settings s on s.user_id = p.id where not s.paused) x
     group by w order by c desc, w limit $1`, [n])).rows.map((r) => String(r.w));
  const searchTerms = await words('search_terms', 40);
  const targetRoles = await words('target_roles', 40);
  const skills = await words('skills', 40);
  return {
    id: 'union', name: '', email: '', location: { country: 'United States', utcOffset: 0 }, cvFile: '',
    summary: '', education: '', experience: [], skills, languages: ['English'], targetRoles,
    searchTerms: searchTerms.length ? searchTerms : ['software engineer', 'data analyst', 'marketing', 'customer support', 'designer', 'sales'],
    preferences: { workModes: ['remote', 'hybrid', 'onsite'], countries: [], employmentTypes: [], notes: '', avoidInTitle: [] },
    application: { subjectTemplate: '', bodyTemplate: '' },
  };
}

export function defaultSettings(chunkSize = 15): Settings {
  return settingsFromRow({}, { provider: 'anthropic', model: 'claude-haiku-5-5', chunkSize });
}

/** Safety screen at ingestion (src/linksafety.ts): scam text and unsafe links are never stored. Jobs from open sources
 *  (strangers can post) also get the optional Google Web Risk host check (server/src/webrisk.ts, only with a key). */
export async function screenForStorage(jobs: Job[], webRisk: WebRisk, drops: Map<string, number>): Promise<Job[]> {
  const { kept, reasons } = screenJobs(jobs);
  for (const [r, n] of reasons) drops.set(r, (drops.get(r) ?? 0) + n);
  if (!webRisk.enabled) return kept;
  const out: Job[] = [];
  for (let i = 0; i < kept.length; i += 8) {
    const part = await Promise.all(kept.slice(i, i + 8).map(async (j) => {
      if (!isOpenSource(j.source)) return j;
      let job = j;
      if (job.applyUrl && job.applyUrl !== job.url && await webRisk.threat(job.applyUrl)) job = { ...job, applyUrl: null };
      if (await webRisk.threat(job.url)) {
        if (!job.applyUrl || job.applyUrl === job.url) return null;
        job = { ...job, url: job.applyUrl };
      }
      return job;
    }));
    for (const j of part) if (j) out.push(j); else drops.set('web risk', (drops.get('web risk') ?? 0) + 1);
  }
  return out;
}

const FLUSH_AT = 2000; // jobs per database write while a big source is still reading

/** Fetches every enabled source (8 at a time) into the shared jobs table; one fetch_runs row per source. */
export async function sharedFetch(pool: Pool, sources: Source[], opts: { concurrency?: number; log?: (s: string) => void; profile?: Profile; settings?: Settings; timeoutMs?: number; maxAgeDays?: number; webRisk?: WebRisk } = {}) {
  const log = opts.log ?? (() => {});
  const profile = opts.profile ?? await unionProfile(pool);
  const settings = opts.settings ?? defaultSettings();
  const enabled = sources.filter((s) => settings.sources[s.name] !== false);
  // Jobs posted longer ago than every user's max job age would only be deleted by the next purge: not stored.
  const cutoff = opts.maxAgeDays ? Date.now() - opts.maxAgeDays * 86_400_000 : 0;
  const fresh = (j: Job) => !cutoff || !j.postedAt || !(Date.parse(j.postedAt) < cutoff);
  let tooOld = 0;
  const webRisk = opts.webRisk ?? createWebRisk(); // one cache + lookup cap per run
  const drops = new Map<string, number>();
  let added = 0, total = 0, failed = 0;
  const queue = [...enabled];
  const one = async () => {
    for (let src = queue.shift(); src; src = queue.shift()) {
      const row = (await pool.query('insert into public.fetch_runs (source) values ($1) returning id', [src.name])).rows[0];
      // Memory: big sources (company boards: ~2,700 boards, 100k+ jobs) hand jobs over while they read. They are
      // stored in parts of FLUSH_AT and freed, so the process never holds a whole day's jobs (1.7 GB before).
      let buf: Job[] = [], seen = 0, srcAdded = 0, closed = false;
      let chain: Promise<void> = Promise.resolve();
      const flush = () => {
        const part = buf; buf = [];
        chain = chain.then(async () => {
          if (!part.length) return;
          const safe = await screenForStorage(part, webRisk, drops);
          const r = safe.length ? await upsertJobs(pool, safe) : { added: 0 };
          seen += part.length; srcAdded += r.added;
        });
        return chain;
      };
      const emit = async (jobs: Job[]) => {
        if (closed) return; // source timed out: ignore late jobs
        for (const j of jobs) if (fresh(j)) buf.push(j); else tooOld++;
        if (buf.length >= FLUSH_AT) await flush();
      };
      try {
        const rest = await Promise.race([
          src.fetch(profile, settings, emit),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('took longer than 5 minutes, skipped')), opts.timeoutMs ?? 300_000).unref()),
        ]);
        closed = true;
        for (const j of rest) if (fresh(j)) buf.push(j); else tooOld++;
        await flush();
        added += srcAdded; total += seen;
        await pool.query('update public.fetch_runs set finished_at = now(), jobs_seen = $2, jobs_added = $3 where id = $1', [row.id, seen, srcAdded]);
        if (seen) log(`  ${src.label.padEnd(22)} ${String(seen).padStart(5)} jobs, ${srcAdded} new`);
      } catch (e) {
        closed = true; buf = [];
        await chain.catch(() => {});
        added += srcAdded; total += seen; // parts already stored stay stored
        failed++;
        await pool.query('update public.fetch_runs set finished_at = now(), error = $2 where id = $1', [row.id, (e as Error).message.slice(0, 500)]);
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 8 }, one));
  const dropped = [...drops.values()].reduce((a, b) => a + b, 0);
  if (dropped) log(`  Safety screen: ${dropped} jobs not stored (${[...drops].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([r, n]) => `${r} ${n}`).join('; ')})`);
  if (webRisk.enabled) { const w = webRisk.stats(); log(`  Web Risk: ${w.lookups} lookups, ${w.hits} flagged, ${w.errors} errors${w.capped ? `, ${w.capped} skipped (cap)` : ''}`); }
  log(`  Shared fetch: ${total} jobs from ${enabled.length} sources, ${added} new, ${failed} failed${tooOld ? `, ${tooOld} too old (not stored)` : ''}`);
  return { added, total, failed, sources: enabled.length, tooOld, dropped };
}

/** Hours since the last finished shared fetch (Infinity if never). */
export async function hoursSinceFetch(pool: Pool): Promise<number> {
  const r = await pool.query(`select extract(epoch from now() - max(finished_at)) / 3600 h from public.fetch_runs where error is null`);
  return r.rows[0].h == null ? Infinity : Number(r.rows[0].h);
}
