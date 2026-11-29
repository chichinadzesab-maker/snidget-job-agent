// Optional Google Web Risk lookup for links from open sources (strangers can post there; src/linksafety.ts isOpenSource).
// On only when env WEB_RISK_API_KEY is set; otherwise every check says "ok" without a network call.
// One lookup per host (the host's root URL), cached for the whole fetch run, at most WEB_RISK_MAX_LOOKUPS per run
// (default 300). Fails open: a timeout, an error answer or the cap reached never drops a job. After 5 errors in a
// row the lookups stop for this run (a wrong key or an outage must not slow the crawl down).
// The key is only ever sent to webrisk.googleapis.com and never logged.

const ENDPOINT = 'https://webrisk.googleapis.com/v1/uris:search';
const THREATS = ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE'];

export interface WebRisk {
  /** false = no key: threat() always answers null at once. */
  enabled: boolean;
  /** null = no threat known (or not checked); otherwise the threat types Google lists for this link's host. */
  threat(url: string): Promise<string | null>;
  stats(): { lookups: number; hits: number; errors: number; capped: number };
}

export function createWebRisk(o: { apiKey?: string; maxLookups?: number; timeoutMs?: number; fetchImpl?: typeof fetch } = {}): WebRisk {
  const key = (o.apiKey ?? process.env.WEB_RISK_API_KEY ?? '').trim();
  const max = o.maxLookups ?? (Math.max(0, Number(process.env.WEB_RISK_MAX_LOOKUPS) || 300));
  const timeoutMs = o.timeoutMs ?? 3000;
  const fetchImpl = o.fetchImpl ?? fetch;
  const cache = new Map<string, Promise<string | null>>();
  const s = { lookups: 0, hits: 0, errors: 0, capped: 0 };
  let errorsInRow = 0;

  async function lookup(origin: string): Promise<string | null> {
    s.lookups++;
    const q = new URLSearchParams();
    for (const t of THREATS) q.append('threatTypes', t);
    q.set('uri', origin);
    q.set('key', key);
    try {
      const res = await fetchImpl(`${ENDPOINT}?${q}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json() as { threat?: { threatTypes?: string[] } };
      errorsInRow = 0;
      const types = body?.threat?.threatTypes ?? [];
      if (types.length) { s.hits++; return types.join(', '); }
      return null;
    } catch {
      s.errors++; errorsInRow++;
      return null; // fail open
    }
  }

  return {
    enabled: !!key,
    async threat(url: string) {
      if (!key) return null;
      let origin: string;
      try { const u = new URL(url); origin = `${u.protocol}//${u.hostname.toLowerCase()}/`; } catch { return null; }
      const hit = cache.get(origin);
      if (hit) return hit;
      if (s.lookups >= max || errorsInRow >= 5) { s.capped++; return null; }
      const p = lookup(origin);
      cache.set(origin, p);
      return p;
    },
    stats: () => ({ ...s }),
  };
}
