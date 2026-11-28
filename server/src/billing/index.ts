import type { Config } from '../config.ts';
import { dodoProvider } from './dodo.ts';
import { paddleProvider } from './paddle.ts';
import { paypalProvider } from './paypal.ts';
import type { BillingProvider, PayMethod, ProviderId } from './types.ts';

export type * from './types.ts';

export const PROVIDERS: Record<ProviderId, BillingProvider> = { paypal: paypalProvider, dodo: dodoProvider, paddle: paddleProvider };

export const providerById = (id: string | null | undefined): BillingProvider | null => (id && id in PROVIDERS ? PROVIDERS[id as ProviderId] : null);

/** Providers in BILLING_PROVIDERS order that have their keys set. Read on every call (preview changes cfg after load). */
export function enabledProviders(cfg: Config): BillingProvider[] {
  return cfg.billing.providers.map((id) => PROVIDERS[id]).filter((p) => p.enabled(cfg));
}

/** What the plans dialog shows for one plan: at most one card provider (the first enabled) and PayPal. */
export function methodsForPlan(cfg: Config, planId: string): Array<{ provider: ProviderId; method: PayMethod }> {
  const out: Array<{ provider: ProviderId; method: PayMethod }> = [];
  for (const p of enabledProviders(cfg)) {
    if (!p.priceFor(cfg, planId) || out.some((m) => m.method === p.method)) continue;
    out.push({ provider: p.id, method: p.method });
  }
  return out.sort((a, b) => (a.method === b.method ? 0 : a.method === 'card' ? -1 : 1)); // card first, PayPal second
}
