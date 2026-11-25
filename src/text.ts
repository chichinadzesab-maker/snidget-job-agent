// Small text helpers: HTML -> text, apply-email detection, dedupe keys.

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–',
  mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•', euro: '€', pound: '£',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // Out-of-range numbers ("&#99999999;") would make fromCodePoint throw and lose the whole feed.
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Repairs UTF-8 text that was decoded as Latin-1 ("â€™" -> "’"), which some feeds return. */
function fixMojibake(s: string): string {
  if (!/[Â-ô][\u0080-¿]/.test(s)) return s;
  for (const ch of s) if (ch.codePointAt(0)! > 255) return s;
  const fixed = Buffer.from(s, 'latin1').toString('utf8');
  return fixed.includes('�') ? s : fixed;
}

export function htmlToText(html: string | null | undefined): string {
  if (!html) return '';
  let s = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|li|ul|ol|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  s = fixMojibake(decodeEntities(s));
  return s
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BAD_EMAIL = /^(no-?reply|privacy|gdpr|support|security|abuse|legal|dpo|accessibility|unsubscribe|.*accommodation|benefits|fraud|compliance|ethics|press|media|info)@/i;
const BAD_DOMAIN = /(example\.(com|org)|sentry|wixpress|\.(png|jpe?g|gif|svg)$)/i;
// The address must follow words about sending a CV / applying...
const APPLY_WORDS = /(\bcv\b|resume|résumé|curriculum vitae|portfolio|apply|application|send|submit|email us|e-mail us|რეზიუმე|გამოგზავნ|ელ-?ფოსტ|განაცხად|მოგვწერ|სივი)/;
// ...and must not be the "accommodation / fraud / questions" contact that many big companies list.
const NOT_APPLY_WORDS = /(accommodat|disabilit|fraud|scam|inquir|enquir|question|privacy|notify|complain|benefits team|data protection|do not send|don't send|unsolicited)/;

/** Returns an address only when the text clearly asks candidates to send their application there. */
export function findApplyEmail(text: string): string | null {
  const lower = text.toLowerCase();
  const emails = [...new Set(text.match(EMAIL_RE) ?? [])].filter(
    (e) => !BAD_EMAIL.test(e) && !BAD_DOMAIN.test(e),
  );
  for (const e of emails) {
    const i = lower.indexOf(e.toLowerCase());
    const before = lower.slice(Math.max(0, i - 160), i);
    const around = lower.slice(Math.max(0, i - 250), i + e.length + 80);
    if (APPLY_WORDS.test(before) && !NOT_APPLY_WORDS.test(around)) return e.toLowerCase();
  }
  return null;
}

export function dedupeKey(title: string, company: string): string {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/\((m|f|w|d|x)(\/(m|f|w|d|x))*\)/g, '')
      .replace(/\b(remote|full[- ]?time|part[- ]?time|contract)\b/g, '')
      .replace(/[^a-z0-9]+/g, '');
  return `${norm(company)}|${norm(title)}`;
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n) + '…';
}

// Compiled once per word: the prefilter calls this millions of times per run.
const wordRe = new Map<string, RegExp>();
export function hasWord(haystack: string, needle: string): boolean {
  let re = wordRe.get(needle);
  if (!re) {
    if (wordRe.size > 5000) wordRe.clear();
    const esc = needle.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, 'i');
    wordRe.set(needle, re);
  }
  return re.test(haystack);
}

export function fill(template: string, vars: Record<string, string | undefined>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? '').replace(/\n{3,}/g, '\n\n');
}
