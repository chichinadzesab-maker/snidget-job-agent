// One-time PayPal setup (sandbox first, then live): creates the catalog product, the two monthly billing plans
// (Pro $17.99 = plan id "basic", Max $34.99 = plan id "pro") and, with --webhook, the webhook for our server.
// Prints the env lines to paste into Render. Prints NO secrets.
//
//   cd server
//   PAYPAL_ENV=sandbox PAYPAL_CLIENT_ID=... PAYPAL_CLIENT_SECRET=... node scripts/paypal-setup.ts
//   PAYPAL_ENV=sandbox PAYPAL_CLIENT_ID=... PAYPAL_CLIENT_SECRET=... node scripts/paypal-setup.ts --webhook https://snidget.online/webhooks/paypal
//   (the keys can also come from server/.env)
//
// Options: --dry-run (show what would be sent), --product <PROD-id> (reuse an existing catalog product, e.g. to add new-price plans), --webhook <url> (also create the webhook), --only-webhook <url>.
// PayPal API (checked 2026-11-28, developer.paypal.com specs): POST /v1/catalogs/products { name, type: SERVICE,
// category: SOFTWARE }, POST /v1/billing/plans { product_id, name, status: ACTIVE, billing_cycles, payment_preferences },
// POST /v1/notifications/webhooks { url, event_types: [{ name }] }.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { paypalCall } from '../src/billing/paypal.ts';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const value = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

const envFile = path.join(import.meta.dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(PAYPAL_[A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}
const cfg = loadConfig(process.env, 'test');
if (!cfg.paypal.clientId || !cfg.paypal.clientSecret) {
  console.error('Set PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET (and PAYPAL_ENV=sandbox|live). See docs/PAYMENTS.md.');
  process.exit(1);
}
const ctx = { cfg, fetchImpl: fetch };
const dry = flag('--dry-run');
const send = async (p: string, body: unknown) => {
  if (dry) { console.log(`[dry-run] POST ${p}\n${JSON.stringify(body, null, 2)}`); return { id: `DRY-${p.split('/').pop()}` }; }
  return paypalCall(ctx, 'POST', p, body);
};

export const WEBHOOK_EVENTS = [
  'BILLING.SUBSCRIPTION.ACTIVATED', 'BILLING.SUBSCRIPTION.UPDATED', 'BILLING.SUBSCRIPTION.CANCELLED',
  'BILLING.SUBSCRIPTION.SUSPENDED', 'BILLING.SUBSCRIPTION.EXPIRED', 'BILLING.SUBSCRIPTION.PAYMENT.FAILED',
  'BILLING.SUBSCRIPTION.RE-ACTIVATED', // a suspended subscription is active again (exact name from GET /v1/notifications/webhooks-event-types)
  'CUSTOMER.DISPUTE.CREATED', // dispute opened: paid features paused, owner alerted
  'CUSTOMER.DISPUTE.RESOLVED', // dispute ended: restored (we won) or ended like a chargeback (buyer won)
  'PAYMENT.SALE.COMPLETED', 'PAYMENT.SALE.REFUNDED', 'PAYMENT.SALE.REVERSED',
];

// Must match public.plans.price_cents (the webhook refuses payments below the plan price).
const PRO_PRICE = '17.99', MAX_PRICE = '34.99';

function plan(productId: string, name: string, price: string) {
  return {
    product_id: productId, name, status: 'ACTIVE',
    description: `${name}: monthly subscription, renews every month until cancelled`,
    billing_cycles: [{
      frequency: { interval_unit: 'MONTH', interval_count: 1 }, tenure_type: 'REGULAR', sequence: 1,
      total_cycles: 0, // 0 = renews until cancelled
      pricing_scheme: { fixed_price: { value: price, currency_code: 'USD' } },
    }],
    payment_preferences: { auto_bill_outstanding: true, setup_fee_failure_action: 'CANCEL', payment_failure_threshold: 3 },
  };
}

console.log(`PayPal ${cfg.paypal.environment}${dry ? ' (dry run)' : ''}`);
const lines: string[] = [`PAYPAL_ENV=${cfg.paypal.environment}`];
if (!value('--only-webhook')) {
  const existing = value('--product');
  const product = existing ? { id: existing } : await send('/v1/catalogs/products', {
    name: 'Snidget', type: 'SERVICE', category: 'SOFTWARE',
    description: 'Snidget: personal job search assistant (monthly subscription)', home_url: 'https://snidget.online',
  });
  console.log(`product ${product.id}`);
  const pro = await send('/v1/billing/plans', plan(product.id, 'Snidget Pro', PRO_PRICE));
  const max = await send('/v1/billing/plans', plan(product.id, 'Snidget Max', MAX_PRICE));
  console.log(`plan Pro $${PRO_PRICE}/month: ${pro.id}\nplan Max $${MAX_PRICE}/month: ${max.id}`);
  lines.push(`PAYPAL_PLAN_IDS_BASIC=${pro.id}`, `PAYPAL_PLAN_IDS_PRO=${max.id}`);
}
const hook = value('--webhook') ?? value('--only-webhook');
if (hook) {
  if (!/^https:\/\//.test(hook)) { console.error('The webhook URL must start with https://'); process.exit(1); }
  const w = await send('/v1/notifications/webhooks', { url: hook, event_types: WEBHOOK_EVENTS.map((name) => ({ name })) });
  console.log(`webhook ${w.id} -> ${hook}`);
  lines.push(`PAYPAL_WEBHOOK_ID=${w.id}`);
}
console.log('\nAdd these to the server environment (Render > Environment), next to PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET:\n');
console.log(lines.join('\n'));
