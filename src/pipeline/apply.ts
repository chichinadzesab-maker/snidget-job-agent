import fs from 'node:fs';
import path from 'node:path';
import { applyThreshold, cvPath } from '../config.ts';
import { matchesToApply, saveApplication, type DB } from '../db.ts';
import type { Gmail } from '../gmail.ts';
import { fill } from '../text.ts';
import type { ApplyChannel, Profile, Settings } from '../types.ts';
import { resolveApply } from './resolve.ts';

export interface ApplyStats {
  drafted: number;
  sent: number;
  waitingForGmail: number;
  byChannel: Record<ApplyChannel, number>;
}

/** For every new good match: find how to apply, then
 *  email -> Gmail draft (testing) or send (product); everything else -> listed for the user. */
export async function applyStep(
  db: DB, runId: number, profile: Profile, settings: Settings, gmail: Gmail | null, log: (s: string) => void,
): Promise<ApplyStats> {
  const stats: ApplyStats = { drafted: 0, sent: 0, waitingForGmail: 0, byChannel: { email: 0, public_form: 0, account: 0, unknown: 0 } };
  const cv = cvPath(profile);
  const cvData = cv ? fs.readFileSync(cv) : null;
  let emailsThisRun = 0;
  const perCompany = new Map<string, number>();

  for (const { job } of matchesToApply(db, profile.id, applyThreshold(settings), settings.applyMode !== 'show')) {
    // Brave, not spammy: at most N applications to the same company per run (the rest wait).
    const key = job.company.toLowerCase();
    if ((perCompany.get(key) ?? 0) >= settings.limits.maxPerCompany) continue;
    perCompany.set(key, (perCompany.get(key) ?? 0) + 1);

    const { channel, target } = await resolveApply(job);
    stats.byChannel[channel]++;

    if (channel !== 'email') {
      saveApplication(db, profile.id, runId, job.id, channel, 'needs_user', target);
      continue;
    }
    if (settings.applyMode === 'show') {
      // Shown in the app with the address; picked up again if the user later turns on Gmail drafts/sending.
      saveApplication(db, profile.id, runId, job.id, 'email', 'listed', target);
      continue;
    }
    if (!gmail || !cvData || emailsThisRun >= settings.limits.maxEmailsPerRun) {
      // Not recorded, so it is picked up again on the next run.
      stats.waitingForGmail++;
      continue;
    }
    const vars = {
      title: job.title, company: job.company, name: profile.name, email: profile.email,
      phone: profile.phone, linkedin: profile.linkedin, website: profile.website,
    };
    const mail = {
      to: target!,
      subject: fill(profile.application.subjectTemplate, vars),
      text: fill(profile.application.bodyTemplate, vars),
      attachments: [{ filename: path.basename(cv!), mime: 'application/pdf', data: cvData }],
    };
    try {
      if (settings.applyMode === 'send') {
        const id = await gmail.send(mail);
        saveApplication(db, profile.id, runId, job.id, 'email', 'sent', target, id);
        stats.sent++;
      } else {
        const id = await gmail.createDraft(mail);
        saveApplication(db, profile.id, runId, job.id, 'email', 'drafted', target, id);
        stats.drafted++;
      }
      emailsThisRun++;
      log(`  ✉ ${settings.applyMode === 'send' ? 'sent' : 'draft'}: ${job.title} → ${target}`);
    } catch (e) {
      log(`  ! Gmail failed for ${job.title}: ${(e as Error).message}`);
    }
  }
  return stats;
}
