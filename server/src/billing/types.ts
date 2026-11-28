import type http from 'node:http';
import type { Config } from '../config.ts';
import type { Pool } from '../db.ts';
import type { Mailer } from '../email.ts';

// One small interface for every payment provider (PayPal, Dodo Payments, Paddle).
// Each provider turns its own webhook into ONE normalized event; billing/core.ts stores it (idempotent by event id)
// and applies it to public.subscriptions with the same rules for everybody (out-of-order protection, past-due grace,
// refunds and chargebacks). Access is ONLY ever granted from verified webhooks, never from a browser redirect.

export type ProviderId = 'paypal' | 'dodo' | 'paddle';
/** What the customer sees: one card button (Dodo or Paddle) and one PayPal button. */
export type PayMethod = 'card' | 'paypal';

export type CheckoutResult =
  | { kind: 'redirect'; url: string; /** provider subscription id when known (kept in the consent record, never sent to the browser) */ ref?: string }
  | { kind: 'paddle-js'; environment: string; clientToken: string; priceId: string; customer: { email: string }; customData: { user_id: string }; successUrl: string };

/** Our subscription statuses (public.subscriptions.status check constraint). */
export type SubStatus = 'active' | 'trialing' | 'past_due' | 'paused' | 'canceled';

export interface SubState {
  id: string; // provider subscription id
  customerId: string | null;
  status: SubStatus;
  providerStatus: string | null; // raw status, for support
  priceId: string | null; // provider price / plan / product id
  planId: string | null; // our plan id from the configured mapping (null = unknown price)
  periodEnd: Date | null; // paid until (next renewal)
  cancelAtPeriodEnd: boolean;
  /** Canceled now, but keep access until the period end we already know (PayPal: cancel is immediate, the paid month is not lost). */
  keepPaidPeriod?: boolean;
}

interface Base {
  provider: ProviderId;
  eventId: string; // unique per provider (stored as is for Paddle, "provider:id" for the others)
  type: string; // raw event type, for the audit table and logs
  occurredAt: Date;
  userIdHint?: string | null; // our user id that we passed at checkout (custom_id / metadata / custom_data)
  email?: string | null; // last-resort match to a Snidget account
  /** Paddle analytics keep the raw event data (trackBilling understands Paddle's shape). */
  analytics?: { type: string; data: unknown };
  /** Customer email to send once this event is applied (PayPal only: Dodo and Paddle send their own). */
  notify?: 'renewal' | 'payment_failed';
  /** Provider reference for that email (sale id / event id), so it goes out once. */
  notifyRef?: string;
}

export type NormalizedEvent = Base & (
  | { kind: 'subscription'; sub: SubState }
  | { kind: 'link'; subscriptionId: string | null; customerId: string | null } // payment succeeded: just remember the customer
  | { kind: 'refund'; subscriptionId: string | null; customerId: string | null; partial: boolean }
  | { kind: 'chargeback'; subscriptionId: string | null; customerId: string | null }
  // Payment dispute: opened = paid features paused; won = restored; lost = like a chargeback (access ends, no more charges).
  | { kind: 'dispute'; phase: 'opened' | 'won' | 'lost'; disputeId: string; subscriptionId: string | null; customerId: string | null; reason: string; amount: string; stage: string }
  | { kind: 'ignore'; reason: string }
);

export type WebhookParse =
  | { ok: true; event: NormalizedEvent; payload: unknown }
  | { ok: false; status: number; reason: string }; // 401 = bad signature (no retry wanted), 400 = not an event, 5xx = try again

export interface SubRow {
  user_id: string; plan_id: string; status: string; provider: string | null;
  provider_customer_id: string | null; provider_subscription_id: string | null;
  current_period_end: Date | null; cancel_at_period_end: boolean; last_event_at: Date | null;
  disputed_at?: Date | null; dispute_id?: string | null;
}

export type Manage = { kind: 'url'; url: string } | { kind: 'cancel' }; // cancel = no portal, use POST /api/billing/cancel

export interface ProviderCtx {
  cfg: Config; pool: Pool; fetchImpl: typeof fetch;
  /** Customer billing emails + owner alerts (none = only logged). */
  mailer?: Mailer;
  log?: (s: string) => void;
}

export interface BillingProvider {
  id: ProviderId;
  method: PayMethod;
  /** Keys are set (checkout + webhooks can work). */
  enabled(cfg: Config): boolean;
  /** Provider price/plan/product id for one of our plans, or null if that plan is not sold here. */
  priceFor(cfg: Config, planId: string): string | null;
  createCheckout(ctx: ProviderCtx, user: { id: string; email: string }, planId: string): Promise<CheckoutResult>;
  verifyAndParseWebhook(ctx: ProviderCtx, req: Pick<http.IncomingMessage, 'headers'>, rawBody: Buffer): Promise<WebhookParse>;
  /** Cheap header checks before the body is read or any outside call is made. Returns why it is rejected, or null. */
  precheck?(req: Pick<http.IncomingMessage, 'headers'>): string | null;
  /** A page where the customer manages the plan (card, invoices, cancel), or 'cancel' when the provider has none. */
  manage(ctx: ProviderCtx, sub: SubRow): Promise<Manage>;
  /** Stops future charges at the provider (Account "Cancel", and after a refund or chargeback). */
  cancel?(ctx: ProviderCtx, subscriptionId: string, reason: string): Promise<void>;
}
