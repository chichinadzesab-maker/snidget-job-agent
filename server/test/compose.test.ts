import assert from 'node:assert/strict';
import { before, test } from 'node:test';

// The browser helper src/ui/compose.js ("Open in Gmail" links). It sets globalThis.Compose.
let C: any;
before(async () => { await import(new URL('../../src/ui/compose.js', import.meta.url).href); C = (globalThis as any).Compose; });

const profile = {
  name: 'Maya Chen', email: 'maya@example.com', phone: '+1 555 0100', linkedin: 'linkedin.com/in/maya',
  application: { subjectTemplate: 'Application: {title} at {company}', bodyTemplate: 'Hello,\n\nI apply for {title}.\n\nBest regards,\n{name}\n{phone}' },
};
const job = { title: 'Data Analyst & BI', company: 'Acme Co', target: 'jobs@acme.com' };

test('Gmail compose link: same template as the drafts, prefilled to/subject/body, mailto fallback', () => {
  const l = C.links(job, profile);
  const u = new URL(l.gmail);
  assert.equal(u.origin + u.pathname, 'https://mail.google.com/mail/');
  assert.equal(u.searchParams.get('view'), 'cm');
  assert.equal(u.searchParams.get('fs'), '1');
  assert.equal(u.searchParams.get('to'), 'jobs@acme.com');
  assert.equal(u.searchParams.get('su'), 'Application: Data Analyst & BI at Acme Co');
  assert.equal(u.searchParams.get('body'), 'Hello,\n\nI apply for Data Analyst & BI.\n\nBest regards,\nMaya Chen\n+1 555 0100');
  assert.equal(l.shortened, false);
  assert.ok(l.mailto.startsWith('mailto:jobs@acme.com?subject=Application%3A%20Data%20Analyst%20%26%20BI'));
  assert.ok(l.mailto.includes('&body=Hello%2C%0A%0AI%20apply'));
});

test('empty templates (online version default) use a sensible default; missing values leave no blank tail', () => {
  const l = C.links(job, { name: 'Sam', application: { subjectTemplate: '', bodyTemplate: '' } });
  assert.equal(l.subject, 'Application: Data Analyst & BI');
  assert.ok(l.body.startsWith('Hello Acme Co team,'));
  assert.ok(l.body.endsWith('Best regards,\nSam'), JSON.stringify(l.body));
  // empty phone in the middle of the signature: the line is removed, no blank line left
  const m = C.links(job, { name: 'Sam', email: 's@example.com', application: { subjectTemplate: '', bodyTemplate: '' } });
  assert.ok(m.body.endsWith('Best regards,\nSam\ns@example.com'), JSON.stringify(m.body));
});

test('long messages are shortened at a sentence/line end so the link stays under the limit', () => {
  const long = { ...profile, application: { subjectTemplate: '{title}', bodyTemplate: Array.from({ length: 60 }, (_, i) => `Sentence number ${i} about my work.`).join(' ') + '\n\n{name}' } };
  const l = C.links(job, long);
  assert.ok(l.gmail.length <= C.MAX_URL, `gmail link ${l.gmail.length}`);
  assert.ok(l.mailto.length <= C.MAX_URL, `mailto link ${l.mailto.length}`);
  assert.equal(l.shortened, true);
  const body = new URL(l.gmail).searchParams.get('body')!;
  assert.match(body, /work\.…$/, 'cut after a full sentence');
});

test('no link for missing or unsafe addresses (no header injection)', () => {
  assert.equal(C.links({ ...job, target: '' }, profile), null);
  assert.equal(C.links({ ...job, target: 'https://acme.com/apply' }, profile), null);
  assert.equal(C.links({ ...job, target: 'a@b.com?bcc=x@y.com' }, profile), null);
  assert.equal(C.links({ ...job, target: 'a@b.com\nbcc: x@y.com' }, profile), null);
});
