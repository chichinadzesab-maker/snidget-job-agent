import { parsePaddleEvent, portalUrl, priceForPlan, verifyPaddleSignature } from '../paddle.ts';
import type { BillingProvider } from './types.ts';

// Paddle (merchant of record). Kept working while the appeal is pending: overlay checkout with Paddle.js,
// signed webhooks (see ../paddle.ts), customer portal.

export const paddleProvider: BillingProvider = {
  id: 'paddle',
  method: 'card',
  enabled: (cfg) => !!(cfg.paddle.clientToken && Object.keys(cfg.paddle.prices).length),
  priceFor: (cfg, planId) => priceForPlan(cfg, planId),

  async createCheckout({ cfg }, user, planId) {
    const priceId = priceForPlan(cfg, planId);
    if (!priceId) throw new Error(`no Paddle price for plan ${planId}`);
    return {
      kind: 'paddle-js', environment: cfg.paddle.environment, clientToken: cfg.paddle.clientToken, priceId,
      customer: { email: user.email }, customData: { user_id: user.id }, successUrl: `${cfg.appUrl}/app?checkout=success`,
    };
  },

  precheck(req) {
    const s = req.headers['paddle-signature'];
    if (!s || Array.isArray(s)) return 'missing Paddle-Signature';
    return s.length > 4096 ? 'oversized signature header' : null;
  },

  async verifyAndParseWebhook({ cfg }, req, raw) {
    const v = verifyPaddleSignature(raw, req.headers['paddle-signature'] as string | undefined, cfg.paddle.webhookSecrets, cfg.paddle.toleranceSec);
    if (!v.ok) return { ok: false, status: 401, reason: v.reason };
    let ev: any;
    try { ev = JSON.parse(raw.toString('utf8')); } catch { return { ok: false, status: 400, reason: 'bad json' }; }
    if (!ev?.event_id || !ev?.event_type) return { ok: false, status: 400, reason: 'not a Paddle event' };
    return { ok: true, event: parsePaddleEvent(cfg, ev), payload: ev };
  },

  async manage({ cfg, fetchImpl }, sub) {
    if (!sub.provider_customer_id) throw new Error('no Paddle customer id');
    return { kind: 'url', url: await portalUrl(cfg, sub.provider_customer_id, sub.provider_subscription_id, fetchImpl) };
  },
};
