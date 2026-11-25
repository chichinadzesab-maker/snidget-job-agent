import fs from 'node:fs';
import path from 'node:path';
import type { ReportRow } from './db.ts';
import { REPORTS_DIR, ensureDir } from './paths.ts';
import { sourceLabel } from './sources/index.ts';
import type { Profile } from './types.ts';

const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
/** Job links come from untrusted sites: only http(s) links, never javascript: or data:. */
const safeUrl = (u: string | null | undefined) => (/^https?:\/\//i.test((u ?? '').trim()) ? (u ?? '').trim() : '#');

const CHANNEL_LABEL: Record<string, string> = {
  email: 'Email — agent prepares it',
  public_form: 'Public form — agent can fill (phase 3)',
  account: 'Needs your account once',
  unknown: 'Open the link',
};

export interface ReportCounts {
  fits: number; maybes: number; withoutYou: number; drafted: number; needAccount: number; openLink: number;
}

/** "Good fit" = the AI said apply AND the score reaches the user's own minimum (Strict 75 / Balanced 60 / Wide 45).
 *  Bold mode lets the AI say "apply" from score 40, so a 42 could otherwise show up as a good fit. */
export function isGoodFit(verdict: string, score: number | null | undefined, minScore: number): boolean {
  return verdict === 'apply' && (Number(score) || 0) >= minScore;
}

/** Rows as the user sees them: "apply" below the user's minimum score is shown as "maybe". Raw data is unchanged. */
export function regroupByScore<T extends { verdict: string; score: number | null }>(rows: T[], minScore: number): T[] {
  return rows.map((r) => (r.verdict === 'apply' && !isGoodFit(r.verdict, r.score, minScore) ? { ...r, verdict: 'maybe' } : r));
}

export function countRows(rows: ReportRow[]): ReportCounts {
  const fits = rows.filter((r) => r.verdict === 'apply');
  return {
    fits: fits.length,
    maybes: rows.filter((r) => r.verdict === 'maybe').length,
    withoutYou: fits.filter((r) => r.channel === 'email' || r.channel === 'public_form').length,
    drafted: fits.filter((r) => r.status === 'drafted' || r.status === 'sent').length,
    needAccount: fits.filter((r) => r.channel === 'account').length,
    openLink: fits.filter((r) => !r.channel || r.channel === 'unknown').length,
  };
}

export function headline(c: ReportCounts): string {
  return `Found ${c.fits} jobs that fit you (+${c.maybes} maybe). ` +
    (c.drafted ? `${c.drafted} email applications prepared in Gmail. ` : '') +
    `${c.withoutYou - c.drafted} have a simple form or email, ${c.needAccount} need an account on the site, ${c.openLink} you open via link.`;
}

export function buildReportHtml(profile: Profile, rows: ReportRow[], c: ReportCounts, title: string): string {
  const row = (r: ReportRow) => `
    <tr>
      <td class="score">${r.score}</td>
      <td><a href="${esc(safeUrl(r.job.url))}">${esc(r.job.title)}</a><div class="muted">${esc(r.job.company)} · ${esc(r.job.locationText || 'location not stated')}${r.job.salary ? ' · ' + esc(r.job.salary) : ''}</div>
        <div>${esc(r.reasons)}</div>${r.missing ? `<div class="muted">Missing: ${esc(r.missing)}</div>` : ''}</td>
      <td>${esc(CHANNEL_LABEL[r.channel ?? 'unknown'])}${r.status === 'drafted' ? '<div class="ok">Draft ready in Gmail</div>' : ''}${r.status === 'sent' ? '<div class="ok">Sent</div>' : ''}
        ${r.target && r.channel !== 'email' ? `<div><a href="${esc(safeUrl(r.target))}">apply link</a></div>` : ''}
        ${r.target && r.channel === 'email' && r.status === 'listed' ? `<div><a href="mailto:${esc(r.target)}">${esc(r.target)}</a></div>` : ''}</td>
      <td class="muted">via <a href="${esc(safeUrl(r.job.url))}">${esc(sourceLabel(r.job.source))}</a></td>
    </tr>`;
  const fits = rows.filter((r) => r.verdict === 'apply');
  const maybes = rows.filter((r) => r.verdict === 'maybe');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
 body{font-family:system-ui,Segoe UI,Arial,sans-serif;margin:24px auto;max-width:1000px;padding:0 16px;color:#1d1d1f;background:#fff}
 h1{font-size:22px} h2{font-size:17px;margin-top:28px} .head{background:#f3f6fb;border-radius:10px;padding:14px 16px;font-size:15px;line-height:1.5}
 table{border-collapse:collapse;width:100%;font-size:14px} td{border-top:1px solid #e5e5ea;padding:10px 8px;vertical-align:top}
 .score{font-weight:700;font-size:16px;width:40px} .muted{color:#6e6e73;font-size:13px} .ok{color:#1a7f37;font-weight:600}
 a{color:#0a58ca}
</style></head><body>
<h1>${esc(title)}</h1>
<div class="head">${esc(headline(c))}</div>
<h2>Good fits (${fits.length})</h2>
<table>${fits.map(row).join('') || '<tr><td>None this time.</td></tr>'}</table>
<h2>Maybe (${maybes.length})</h2>
<table>${maybes.map(row).join('') || '<tr><td>None this time.</td></tr>'}</table>
<p class="muted">Job data courtesy of the linked sources. Profile: ${esc(profile.name)}.</p>
</body></html>`;
}

export function writeReport(html: string): string {
  ensureDir(REPORTS_DIR);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const file = path.join(REPORTS_DIR, `report-${stamp}.html`);
  fs.writeFileSync(file, html);
  fs.writeFileSync(path.join(REPORTS_DIR, 'latest.html'), html);
  return file;
}
