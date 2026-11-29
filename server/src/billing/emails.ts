import { esc, footerLine, layout, sendEmail, type EmailBrand, type EmailMessage } from '../email.ts';
import type { ProviderCtx } from './types.ts';

// Customer billing emails: calm and clear, no jokes, no upsell (docs/VOICE.md: billing = "we" voice is fine).
//  - welcome: plan is on (plan, price, next charge date, how to cancel, refund link). Every provider.
//  - renewal: payment received (PayPal; Dodo/Paddle are the seller there and send their own receipts).
//  - failed: a renewal payment failed, update it in PayPal (PayPal only, same reason).
//  - reminder: a few days before the FIRST renewal (all providers; we took the consent).
// Each one goes out once (public.billing_emails primary key kind + ref).

export type BillingEmailKind = 'welcome' | 'renewal' | 'failed' | 'reminder';

const BTN = 'display:inline-block;background:#6d5cff;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:700';
const AUTOPAY = 'https://www.paypal.com/myaccount/autopay/';
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const day = (d: Date | null) => (d ? d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : null);

export interface BillingEmailData {
  planName: string; priceCents: number; nextDate: Date | null; provider: string; firstName?: string; autopayUrl?: string;
}

function cancelHow(b: EmailBrand, provider: string) {
  return provider === 'paypal'
    ? `Cancel any time in <a href="${esc(b.appUrl)}/app#account">Account</a> (one click) or in PayPal under automatic payments. You keep your plan until the end of the month you paid for.`
    : `Cancel any time from <a href="${esc(b.appUrl)}/app#account">Account</a>. You keep your plan until the end of the month you paid for.`;
}
const cancelHowText = (b: EmailBrand, provider: string) => provider === 'paypal'
  ? `Cancel any time in Account (${b.appUrl}/app#account), one click, or in PayPal under automatic payments. You keep your plan until the end of the month you paid for.`
  : `Cancel any time from Account (${b.appUrl}/app#account). You keep your plan until the end of the month you paid for.`;

export function billingEmail(b: EmailBrand, kind: BillingEmailKind, to: string, d: BillingEmailData): EmailMessage {
  const hi = d.firstName ? `Hi ${d.firstName},` : 'Hi,';
  const price = money(d.priceCents), next = day(d.nextDate);
  const refund = `${b.appUrl}/refund.html`;
  let subject: string, lead: string, leadText: string, extra = '', extraText = '';
  switch (kind) {
    case 'welcome':
      subject = `You're on ${b.brand} ${d.planName}`;
      lead = `Thank you! Your ${esc(d.planName)} plan is on. You pay <b>${price} a month</b>${next ? `, next on <b>${esc(next)}</b>` : ''}. It renews every month until you cancel.`;
      leadText = `Thank you! Your ${d.planName} plan is on. You pay ${price} a month${next ? `, next on ${next}` : ''}. It renews every month until you cancel.`;
      extra = `<p style="margin:0 0 12px;line-height:1.5">Cancel anytime in Account and keep access until the end of the period you paid for. <a href="${esc(refund)}">Refund policy</a>.</p>`;
      extraText = `Cancel anytime in Account and keep access until the end of the period you paid for. Refund policy: ${refund}`;
      break;
    case 'renewal':
      subject = `Payment received: ${b.brand} ${d.planName}`;
      lead = `We received your payment of <b>${price}</b> for ${esc(d.planName)}. Thank you!${next ? ` Your next payment is on <b>${esc(next)}</b>.` : ''}`;
      leadText = `We received your payment of ${price} for ${d.planName}. Thank you!${next ? ` Your next payment is on ${next}.` : ''}`;
      break;
    case 'failed':
      subject = `Your ${b.brand} payment didn't go through`;
      lead = `Your payment of <b>${price}</b> for ${esc(d.planName)} didn't go through. PayPal will try again in a few days. To keep your plan, check the card or balance in PayPal.`;
      leadText = `Your payment of ${price} for ${d.planName} didn't go through. PayPal will try again in a few days. To keep your plan, check the card or balance in PayPal.`;
      extra = `<p style="margin:0 0 16px"><a href="${esc(d.autopayUrl ?? AUTOPAY)}" style="${BTN}">Update in PayPal</a></p>`;
      extraText = `Update in PayPal: ${d.autopayUrl ?? AUTOPAY}`;
      break;
    case 'reminder':
      subject = `Your ${b.brand} plan renews${next ? ` on ${next}` : ' soon'}`;
      lead = `A quick heads-up: your ${esc(d.planName)} plan renews${next ? ` on <b>${esc(next)}</b>` : ' in a few days'} for <b>${price}</b>. Nothing to do if you want to keep it.`;
      leadText = `A quick heads-up: your ${d.planName} plan renews${next ? ` on ${next}` : ' in a few days'} for ${price}. Nothing to do if you want to keep it.`;
      break;
  }
  const html = layout(b.brand, `<p style="margin:0 0 6px">${esc(hi)}</p>
<h2 style="margin:0 0 12px;font-size:20px">${esc(subject)}</h2>
<p style="margin:0 0 12px;line-height:1.5">${lead}</p>${extra}
<p style="margin:0 0 12px;line-height:1.5;font-size:14px;color:#55556a">${cancelHow(b, d.provider)}</p>
<p style="margin:0;font-size:13px;color:#5f5f73">Questions? Just reply, or write to hello@snidget.online.</p>`,
  `You get this because you have a paid ${esc(b.brand)} plan. ${esc(footerLine(b))}`);
  const text = `${hi}\n\n${leadText}\n${extraText ? `\n${extraText}\n` : ''}\n${cancelHowText(b, d.provider)}\n\nQuestions? Just reply, or write to hello@snidget.online.\n\n${footerLine(b)}`;
  return { to, subject, html, text };
}

/** Sends one billing email once (kind + ref). Never throws. */
export async function sendBillingEmail(ctx: Pick<ProviderCtx, 'pool' | 'mailer' | 'cfg'>, kind: BillingEmailKind, ref: string, userId: string,
  data: Partial<BillingEmailData> & { planId: string; provider: string }): Promise<'sent' | 'already' | 'skipped' | 'failed'> {
  if (!ctx.mailer) return 'skipped';
  try {
    const u = (await ctx.pool.query(`select p.email, p.name, pl.name plan_name, pl.price_cents from public.profiles p
      left join public.plans pl on pl.id = $2 where p.id = $1`, [userId, data.planId])).rows[0];
    if (!u?.email) return 'skipped';
    const claimed = await ctx.pool.query('insert into public.billing_emails (kind, ref, user_id) values ($1,$2,$3) on conflict do nothing returning ref', [kind, ref.slice(0, 200), userId]);
    if (!claimed.rowCount) return 'already';
    const b: EmailBrand = { brand: ctx.cfg.email.brand, postalAddress: ctx.cfg.email.postalAddress, appUrl: ctx.cfg.appUrl };
    const msg = billingEmail(b, kind, u.email, {
      planName: data.planName ?? u.plan_name ?? data.planId, priceCents: data.priceCents ?? Number(u.price_cents ?? 0),
      nextDate: data.nextDate ?? null, provider: data.provider, autopayUrl: ctx.cfg.paypal.environment === 'live' ? AUTOPAY : 'https://www.sandbox.paypal.com/myaccount/autopay/', firstName: String(u.name ?? '').trim().split(/\s+/)[0] || undefined,
    });
    const r = await sendEmail(ctx.pool, ctx.mailer, 'billing', userId, msg);
    if (!r.ok) { await ctx.pool.query('delete from public.billing_emails where kind = $1 and ref = $2', [kind, ref.slice(0, 200)]); return 'failed'; }
    return 'sent';
  } catch (e) {
    console.error(`billing email ${kind} failed: ${(e as Error).message}`);
    return 'failed';
  }
}
