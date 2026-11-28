import { ownerAlert } from './alerts.ts';
import type { ProviderCtx, ProviderId } from './types.ts';

// Cheap protection in front of the payment webhooks, so a forged flood can't burn PayPal verify calls (each forged
// POST would otherwise cost one outbound call) or fill the logs:
//  1. size limit (Content-Length before reading, and while reading),
//  2. per-IP limit, and a global cap on PayPal verify calls (over it: 503, real PayPal retries later, nothing lost),
//  3. provider header pre-checks (all signature headers present, PayPal cert URL on paypal.com).
// Rejections are counted; a spike (many in a short time) sends ONE owner alert per 6 hours.

export const MAX_WEBHOOK_BYTES = 256 * 1024; // PayPal / Dodo / Paddle events are a few KB; disputes maybe 20 KB

function windowCounter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return {
    hit(key: string, now = Date.now()): boolean {
      if (hits.size > 20_000) hits.clear();
      const list = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
      if (list.length >= max) { hits.set(key, list); return false; }
      list.push(now); hits.set(key, list);
      return true;
    },
    count(key: string, now = Date.now()) { return (hits.get(key) ?? []).filter((t) => t > now - windowMs).length; },
  };
}

export interface GuardOpts { perIpPerMin?: number; verifyPer10Min?: number; spikeThreshold?: number }

export function createWebhookGuard(o: GuardOpts = {}) {
  const perIp = windowCounter(o.perIpPerMin ?? 120, 60_000);
  const verify = windowCounter(o.verifyPer10Min ?? 300, 10 * 60_000);
  const rejects = windowCounter(1000, 10 * 60_000);
  const spike = o.spikeThreshold ?? 25;
  return {
    /** Before the body is read. Returns an HTTP status + reason to reject, or null to go on. */
    before(provider: ProviderId, ip: string, contentLength: string | undefined): { status: number; reason: string } | null {
      if (contentLength && Number(contentLength) > MAX_WEBHOOK_BYTES) return { status: 413, reason: 'too large' };
      if (!perIp.hit(`${provider}:${ip}`)) return { status: 429, reason: `rate limit for ${ip}` };
      return null;
    },
    /** Right before a paid outside verify call (PayPal). */
    allowVerify(provider: ProviderId): boolean { return verify.hit(provider); },
    /** Counts a rejected webhook; alerts the owner once when they pile up (bad signatures, floods, wrong webhook id). */
    async rejected(ctx: Pick<ProviderCtx, 'pool' | 'mailer' | 'log' | 'cfg'>, provider: ProviderId, status: number, reason: string) {
      if (status !== 401 && status !== 429 && status !== 413) return;
      rejects.hit(provider);
      const n = rejects.count(provider);
      if (n < spike) return;
      await ownerAlert(ctx, `webhook_rejects:${provider}`, `${n} rejected ${provider} webhooks in 10 minutes`, [
        `${n} requests to /webhooks/${provider} were rejected in the last 10 minutes (latest: ${status} ${reason}).`,
        'Either someone is sending forged events (harmless: nothing is applied, the limits hold), or the real webhook is',
        provider === 'paypal'
          ? 'failing verification: check PAYPAL_WEBHOOK_ID in Render matches the LIVE webhook id, and that the sandbox webhook does not point at snidget.online.'
          : 'failing its signature: check the webhook secret in Render.',
        'Real payment events that fail are retried by the provider for days, so nothing is lost once it is fixed.',
      ], { everyMin: 6 * 60 });
    },
  };
}
export type WebhookGuard = ReturnType<typeof createWebhookGuard>;
