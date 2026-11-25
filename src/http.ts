/** Default download cap: one huge feed must not eat memory. */
export const MAX_BYTES = 25 * 1024 * 1024;

const UA = 'job-agent/0.1 (personal job search tool)';

export async function getJson<T = any>(url: string, timeoutMs = 30_000, maxBytes = MAX_BYTES): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429 && attempt < 3) {
      // Rate limited: wait as the server asks (or back off) and retry.
      const wait = Number(res.headers.get('retry-after')) * 1000 || 5_000 * (attempt + 1);
      await sleep(Math.min(wait, 60_000));
      continue;
    }
    if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new Error(`GET ${url} -> HTTP ${res.status}`); }
    return JSON.parse(await readLimited(res, maxBytes)) as T;
  }
}

export async function getText(url: string, timeoutMs = 20_000, maxBytes = MAX_BYTES): Promise<{ text: string; finalUrl: string }> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new Error(`GET ${url} -> HTTP ${res.status}`); }
  return { text: await readLimited(res, maxBytes), finalUrl: res.url };
}

/** Reads a response body as text, aborting when it grows past maxBytes. */
export async function readLimited(res: Response, maxBytes = MAX_BYTES): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`response too large (${declared} bytes, limit ${maxBytes})`);
  }
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response too large (over ${maxBytes} bytes)`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Serialises calls per key with a minimum gap, so sources sharing one rate-limited host never overlap. */
const gates = new Map<string, Promise<void>>();
export function gated<T>(key: string, gapMs: number, fn: () => Promise<T>): Promise<T> {
  const prev = gates.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  gates.set(key, run.then(() => sleep(gapMs), () => sleep(gapMs)).then(() => undefined));
  return run;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** JSON request with custom method, headers and body (API keys, POST searches). Retries on 429 like getJson. */
export async function requestJson<T = any>(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number; maxBytes?: number } = {},
): Promise<T> {
  const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'application/json', ...opts.headers };
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    headers['Content-Type'] ??= 'application/json';
  }
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: opts.method ?? (body ? 'POST' : 'GET'),
      headers,
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
    if (res.status === 429 && attempt < 3) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 5_000 * (attempt + 1);
      await sleep(Math.min(wait, 60_000));
      continue;
    }
    if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new Error(`${opts.method ?? (body ? 'POST' : 'GET')} ${url.split('?')[0]} -> HTTP ${res.status}`); }
    return JSON.parse(await readLimited(res, opts.maxBytes)) as T;
  }
}

/** Fetches an RSS/Atom/XML feed as text. */
export async function getXml(url: string, timeoutMs = 45_000, maxBytes = MAX_BYTES): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new Error(`GET ${url} -> HTTP ${res.status}`); }
  return await readLimited(res, maxBytes);
}
