import { listProfiles, loadProfile, loadSettings } from './config.ts';
import { finishRun, openDb, pendingJobs, reportRows, saveFiltered, saveMatch, startRun, totals, upsertJobs } from './db.ts';
import { getGmail, gmailAuth, openUrl } from './gmail.ts';
import { getLLM } from './llm/index.ts';
import { applyStep } from './pipeline/apply.ts';
import { matchJobs } from './pipeline/match.ts';
import { prefilter } from './pipeline/prefilter.ts';
import { buildReportHtml, countRows, headline, regroupByScore, writeReport } from './report.ts';
import { ALL_SOURCES } from './sources/index.ts';
import { screenJobs } from './linksafety.ts';
import type { Profile, Settings } from './types.ts';
import type { DB } from './db.ts';

// Entry point. Today: command line + Windows Task Scheduler.
// Later the same functions can sit behind an MCP server (agent inside Claude/ChatGPT) or a web API.

const log = (s: string) => console.log(s);
const args = process.argv.slice(2);
const cmd = args[0] ?? 'help';
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];

/** All enabled sources, several at a time (each source is polite inside itself). A source is on unless
 *  settings.sources turns it off, so newly added sites are searched automatically. */
async function fetchAll(db: DB, profile: Profile, settings: Settings) {
  const sources = ALL_SOURCES.filter((s) => settings.sources[s.name] !== false);
  const sites = sources.reduce((n, s) => n + (s.siteCount?.(settings) ?? 1), 0);
  log(`  Searching ${sites} job sites (${sources.length} sources)…`);
  let added = 0, total = 0;
  const queue = [...sources];
  const worker = async () => {
    for (let src = queue.shift(); src; src = queue.shift()) {
      const t0 = Date.now();
      try {
        const fetched = await Promise.race([
          src.fetch(profile, settings),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('took longer than 5 minutes, skipped')), 300_000).unref()),
        ]);
        const jobs = screenJobs(fetched).kept; // scam text and unsafe links are never stored (src/linksafety.ts)
        const r = upsertJobs(db, jobs); // synchronous, so workers never write at the same time
        added += r.added;
        total += jobs.length;
        if (jobs.length || !src.needsKey) {
          log(`  ${src.label.padEnd(22)} ${String(jobs.length).padStart(5)} jobs, ${r.added} new (${Math.round((Date.now() - t0) / 1000)}s)`);
        }
      } catch (e) {
        log(`  ${src.label.padEnd(22)} failed: ${(e as Error).message.slice(0, 120)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  log(`  Total: ${total} jobs from ${sites} sites, ${added} new`);
  return added;
}

async function run() {
  const settings = loadSettings();
  const profile = loadProfile(opt('user'));
  const db = openDb();
  const runId = startRun(db, profile.id);
  log(`Job agent — profile "${profile.id}", AI ${settings.llm.provider}:${settings.llm.model}, mode ${settings.applyMode}\n`);

  log('1. Fetching jobs');
  const added = await fetchAll(db, profile, settings);

  log('\n2. Pre-filtering (free, no AI)');
  const pending = pendingJobs(db, profile.id);
  const { top, deferred, rejected } = prefilter(pending, profile, settings);
  // One transaction: tens of thousands of single-row commits take many seconds.
  db.exec('BEGIN');
  try {
    for (const r of rejected) saveFiltered(db, profile.id, runId, r.job.id, r.ruleElig, r.reason);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  log(`  ${pending.length} new to check → ${rejected.length} filtered out, ${top.length} to AI, ${deferred.length} kept for next runs`);

  log('\n3. AI matching');
  const llm = getLLM(settings);
  log(`  Mode: ${settings.bold ? 'BOLD (no "am I good enough" filter)' : 'careful'}; goal ${settings.dailyGoal} leads`);
  const results = await matchJobs(llm, profile, settings, top, log);
  const byId = new Map(top.map((c) => [c.job.id, c]));
  for (const m of results) {
    const c = byId.get(m.jobId)!;
    saveMatch(db, profile.id, runId, m, { ruleElig: c.ruleElig, prefilterScore: c.score, model: llm.name });
  }
  log(`  ${results.length} scored: ${results.filter((r) => r.verdict === 'apply').length} apply, ${results.filter((r) => r.verdict === 'maybe').length} maybe`);

  log('\n4. Preparing applications');
  // Gmail is optional: only used when the user chose drafts/sending or the report email.
  let gmail = null;
  const wantGmail = settings.applyMode !== 'show' || settings.emailReportToSelf;
  if (wantGmail) {
    try { gmail = await getGmail(); } catch (e) { log(`  ! Gmail: ${(e as Error).message}`); }
    if (!gmail && settings.applyMode !== 'show') log('  Gmail is not connected: email applications wait until you connect it.');
  }
  if (settings.applyMode === 'show') log('  Mode: show jobs in the app only (no emails).');
  const applyStats = await applyStep(db, runId, profile, settings, settings.applyMode === 'show' ? null : gmail, log);
  log(`  channels: ${JSON.stringify(applyStats.byChannel)}; drafts ${applyStats.drafted}, sent ${applyStats.sent}, waiting ${applyStats.waitingForGmail}`);

  log('\n5. Report');
  const rows = regroupByScore(reportRows(db, profile.id, runId), settings.limits.minScore);
  const counts = countRows(rows);
  const title = `Job agent report — ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  const html = buildReportHtml(profile, rows, counts, title);
  const file = writeReport(html);
  log(`  ${headline(counts)}`);
  log(`  Saved: ${file}`);
  if (gmail && settings.emailReportToSelf && rows.length) {
    try {
      await gmail.send({ to: gmail.email, subject: `${title}: ${counts.fits} fits`, html });
      log(`  Report emailed to yourself (${gmail.email}).`);
    } catch (e) { log(`  ! Could not email report: ${(e as Error).message}`); }
  }
  finishRun(db, runId, { added, pending: pending.length, toAi: top.length, results: results.length, ...counts, ...applyStats });
  const t = totals(db, profile.id);
  log(`\nAll time: ${t.jobsInDb} jobs seen, ${t.evaluated} evaluated by AI, ${t.fits} fits, ${t.maybes} maybe, ${t.drafted} emails prepared.`);
  if (flag('open')) openUrl(file);
}

async function main() {
  switch (cmd) {
    case 'run':
      return run();
    case 'fetch': {
      const db = openDb();
      return void (await fetchAll(db, loadProfile(opt('user')), loadSettings()));
    }
    case 'gmail-auth': {
      const email = await gmailAuth();
      return log(`Gmail connected: ${email}`);
    }
    case 'stats': {
      const p = loadProfile(opt('user'));
      return log(JSON.stringify(totals(openDb(), p.id), null, 2));
    }
    case 'profiles':
      return log(listProfiles().join('\n') || '(none)');
    default:
      log(`Usage: npm run agent -- <command> [--user=<id>]
  run [--open]   fetch → filter → AI match → prepare applications → report
  fetch          only download jobs
  gmail-auth     connect Gmail once (drafts + report email)
  stats          totals for a profile
  profiles       list profiles`);
  }
}

main().catch((e) => {
  console.error('Error:', e instanceof Error ? e.message : e);
  process.exit(1);
});
