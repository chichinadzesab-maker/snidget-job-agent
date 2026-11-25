import { applyThreshold } from '../../src/config.ts';
import type { Gmail } from '../../src/gmail.ts';
import { resolveApply } from '../../src/pipeline/resolve.ts';
import { fill } from '../../src/text.ts';
import type { ApplyChannel, Job, Profile, Settings } from '../../src/types.ts';
import type { Pool } from './db.ts';
import type { PlanRow } from './mappers.ts';
import { addUsage, matchesToApply, runLog, saveApplication, usageToday } from './repo.ts';
import type { Storage } from './storage.ts';

// Step E, per user. Same rules as src/pipeline/apply.ts, with server-side caps:
// 'show' only lists; 'draft'/'send' need the Gmail feature flag, a plan with Gmail, a connection and a CV,
// and stay under plans.max_drafts_per_day / max_sends_per_day (usage_counters).

export interface ApplyDeps {
  pool: Pool;
  storage: Storage;
  resolve?: (job: Job) => Promise<{ channel: ApplyChannel; target: string | null }>;
  gmailFor?: (uid: string) => Promise<Gmail | null>;
  gmailSendEnabled: boolean;
}

export async function applyForRun(d: ApplyDeps, runId: number, profile: Profile, settings: Settings, plan: PlanRow) {
  const uid = profile.id;
  const stats = { drafted: 0, sent: 0, waitingForGmail: 0, byChannel: { email: 0, public_form: 0, account: 0, unknown: 0 } as Record<ApplyChannel, number> };
  const resolve = d.resolve ?? resolveApply;
  const mode = settings.applyMode;
  const emailMode = mode !== 'show' && d.gmailSendEnabled && plan.allow_gmail;

  let gmail: Gmail | null = null;
  let cv: { name: string; data: Buffer } | null = null;
  if (emailMode && d.gmailFor) {
    try { gmail = await d.gmailFor(uid); } catch (e) { await runLog(d.pool, runId, uid, `Gmail: ${(e as Error).message}`, 'warn'); }
    const f = (await d.pool.query('select storage_path, file_name from public.cv_files where user_id = $1 and is_active', [uid])).rows[0];
    if (f) { const data = await d.storage.get(f.storage_path); if (data) cv = { name: f.file_name, data }; }
  }
  const usage = await usageToday(d.pool, uid);
  let draftsLeft = Math.max(0, plan.max_drafts_per_day - usage.drafts);
  let sendsLeft = Math.max(0, plan.max_sends_per_day - usage.sends);
  let emailsThisRun = 0;
  const perCompany = new Map<string, number>();

  for (const { job } of await matchesToApply(d.pool, uid, applyThreshold(settings), emailMode)) {
    const key = job.company.toLowerCase();
    if ((perCompany.get(key) ?? 0) >= settings.limits.maxPerCompany) continue;
    perCompany.set(key, (perCompany.get(key) ?? 0) + 1);

    const { channel, target } = await resolve(job);
    stats.byChannel[channel]++;
    if (channel !== 'email') { await saveApplication(d.pool, uid, runId, job.id, channel, 'needs_user', target); continue; }
    if (!emailMode) { await saveApplication(d.pool, uid, runId, job.id, 'email', 'listed', target); continue; }
    const left = mode === 'send' ? sendsLeft : draftsLeft;
    if (!gmail || !cv || emailsThisRun >= settings.limits.maxEmailsPerRun || left <= 0) {
      // Listed now; picked up again by a later run when Gmail/CV/limits allow.
      await saveApplication(d.pool, uid, runId, job.id, 'email', 'listed', target);
      stats.waitingForGmail++;
      continue;
    }
    const vars = { title: job.title, company: job.company, name: profile.name, email: profile.email, phone: profile.phone, linkedin: profile.linkedin, website: profile.website };
    const mail = {
      to: target!, subject: fill(profile.application.subjectTemplate, vars), text: fill(profile.application.bodyTemplate, vars),
      attachments: [{ filename: cv.name, mime: 'application/pdf', data: cv.data }],
    };
    try {
      if (mode === 'send') {
        const id = await gmail.send(mail);
        await saveApplication(d.pool, uid, runId, job.id, 'email', 'sent', target, id);
        await addUsage(d.pool, uid, { sends: 1 });
        stats.sent++; sendsLeft--;
      } else {
        const id = await gmail.createDraft(mail);
        await saveApplication(d.pool, uid, runId, job.id, 'email', 'drafted', target, id);
        await addUsage(d.pool, uid, { drafts: 1 });
        stats.drafted++; draftsLeft--;
      }
      emailsThisRun++;
    } catch (e) {
      await runLog(d.pool, runId, uid, `Gmail failed for ${job.title}: ${(e as Error).message}`, 'warn');
    }
  }
  return stats;
}
