import type { Config } from '../config.ts';
import { hmacHex } from '../crypto.ts';
import type { Pool } from '../db.ts';
import { ownerAlert } from './alerts.ts';
import { processEvent } from './core.ts';
import { paypalCall, paypalProvider, paypalSyncEvent } from './paypal.ts';
import type { PayMethod, ProviderCtx, ProviderId } from './types.ts';

// Checkout helpers: auto-renewal consent, friendly failure messages, and the return-page confirm.

/** Date of the Terms the checkout links to (site/terms.html "Last updated"). Bump it when the Terms change. */
export const TERMS_VERSION = '2026-11-29';
/** The exact words of the checkbox (src/ui/hosted.js shows the same text). */
export const CONSENT_TEXT = 'I agree to the Terms, that my plan renews monthly until I cancel, and that access starts right away';

/** Returns an error message unless the buyer ticked the auto-renewal box. */
export function requireConsent(body: any): string | null {
  return body?.consent === true ? null : 'Please tick the box to agree to the Terms and the monthly renewal first.';
}

/** Stores what was shown and agreed to when the checkout started. Returns the row id. */
export async function recordConsent(pool: Pool, cfg: Config, c: { userId: string; planId: string; provider: string; priceCents: number; ip: string }): Promise<number> {
  const shown = `$${(c.priceCents / 100).toFixed(2)} today, then $${(c.priceCents / 100).toFixed(2)} every month until you cancel. Cancel anytime in Account. [x] ${CONSENT_TEXT}`;
  const r = await pool.query(
    `insert into public.checkout_consents (user_id, plan_id, provider, price_cents, terms_version, consent_text, ip_hash)
     values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [c.userId, c.planId, c.provider, c.priceCents, TERMS_VERSION, shown, c.ip && c.ip !== '?' ? hmacHex(cfg.sessionSecret, `consent-ip:${c.ip}`).slice(0, 32) : null]);
  return Number(r.rows[0].id);
}

/** Checkout could not be created: a calm message for the buyer, the real error for the owner. */
export async function checkoutFailureMessage(ctx: ProviderCtx, provider: ProviderId, methods: PayMethod[], err: unknown): Promise<string> {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`${provider} checkout failed:`, msg);
  await ownerAlert(ctx, `checkout_fail:${provider}`, `${provider} checkout is failing`, [
    `A buyer could not start a ${provider} checkout. Error: ${msg.slice(0, 400)}`,
    provider === 'paypal'
      ? 'Common causes: the PayPal account cannot receive payments (limitation, country, unconfirmed email), wrong live keys or plan ids in Render, or a PayPal outage. Check paypal.com > Resolution Center / notifications.'
      : 'Check the provider dashboard and the keys in Render.',
  ], { everyMin: 60 });
  const otherCard = provider === 'paypal' && methods.includes('card');
  if (provider === 'paypal') return otherCard ? 'PayPal is having a moment. Try card, or try again later.' : 'PayPal is having a moment. Please try again later.';
  return methods.includes('paypal') ? 'Card checkout is having a moment. Try PayPal, or try again later.' : 'Checkout is having a moment. Please try again later.';
}

export type ConfirmResult = { status: 'active' | 'pending' | 'invalid' | 'duplicate'; message?: string };

/** Return from PayPal: GET the subscription and apply it if it is really this user's, our plan, and ACTIVE. */
export async function confirmReturn(ctx: ProviderCtx, uid: string, provider: string, subscriptionId: string): Promise<ConfirmResult> {
  if (provider !== 'paypal' || !paypalProvider.enabled(ctx.cfg)) return { status: 'pending' }; // others: webhook only
  if (!/^I-[A-Z0-9]{6,40}$/.test(subscriptionId)) return { status: 'invalid' };
  let s: any;
  try { s = await paypalCall(ctx, 'GET', `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`); }
  catch (e) {
    if ((e as { status?: number }).status === 404) return { status: 'invalid' };
    return { status: 'pending' }; // PayPal slow or down: the webhook still comes
  }
  if (s?.custom_id !== uid) return { status: 'invalid' };
  if (s?.plan_overridden === true || !ctx.cfg.paypal.plans[s?.plan_id]) return { status: 'invalid' };
  if (s?.status !== 'ACTIVE') return { status: 'pending' }; // APPROVED / APPROVAL_PENDING: the first payment is not through yet
  const r = await processEvent(ctx, paypalProvider, paypalSyncEvent(ctx.cfg, s, 'return'), { source: 'return', resource: s });
  if (r.outcome.startsWith('duplicate_sub_cancelled')) {
    return { status: 'duplicate', message: 'You already had a paid plan, so I stopped the second one. Its payment will be refunded.' };
  }
  const now = (await ctx.pool.query('select id from public.user_entitlements($1)', [uid])).rows[0]?.id;
  return { status: now && now !== 'free' ? 'active' : 'pending' };
}
