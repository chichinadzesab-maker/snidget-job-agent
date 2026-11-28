import type { Config } from '../src/config.ts';
import { signHs256 } from '../src/jwt.ts';
import { TEST_JWT_SECRET } from './helpers.ts';

// Shared by the PayPal and Dodo tests: a config with all three providers on, and a fake fetch that plays both APIs.

export const DODO_SECRET = 'whsec_' + Buffer.from('dodo-test-signing-key-0123456789').toString('base64');

export function billingConfig(cfg: Config): Config {
  return {
    ...cfg,
    billing: { providers: ['paypal', 'dodo', 'paddle'] },
    paypal: { environment: 'sandbox', clientId: 'pp-client', clientSecret: 'pp-secret', webhookId: 'WH-CONFIGURED', plans: { 'P-BASIC': 'basic', 'P-PRO': 'pro' } },
    dodo: { environment: 'test', apiKey: 'dodo-test-key', webhookSecrets: [DODO_SECRET], toleranceSec: 300, products: { pdt_basic: 'basic', pdt_pro: 'pro' } },
  };
}

export const signJwtForTest = (uid: string, email: string) =>
  signHs256({ sub: uid, email, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 600 }, TEST_JWT_SECRET);

type Call = { method: string; url: string; headers: Record<string, string>; body: string };

export function mockProviders() {
  const calls: Call[] = [];
  const paypalSubs = new Map<string, any>();
  const paypalSales = new Map<string, any>();
  const dodoPayments = new Map<string, any>();
  const fails: Array<{ match: string; status: number }> = [];
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    const headers = { ...((init?.headers as Record<string, string>) ?? {}) };
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ method, url, headers, body });
    const f = fails.findIndex((x) => url.includes(x.match));
    if (f >= 0) { const [x] = fails.splice(f, 1); return json({ name: 'INTERNAL_SERVER_ERROR', message: 'boom' }, x.status); }
    const u = new URL(url);
    const p = u.pathname;

    if (u.host === 'api-m.sandbox.paypal.com') {
      if (p === '/v1/oauth2/token') {
        if (headers.Authorization !== `Basic ${Buffer.from('pp-client:pp-secret').toString('base64')}`) return json({ error: 'invalid_client' }, 401);
        return json({ access_token: 'PP-TOKEN', token_type: 'Bearer', expires_in: 32400 });
      }
      if (headers.Authorization !== 'Bearer PP-TOKEN') return json({ name: 'AUTHENTICATION_FAILURE' }, 401);
      if (p === '/v1/notifications/verify-webhook-signature') {
        return json({ verification_status: JSON.parse(body).transmission_sig === 'good' ? 'SUCCESS' : 'FAILURE' });
      }
      if (p === '/v1/billing/subscriptions' && method === 'POST') {
        return json({ id: 'I-NEW', status: 'APPROVAL_PENDING', links: [
          { href: 'https://api-m.sandbox.paypal.com/v1/billing/subscriptions/I-NEW', rel: 'self', method: 'GET' },
          { href: 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-TEST', rel: 'approve', method: 'GET' },
        ] }, 201);
      }
      let m = /^\/v1\/billing\/subscriptions\/([^/]+)\/cancel$/.exec(p);
      if (m && method === 'POST') return new Response(null, { status: 204 });
      m = /^\/v1\/billing\/subscriptions\/([^/]+)$/.exec(p);
      if (m && method === 'GET') return paypalSubs.has(m[1]) ? json(paypalSubs.get(m[1])) : json({ name: 'RESOURCE_NOT_FOUND' }, 404);
      m = /^\/v1\/payments\/sale\/([^/]+)$/.exec(p);
      if (m) return paypalSales.has(m[1]) ? json(paypalSales.get(m[1])) : json({ name: 'INVALID_RESOURCE_ID' }, 404);
    }
    if (u.host === 'test.dodopayments.com') {
      if (headers.Authorization !== 'Bearer dodo-test-key') return json({ message: 'unauthorized' }, 401);
      if (p === '/checkouts' && method === 'POST') return json({ session_id: 'cks_1', checkout_url: 'https://test.checkout.dodopayments.com/session/cks_1' });
      if (/^\/customers\/[^/]+\/customer-portal\/session$/.test(p) && method === 'POST') return json({ link: 'https://test.customer.dodopayments.com/portal/abc' });
      let m = /^\/subscriptions\/([^/]+)$/.exec(p);
      if (m && method === 'PATCH') return json({ subscription_id: m[1], status: 'cancelled' });
      m = /^\/payments\/([^/]+)$/.exec(p);
      if (m) return dodoPayments.has(m[1]) ? json(dodoPayments.get(m[1])) : json({ message: 'not found' }, 404);
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  }) as typeof fetch;

  return {
    fetch: fetchImpl, calls, paypalSubs, paypalSales, dodoPayments,
    /** The next request whose URL contains `match` answers with this HTTP status. */
    failNext(match: string, status: number) { fails.push({ match, status }); },
  };
}
