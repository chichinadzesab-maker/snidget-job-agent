// "Open in Gmail" without Google verification: a prefilled Gmail compose link (and a plain mailto: fallback)
// with the same subject/message templates the app uses for Gmail drafts (src/pipeline/apply.ts).
// The user checks the text, attaches the CV and presses Send in Gmail. Nothing is sent by the app.
// Plain script (browser) that also loads in Node for tests: it sets globalThis.Compose.
(function (g) {
  'use strict';
  // Used when the profile has no template (the online version starts with empty templates).
  const DEFAULT_SUBJECT = 'Application: {title}';
  // Goes to employers: always professional, no Snidget voice or jokes (docs/VOICE.md).
  const DEFAULT_BODY = 'Hello {company} team,\n\nI would like to apply for the {title} position. My CV is attached. I would be glad to talk about how my experience fits the role.\n\nThank you for your time.\n\nBest regards,\n{name}\n{phone}\n{email}\n{linkedin}';
  // Long links break in some browsers and mail apps; ~2000 characters is the safe limit everywhere.
  const MAX_URL = 2000;
  const EMAIL = /^[^\s@<>()[\],;:"?&=/\\]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

  /** Same rule as fill() in src/text.ts, plus: lines left empty by a missing value are dropped at the end. */
  function fill(template, vars) {
    const sub = (s) => s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
    // A line that was only placeholders with no value (e.g. "{phone}" with no phone) is removed, not left blank.
    return String(template || '').split('\n').filter((l) => !(/\{\w+\}/.test(l) && !sub(l).trim())).map(sub).join('\n')
      .replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
  }

  function message(job, profile) {
    const p = profile || {}, app = p.application || {};
    const vars = { title: job.title || '', company: job.company || '', name: p.name || '', email: p.email || '', phone: p.phone || '', linkedin: p.linkedin || '', website: p.website || '' };
    return {
      subject: fill(String(app.subjectTemplate || '').trim() ? app.subjectTemplate : DEFAULT_SUBJECT, vars).replace(/\s+/g, ' ').trim(),
      body: fill(String(app.bodyTemplate || '').trim() ? app.bodyTemplate : DEFAULT_BODY, vars),
    };
  }

  const gmailUrl = (to, su, body) => 'https://mail.google.com/mail/?view=cm&fs=1&to=' + encodeURIComponent(to) + '&su=' + encodeURIComponent(su) + '&body=' + encodeURIComponent(body);
  const mailtoUrl = (to, su, body) => 'mailto:' + to + '?subject=' + encodeURIComponent(su) + '&body=' + encodeURIComponent(body);

  /** Longest start of body whose link fits, cut at a paragraph / line / sentence / word end, with "…". */
  function fit(build, body, max) {
    if (build(body).length <= max) return { body, shortened: false };
    let lo = 0, hi = body.length;
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (build(body.slice(0, mid) + '…').length <= max) lo = mid; else hi = mid - 1; }
    let cut = body.slice(0, lo);
    for (const re of [/\n\n(?![\s\S]*\n\n)/, /\n(?![\s\S]*\n)/, /[.!?](?=\s)(?![\s\S]*[.!?]\s)/, /\s(?![\s\S]*\s)/]) {
      const m = cut.match(re);
      if (m && m.index > lo * 0.6) { cut = cut.slice(0, m.index + (m[0].trim() ? 1 : 0)); break; }
    }
    return { body: cut.replace(/\s+$/, '') + '…', shortened: true };
  }

  /** Links for an email-apply job, or null if the job has no usable address. */
  function links(job, profile, max) {
    const to = String(job.target || '').trim();
    if (!EMAIL.test(to)) return null;
    const lim = max || MAX_URL;
    let { subject, body } = message(job, profile);
    if (subject.length > 200) subject = subject.slice(0, 199) + '…';
    const g1 = fit((b) => gmailUrl(to, subject, b), body, lim);
    const m1 = fit((b) => mailtoUrl(to, subject, b), body, lim);
    return { to, subject, body, gmail: gmailUrl(to, subject, g1.body), mailto: mailtoUrl(to, subject, m1.body), shortened: g1.shortened || m1.shortened };
  }

  g.Compose = { links, message, fill, MAX_URL, DEFAULT_SUBJECT, DEFAULT_BODY };
})(typeof window !== 'undefined' ? window : globalThis);
