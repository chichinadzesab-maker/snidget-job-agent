import { domainToUnicode } from 'node:url';
import type { Job } from './types.ts';

// Link and text safety rules for job posts. Pure (no network): used at ingestion time by the hosted shared fetch
// (server/src/fetch.ts) and the local app (src/cli.ts). The optional Google Web Risk lookup is server/src/webrisk.ts.
// Rules are deliberately conservative: a dropped real job costs less than a scam link, but a rule that hits normal
// posts would quietly empty the results, so every text pattern needs a clear "the candidate pays / hands over" shape.

export interface LinkVerdict { ok: boolean; reason: string }

/** Sources where employers are vetted or the data comes from an ATS / government API. Everything else is "open":
 *  strangers can post there (HN threads, feeds, freelance boards, remote boards). Only open sources get Web Risk. */
const TRUSTED_SOURCES = new Set(['companies', 'workable', 'arbeitsagentur', 'jobtechse', 'usajobs']);
export const isOpenSource = (source: string) => !TRUSTED_SOURCES.has(source);

const SHORTENERS = new Set([
  'bit.ly', 'bitly.com', 'bit.do', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'v.gd', 'cutt.ly', 'rb.gy', 'shorturl.at', 'ow.ly',
  'buff.ly', 'tiny.cc', 'tiny.one', 'rebrand.ly', 'bl.ink', 't.ly', 's.id', 'shorte.st', 'adf.ly', 'lnkd.in', 'qrco.de', 'tr.im',
  'x.co', 'soo.gd', 'clck.ru', 'u.to', 'mcaf.ee', 'su.pr', 'po.st', 'db.tt', '1url.com', 'shorturl.com', 'urlz.fr', 'gg.gg',
  'linktr.ee', 'surl.li', 'lnk.to', 'short.gy', 'shrtco.de', 'tinylink.net', 'chilp.it', 'cli.re', 'zpr.io', 'han.gl',
]);
/** Chat invites are never a real apply link (the classic "interview on Telegram" scam). */
const CHAT_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog', 'wa.me', 'chat.whatsapp.com', 'api.whatsapp.com', 'discord.gg', 'signal.me', 'signal.group']);
const CHAT_PATHS: Array<[string, RegExp]> = [
  ['whatsapp.com', /^\/(send|invite|channel)\b/i], ['discord.com', /^\/invite\//i], ['discordapp.com', /^\/invite\//i],
];

/** Brands worth impersonating in a job scam (job boards, ATS, big employers, payment/crypto). Only names of 6+ letters
 *  that are not ordinary words get the one-typo check ("lever", "apple", "slack" are one letter from real words). */
const BRANDS = ['google', 'linkedin', 'indeed', 'glassdoor', 'microsoft', 'amazon', 'paypal', 'facebook', 'instagram', 'upwork',
  'fiverr', 'greenhouse', 'ziprecruiter', 'github', 'gitlab', 'dropbox', 'docusign', 'coinbase', 'binance', 'netflix',
  'salesforce', 'smartrecruiters', 'ashbyhq', 'bamboohr', 'myworkdayjobs', 'workday', 'workable', 'freelancer', 'weworkremotely',
  'himalayas', 'telegram', 'whatsapp', 'outlook', 'icloud', 'stripe', 'revolut', 'wellfound', 'angellist'];
/** Real names one letter away from a brand. */
const NEAR_BRAND_OK = new Set(['paypay', 'workdays', 'strip', 'stripes', 'strive', 'stride', 'indeeds', 'cloud', 'finance', 'revolt']);
const TWO_PART_SUFFIX = /^(co|com|net|org|ac|gov|edu|ne|or|go|gob|nic)$/;

/** Labels of the registrable domain: "jobs.acme.co.uk" -> { name: "acme", sub: ["jobs"] }. Close enough without a full
 *  public-suffix list: a two-letter country code after co/com/org/... counts as one suffix. */
function splitHost(host: string): { name: string; sub: string[] } {
  const l = host.split('.');
  const n = l.length >= 3 && l.at(-1)!.length === 2 && TWO_PART_SUFFIX.test(l.at(-2)!) ? 3 : 2;
  return { name: l.length >= n ? l[l.length - n] : l[0], sub: l.slice(0, Math.max(0, l.length - n)) };
}

/** Optimal-string-alignment distance (typo = insert, delete, change or swap of two neighbours), capped early. */
function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [], prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
    }
    prev2 = prev; prev = cur;
  }
  return prev[b.length];
}

// Look-alike letters (Cyrillic/Greek/Latin extensions) -> the Latin letter they imitate; digits used as letters.
const CONFUSABLE: Record<string, string> = {
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ԁ': 'd', 'ɡ': 'g', 'ӏ': 'l',
  'ս': 'u', 'ν': 'v', 'ο': 'o', 'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'ѕ': 's', 'һ': 'h',
  'ԝ': 'w', 'ɩ': 'i', 'ı': 'i', 'ł': 'l', 'ø': 'o', 'ß': 'ss', 'к': 'k', 'м': 'm', 'н': 'h', 'т': 't', 'в': 'b', 'п': 'n',
};
const skeleton = (s: string) => [...s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()].map((c) => CONFUSABLE[c] ?? c).join('');
const DIGIT_LOOK: Record<string, string> = { '0': 'o', '1': 'l', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g' };
const deDigit = (s: string) => s.replace(/[01345789]/g, (d) => DIGIT_LOOK[d]).replace(/rn/g, 'm').replace(/vv/g, 'w');

/** Does this registrable name imitate a brand (without being it)? Returns the brand. */
function imitatedBrand(name: string): string | null {
  if (!name || BRANDS.includes(name) || NEAR_BRAND_OK.has(name)) return null;
  const flat = name.replace(/-/g, '');
  for (const b of BRANDS) {
    if (flat === b || deDigit(flat) === b || deDigit(name) === b) return b; // link-edin, paypa1, rnicrosoft
    if (b.length >= 6 && editDistance(flat, b, 1) === 1) return b; // linkedln, gooogle, amazom
    if (name.split('-').includes(b)) return b; // paypal-verify, linkedin-careers
  }
  return null;
}

/** Classifies one URL as a link we may show a user. */
export function checkUrl(raw: string | null | undefined): LinkVerdict {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: false, reason: 'empty' };
  if (s.length > 2048) return { ok: false, reason: 'too long' };
  let u: URL;
  try { u = new URL(s); } catch { return { ok: false, reason: 'not a valid URL' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: `scheme ${u.protocol.replace(':', '')}` };
  if (u.username || u.password) return { ok: false, reason: 'credentials in URL' };
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return { ok: false, reason: 'IP address host' };
  if (!host.includes('.') || /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|test|invalid|example)$/.test(host)) {
    return { ok: false, reason: 'local or private host' };
  }
  if (SHORTENERS.has(host) || SHORTENERS.has(host.replace(/^www\./, ''))) return { ok: false, reason: 'URL shortener' };
  const bare = host.replace(/^www\./, '');
  if (CHAT_HOSTS.has(bare) || CHAT_PATHS.some(([h, p]) => bare === h && p.test(u.pathname))) return { ok: false, reason: 'chat invite link' };

  const labels = host.split('.');
  const uni = labels.map((l) => (l.startsWith('xn--') ? domainToUnicode(l) || l : l));
  // Mixed scripts in one label (Latin + Cyrillic/Greek) are a homograph trick; real IDNs use one script.
  if (uni.some((l) => /[a-z]/.test(l) && /[Ͱ-ϿЀ-ӿԀ-ԯ]/.test(l))) return { ok: false, reason: 'mixed-script host' };
  const { name, sub } = splitHost(host);
  if (labels.some((l) => l.startsWith('xn--'))) {
    const look = splitHost(uni.map(skeleton).join('.')).name;
    if (BRANDS.includes(look) || imitatedBrand(look)) return { ok: false, reason: `look-alike of ${imitatedBrand(look) ?? look}` };
  }
  const brand = imitatedBrand(name);
  if (brand) return { ok: false, reason: `look-alike of ${brand}` };
  // "linkedin.com.jobs-apply.xyz": a brand's own domain used as a subdomain of someone else's.
  for (let i = 0; i + 1 < sub.length; i++) {
    if (BRANDS.includes(sub[i]) && /^(com|net|org|co|io)$/.test(sub[i + 1])) return { ok: false, reason: `look-alike of ${sub[i]}` };
  }
  return { ok: true, reason: '' };
}

// ---------------------------------------------------------------------------------------------- scam text

/** A match counts only when no denial stands just before it in the same sentence ("we will never ask you to pay a
 *  training fee", "there is no application fee") or inside it ("you do not need to pay any fee"). */
const NEGATION = /\b(never|not|no|don't|dont|doesn't|won't|wont|cannot|can't|without|nor|zero|free of|none)\b|n't\b/i;
const INNER_NEGATION = /\b(never|not|don't|dont|doesn't|won't|wont|cannot|can't|without)\b|n't\b/i;

const WHO = String.raw`\b(you|candidates?|applicants?|trainees?|participants|new hires|workers|members)\b`;
/** "you will be required to", "candidates must", "you need to": the candidate is the one who has to do it. */
const MUST = String.raw`${WHO}[^.!?\n]{0,20}?\b(must|need to|needs to|have to|has to|required to|asked to|expected to)\s+`;
const FEE_THING = String.raw`(registration|application|applying|training|onboarding|activation|joining|enrol?ment|starter[- ]?kit|interview|admin(istration)?|account opening|work permit processing|visa processing)`;
const AMOUNT = String.raw`((usd|eur|gbp|inr|ngn|php|rs\.?|[$€£₹₦])\s?\d[\d,.]*\s*|\d[\d,.]*\s*(usd|eur|dollars|euros?|naira|rupees)\s+)`;
const DETERMINER = String.raw`(a|an|the|our|this|any|that)?\s*`;
const FEE_ADJ = String.raw`(small\s+|one[- ]time\s+|refundable\s+|nominal\s+|mandatory\s+|token\s+)?`;
const CHAT = String.raw`(telegram|whatsapp|signal|wechat|kik|viber)`;

/** Clear on its own: one hit drops the job. [reason, pattern] */
const STRONG: Array<[string, RegExp]> = [
  // Paying to get or start the job.
  ['asks for a fee to apply or train', new RegExp(`${WHO}[^.!?\\n]{0,25}?\\b(pay|deposit|send|transfer|remit)\\s+${DETERMINER}${AMOUNT}?${FEE_ADJ}(${FEE_THING}\\s+)?(fee|deposit|charge)s?\\b`, 'i')],
  ['asks for a fee to apply or train', new RegExp(`${MUST}pay\\b(?!\\s+(attention|close|careful))[^.!?\\n]{0,40}\\b(fee|deposit|${FEE_THING}|course|kit)\\b`, 'i')],
  ['asks for a fee to apply or train', new RegExp(`\\b${FEE_THING}\\s+(fee|deposit)s?\\s*(of|is|are|:|=)\\s*(only\\s+|just\\s+)?${AMOUNT}`, 'i')],
  ['asks for a fee to apply or train', new RegExp(`\\b(small|one[- ]time|refundable|nominal|token|minimal)\\s+${FEE_THING}\\s+(fee|charge|deposit)\\b`, 'i')],
  ['asks for a fee to apply or train', /\brefundable\s+(deposit|fee)\b[^.!?\n]{0,40}\b(equipment|laptop|kit|training|start|position|job)\b/i],
  ['asks for a fee to apply or train', /\bpay\s+(a|an|the)?\s*(small\s+)?(fee|deposit)\s+(to|before|in order to|so you can)\s+(apply|be considered|start working|begin working|secure (your|the|a) (spot|position|place|job)|activate your account|unlock)/i],
  ['asks for a fee to apply or train', new RegExp(`${WHO}[^.!?\\n]{0,25}?\\b(pay|purchase|buy)\\s+(for\\s+(the|a|an|your|their)|your|their)\\s+(own\\s+)?(training|course|certification|starter[- ]?kit|background check|onboarding (kit|package)|software licen[cs]e)\\b`, 'i')],
  // Equipment / check scams ("we pay for your equipment" stays fine: no check, no vendor).
  ['equipment or check scam', /\b(send|mail|issue|give)\s+you\s+(a\s+)?(check|cheque|money order)\b[^.!?\n]{0,80}\b(equipment|laptop|software|supplies|vendor|deposit|purchase|buy|refund|send back|return the|remaining|balance)\b/i],
  ['equipment or check scam', /\byou\b[^.!?\n]{0,30}\b(purchase|buy|order)\b[^.!?\n]{0,50}\b(equipment|laptop|computer|software|supplies)\b[^.!?\n]{0,50}\b(from|through|via|with)\s+(our|the|an?)\s+(approved|designated|certified|preferred|authori[sz]ed|recommended)\s+(vendor|supplier|store|merchant)(?=[\s\S]{0,250}\b(check|cheque|reimburs|refund))/i],
  ['equipment or check scam', /\b(checks?|cheques?|money orders?)\b[^.!?\n]{0,40}\b(into|in)\s+your\s+(personal|own|bank)\s+(bank\s+)?account/i],
  ['equipment or check scam', /\b(cash|deposit)\s+(the|a|this)\s+(check|cheque)\s+(we|i|they)\s+(send|mail)/i],
  // Money mules and reshipping.
  ['uses your bank account for payments', /\b(receive|accept|process|transfer|handle)\b[^.!?\n]{0,30}\b(payments?|funds|money|transfers?|wires?)\b[^.!?\n]{0,30}\b(into|through|via|to|using|from)\s+your\s+(personal|own|private)\s+(bank\s+)?accounts?\b/i],
  ['package reshipping', /\b(receive|accept)\s+(packages|parcels|shipments)\s+(at|in|to)\s+your\s+(home|house|apartment|address)\b/i],
  ['package reshipping', /\breship(ping|per|ment)?\s+(packages|parcels|items|goods|coordinator|agent|manager|specialist|assistant)\b/i],
  // Bank details, card numbers, logins.
  ['asks for bank or card details', /\b(send|email|text|forward|message|dm|whatsapp|share|submit|provide)\b[^.!?\n]{0,30}\byour\s+(full\s+)?(bank(ing)?\s+(account\s+)?(details|info|information|login|password|credentials|number|pin)|(credit\s+|debit\s+)?card\s+(details|number|info|pin|cvv)|online banking|routing (and account )?number)/i],
  ['asks for bank or card details', /\byour\s+(online\s+)?bank(ing)?\s+(login|password|credentials|username and password)\b/i],
  // Gift cards and crypto paid by the candidate.
  ['gift card payment', /\bgift\s?cards?\b[^.!?\n]{0,60}\b(send|text|email|forward|whatsapp)\s+(me|us|them|it|the)\b/i],
  ['gift card payment', /\b(send|text|email)\s+(me|us)\s+(the\s+)?(codes?|pins?|photos?|pictures?)\b/i],
  ['gift card payment', /\b(buy|purchase)\s+(\w+\s+){0,2}(itunes|google play|steam|vanilla)\s+(gift\s+)?cards?\b/i],
  ['crypto payment from the candidate', new RegExp(`${MUST}(pay|send|deposit|transfer|invest|top[- ]?up|recharge|fund)\\b[^.!?\\n]{0,40}\\b(bitcoin|btc|usdt|tether|crypto(currency)?|ethereum|eth|trc-?20|erc-?20)\\b`, 'i')],
  ['crypto payment from the candidate', /\b(deposit|recharge|top[- ]?up|invest)\b[^.!?\n]{0,20}\b(usdt|btc|bitcoin|crypto|tether)\b[^.!?\n]{0,40}\b(to\s+(start|unlock|activate|begin|join|receive|get|withdraw)|before\s+(you\s+)?(start|begin|work))/i],
  ['task deposit scam', /\b(recharge|top[- ]?up|prepay|pre-pay)\b[^.!?\n]{0,40}\b(your\s+)?(account|balance|wallet)\b[^.!?\n]{0,60}\b(tasks?|orders?|commissions?)\b/i],
];

/** Weak hints (common in scams, but also in some real posts): two different ones drop the job. */
const WEAK: Array<[string, RegExp]> = [
  ['no experience', /\bno (prior |previous )?experience (is )?(needed|required|necessary)\b/i],
  ['big daily pay', /\bearn\s+(up\s+to\s+)?(usd|[$€£₹])\s?\d[\d,.]*k?\s*(\+\s*)?(per|a|\/|each)\s*(day|daily|week|weekly)\b/i],
  ['easy money', /\b(guaranteed|easy|quick|fast|extra)\s+(income|money|cash|earnings|profit)\b/i],
  ['be your own boss', /\bbe your own boss\b/i],
  ['urgency', /\b(limited|few)\s+(slots|spots|seats|positions|vacancies)\s+(available|left|remaining)\b/i],
  ['daily payout', /\b(daily|instant|same[- ]day)\s+(pay|payment|payout|withdrawals?)\b/i],
  // Apply or interview through a chat app: one hint only (many real small-business and Georgian posts say "send your CV
  // on WhatsApp"); a second, different hint drops the job. All chat-app rules share one label so they count once.
  ['chat app', new RegExp(`\\b(contact|message|text|reach|dm|ping|add|chat with|write to|talk to)\\s+(me|us|our\\s+(recruiter|hr|hiring manager|team|manager)|the\\s+(recruiter|hr|hiring manager|manager))\\b[^.!?\\n]{0,30}\\b(on|via|through|at|using|over)\\s+${CHAT}\\b`, 'i')],
  ['chat app', new RegExp(`\\b(send|submit|share)\\s+(your\\s+|us\\s+your\\s+)?(cv|resume|résumé|application|portfolio|details)\\b[^.!?\\n]{0,30}\\b(on|via|through|to|over)\\s+(our\\s+|my\\s+)?${CHAT}\\b`, 'i')],
  ['chat app', new RegExp(`\\b(apply|applications?|interviews?)\\b[^.!?\\n]{0,30}\\b(on|via|through|over|using)\\s+(${CHAT}|google hangouts|wire app)\\b`, 'i')],
  ['chat app', new RegExp(`\\b${CHAT}\\s*(id|handle|username|number|no\\.?|#)?\\s*[:\\-]\\s*(@[a-z0-9_]{4,}|\\+?\\d[\\d\\s-]{7,})`, 'i')],
  ['chat app', /\b(t\.me|wa\.me|chat\.whatsapp\.com|telegram\.me)\/\S+/i],
  ['dm me', /\b(dm|inbox|pm)\s+me\b/i],
  ['part-time from phone', /\b(work|earn)\s+(from|using|with)\s+(your|a)\s+(phone|smartphone|mobile)\b/i],
];

/** inner = also look for a denial inside the match (strong rules; the weak "no experience needed" starts with one). */
function hit(text: string, re: RegExp, inner = true): boolean {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  for (const m of text.matchAll(g)) {
    const before = text.slice(Math.max(0, m.index - 45), m.index);
    // Only the current sentence counts for a denial.
    const sentence = before.split(/[.!?\n]/).at(-1) ?? '';
    if (!NEGATION.test(sentence) && !(inner && INNER_NEGATION.test(m[0]))) return true;
  }
  return false;
}

/** Why this post looks like a job scam, or null. Reads the title and the first 8,000 characters of the description. */
export function scamReason(title: string, description: string): string | null {
  const text = `${title ?? ''}\n${(description ?? '').slice(0, 8000)}`.replace(/[‘’]/g, "'");
  for (const [reason, re] of STRONG) if (hit(text, re)) return reason;
  const weak = [...new Set(WEAK.filter(([, re]) => hit(text, re, false)).map(([r]) => r))];
  return weak.length >= 2 ? `several scam hints (${weak.join(', ')})` : null;
}

// ---------------------------------------------------------------------------------------------- one job

export type Screened = { job: Job; dropped: null } | { job: null; dropped: string };

/** Ingestion rule for one job: scam text drops it; an unsafe apply link is removed (the listing link stays); if the
 *  listing link is unsafe the apply link takes its place; with no safe link at all the job is dropped. */
export function screenJob(job: Job): Screened {
  const scam = scamReason(job.title, job.description);
  if (scam) return { job: null, dropped: `scam text: ${scam}` };
  const listing = checkUrl(job.url);
  const apply = job.applyUrl ? checkUrl(job.applyUrl) : null;
  const applyUrl = apply?.ok ? job.applyUrl : null;
  if (listing.ok) return { job: applyUrl === job.applyUrl ? job : { ...job, applyUrl }, dropped: null };
  if (applyUrl) return { job: { ...job, url: applyUrl }, dropped: null };
  return { job: null, dropped: `unsafe link: ${listing.reason}` };
}

/** Screens a list; returns the kept jobs and counts of drop reasons (for the fetch log). */
export function screenJobs(jobs: Job[]): { kept: Job[]; dropped: number; reasons: Map<string, number> } {
  const kept: Job[] = [];
  const reasons = new Map<string, number>();
  for (const j of jobs) {
    const s = screenJob(j);
    if (s.job) kept.push(s.job);
    else reasons.set(s.dropped, (reasons.get(s.dropped) ?? 0) + 1);
  }
  return { kept, dropped: jobs.length - kept.length, reasons };
}
