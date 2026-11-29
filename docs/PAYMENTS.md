# Payments: how to turn each provider on

Snidget can sell through three providers. Code: `server/src/billing/` (one small interface, one file per provider) and
`server/src/paddle.ts`. Tests: `server/test/billing-paypal.test.ts`, `billing-dodo.test.ts`, `paddle.test.ts`.

| Provider | Checkout shows | Who is the seller | Status (2026-11-28) |
|---|---|---|---|
| **PayPal Business** | "Pay with PayPal" button, redirect to PayPal | **You** (Saba Tchitchinadze). PayPal only processes the payment. You handle tax and refunds | Ready. Needs your PayPal account + keys |
| **Dodo Payments** | "Card, Apple Pay, Google Pay" button, redirect to Dodo checkout | **Dodo** (merchant of record: tax, receipts, refunds) | Built from the docs and mocked tests. Waiting for Dodo's approval |
| **Paddle** | Same card button, Paddle overlay | **Paddle** (merchant of record) | Kept working while the appeal is pending |

## How it works (short)

- `BILLING_PROVIDERS="paypal,dodo,paddle"` (default) sets the order. A provider is used **only when all its keys are set**.
  Production refuses to start when a provider is half set up (some keys but not all).
- The plans dialog shows at most **one card button** (the first enabled of Dodo / Paddle) and **one PayPal button**.
- Access comes from verified webhooks, or from **our own server reading the subscription from PayPal** when the buyer
  comes back (`POST /api/billing/confirm`, see Hardening). Never from what the browser says. Until then the app shows
  "Confirming your payment…" and polls until the plan changes.
- Every webhook is stored once in `public.webhook_events` (ids `paypal:WH-…`, `dodo:msg_…`; Paddle ids as before).
  Retries and replays are answered `duplicate`. Older events never overwrite newer ones. An old subscription that ends
  never removes a newer one (for example a customer who moved from PayPal to card).
- Failed renewal: `past_due`, access kept for `PAST_DUE_GRACE_DAYS` (default 7) while the provider retries.
- **Full refund or chargeback: paid access ends at once and the subscription is cancelled at the provider**, so it
  never charges again. Partial refunds change nothing.
- Cancel: PayPal customers cancel in Account ("Cancel plan", calls PayPal) or in their PayPal account. Dodo and Paddle
  customers use the provider's billing page ("Cancel, pause or manage billing"). The paid month is always kept.
- One paid subscription at a time: checkout answers "cancel your current plan first" so nobody is charged twice.
  If a second subscription still goes active (two checkout tabs both approved), the webhook keeps the current plan and
  cancels the new one at the provider (PayPal / Dodo). Its first payment must be refunded by you: look for
  `webhook_events.outcome = 'duplicate_sub_cancelled'`.
- PayPal money checks: a subscription created with its own price (`plan_overridden`) never grants a plan, and a
  `PAYMENT.SALE.COMPLETED` that is not USD or is below the plan price is ignored (`ignored_amount_mismatch …`).
- PayPal failed renewal: access runs on the grace period only (from the first failure, not extended by later
  events), never until PayPal's next billing date.
  Plan switching inside the provider (PayPal revise, Dodo change plan) is not built yet.
- Migration `0015_billing_hardening.sql` (disputes, consent records, billing emails, alert throttle). No CSP change
  (all checkouts are plain redirects).
- Webhook URLs: `https://snidget.online/webhooks/paypal`, `/webhooks/dodo`, `/webhooks/paddle`. No login, never
  redirected (the old-host redirect skips `/webhooks/*`).

## Hardening (2026-11-28)

- **Owner alerts** (`server/src/billing/alerts.ts`): email to `hello@snidget.online` (same inbox as the uptime alerts;
  override with `OWNER_ALERT_EMAIL`) for: duplicate subscription auto-cancelled (names the one to refund), dispute
  opened / won, chargeback or lost dispute, provider cancel failed, payment for no known user, payment that did not
  match our plan/price, a billing handler error, webhook rejections piling up (25+ in 10 minutes), PayPal checkout
  failing, nightly reconcile problems. Throttled per kind (`public.billing_alerts`, 30 minutes to 24 hours) and at
  most 40 a day. Sent with the app's Resend key; without it they only go to the server log.
- **Return page**: PayPal sends the buyer to `/app?checkout=success&provider=paypal&subscription_id=I-…`. The app calls
  `POST /api/billing/confirm`; the server GETs the subscription from PayPal and applies it only if `custom_id` is the
  signed-in user, the plan is ours (not `plan_overridden`) and the status is ACTIVE. Same code and idempotency as the
  webhooks (event id `sync:…` built from the PayPal state), so the later webhook is a no-op. 30 calls/hour per user.
- **Disputes**: `CUSTOMER.DISPUTE.CREATED` sets `subscriptions.disputed_at` and **pauses paid features**
  (`user_entitlements` ignores a disputed row; plan, period and PayPal state are kept). Chosen because it is the usual
  practice and stops paid use while the buyer asks for the money back. `CUSTOMER.DISPUTE.RESOLVED` with
  RESOLVED_SELLER_FAVOUR / CANCELED_BY_BUYER / DENIED restores; RESOLVED_BUYER_FAVOUR / RESOLVED_WITH_PAYOUT /
  ACCEPTED / REFUNDED ends the plan like a chargeback (and cancels at PayPal). Unknown outcome: stays paused. A CREATED
  that arrives after its RESOLVED is ignored. Account shows "Paused" with a short note. Answer disputes in PayPal >
  Resolution Center (10 days). Evidence: `checkout_consents`, `email_log` receipts, the user's searches.
- **Webhook flood guard** (`server/src/billing/guard.ts` + each provider's `precheck`): before the body is read or
  PayPal is called: body at most 256 KB, 120 requests/minute per IP, all signature headers present and sane, PayPal
  cert URL on `api(-m)(.sandbox).paypal.com`; at most 300 PayPal verify calls per 10 minutes (then 503: PayPal retries).
- **Auto-renewal consent** (California ARL): each paid plan shows "$X today, then $X every month until you cancel.
  Cancel anytime in Account." and an unticked box "I agree to the Terms and that my plan renews monthly until I
  cancel". Pay buttons stay disabled until it is ticked, and the server refuses a checkout without `consent: true`.
  Each checkout start is stored in `public.checkout_consents` (time, plan, price, provider, `TERMS_VERSION` from
  `billing/checkout.ts`, the exact text, a keyed hash of the IP, the PayPal subscription id). **Bump `TERMS_VERSION`
  when the Terms change.** Deleted with the account, and after 3 years.
- **Emails** (`server/src/billing/emails.ts`, each one once via `public.billing_emails`): welcome/receipt when a plan
  starts (all providers: plan, price, next date, how to cancel, refund link); PayPal only (Dodo/Paddle send their own):
  "Payment received" on each renewal, "Your payment didn't go through" with the PayPal link (once per month of
  failures); all providers: one reminder about 3 days before the **first** renewal.
- **Checkout failure**: the buyer sees "PayPal is having a moment. Try card, or try again later." (or the card / PayPal
  twin), never a raw error; the owner gets the real error by alert.
- **Nightly reconcile** (`server/src/billing/jobs.ts`): once a day (hourly timer in the API process, which has the PayPal
  keys; also the worker tick where they exist) every PayPal subscription that gives or may give access is read with
  GET and applied through the same path. Fixes missed CANCELLED / SUSPENDED / PAYMENT.FAILED / renewals. Unchanged ones
  are stored duplicates. 404s or errors: one alert.
- **Buy flow** (`src/ui/hosted.js`): buttons lock while the checkout opens (a double click can't start two), Back from
  PayPal reloads a fresh page, Cancel is a dialog naming the end date, Account shows "Renews on …" / "Ends on …" /
  failed payment / paused, the billing page opens without being blocked on phones.

## 1. PayPal (can go live today)

### What you do once (owner)

1. **PayPal Business account** at paypal.com (country Georgia, your legal name, the same as on the site). Confirm the
   email, add and confirm your bank card or bank account, finish the identity check. In Settings, make sure payments in
   **USD are accepted** (not blocked "for a currency I don't hold"); NOT VERIFIED where this setting sits for Georgia.
2. Log in at **developer.paypal.com** with that account. **Apps & Credentials**.
3. **Sandbox first** (10 minutes, optional but recommended): Sandbox tab > Create App (Merchant) > copy *Client ID* and
   *Secret*. On your PC, in `server/`:

   ```
   PAYPAL_ENV=sandbox PAYPAL_CLIENT_ID=... PAYPAL_CLIENT_SECRET=... node scripts/paypal-setup.ts --webhook https://snidget.online/webhooks/paypal
   ```

   (PowerShell: set `$env:PAYPAL_ENV='sandbox'` etc. first, then `node scripts/paypal-setup.ts --webhook ...`.)
   It creates the product "Snidget", the plans **Snidget Pro $17.99/month** and **Snidget Max $34.99/month**, and the
   webhook with these events: BILLING.SUBSCRIPTION.ACTIVATED / UPDATED / CANCELLED / SUSPENDED / EXPIRED /
   PAYMENT.FAILED, PAYMENT.SALE.COMPLETED / REFUNDED / REVERSED. It prints the env lines (no secrets).
   `--dry-run` shows what it would send. The keys can also sit in `server/.env` (never commit that file).
4. Put into **Render > Environment**: `PAYPAL_ENV`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`,
   `PAYPAL_PLAN_IDS_BASIC`, `PAYPAL_PLAN_IDS_PRO`. Save (Render redeploys).
   While the site runs on sandbox keys, real visitors could open a sandbox PayPal page and could not pay; keep the
   sandbox test short, or set `BILLING_PROVIDERS=paddle` meanwhile so nobody sees the button.
5. Sandbox test: in developer.paypal.com > Testing Tools > Sandbox accounts there is a test *Personal* account. Buy Pro
   with it on snidget.online, check that Account shows Pro, press "Cancel plan", check "Ends on". Webhook deliveries are
   listed under your sandbox app > Webhooks events. (Dashboard "simulated" events cannot be verified by PayPal itself,
   so they are rejected with 401; that is expected.)
6. **Live**: Apps & Credentials > **Live** tab > Create App > Client ID + Secret. Run the same script with
   `PAYPAL_ENV=live` and the live keys (creates live plans + live webhook). Replace all six env values in Render with
   the live ones (sandbox and live ids never mix).
7. First real check: buy Pro with a **different** PayPal account (you cannot pay yourself), see Pro in Account, then
   refund it in PayPal (Activity > the payment > Issue a refund). Snidget should go back to Free within a minute and
   the subscription is cancelled at PayPal.

### Good to know (PayPal)

- You are the seller: sales tax / VAT and your Georgian tax filings are yours (ask your accountant). Terms, Refund and
  Privacy pages already say so.
- **Guest card payments ("Debit or Credit Card" without a PayPal account) for subscriptions: NOT VERIFIED.**
  PayPal's own sources disagree for subscriptions; PayPal's guest-payments country list
  (developer.paypal.com/docs/archive/payments/guest-payments/supported-countries/, updated 2026-09-14) does **not**
  list Georgia, and direct card subscriptions via the API are "available only for non-3DS cards and for merchants in
  US and AU" (Subscriptions API spec). Expect most buyers to need a PayPal account. Cards come with Dodo.
- PayPal holds or limits new accounts' money sometimes (NOT VERIFIED for your case). Keep the refund policy visible.
- Webhook events: the setup script now also subscribes `BILLING.SUBSCRIPTION.RE-ACTIVATED`,
  `CUSTOMER.DISPUTE.CREATED` and `CUSTOMER.DISPUTE.RESOLVED`. The live and sandbox webhooks made before 2026-11-28 do
  not have them yet: add them in developer.paypal.com > your app > Webhooks > Edit (tick "Billing subscription
  re-activated", "Customer dispute created", "Customer dispute resolved"). Without RE-ACTIVATED a re-activated
  subscription still recovers on its next `PAYMENT.SALE.COMPLETED` (or the nightly reconcile); without the dispute
  events disputes are not paused or alerted (PayPal still emails you).
- The sandbox webhook also points at `https://snidget.online/webhooks/paypal`. While production runs live keys,
  sandbox events are rejected there (401, signature checked against the live webhook id) and PayPal sandbox keeps
  retrying them: harmless, but noise in the logs. Point the sandbox webhook at a test server or delete it.
- Facts and endpoints used are listed at the top of `server/src/billing/paypal.ts` (checked 2026-11-28 on
  developer.paypal.com: Subscriptions v1 spec, Webhooks verify-webhook-signature, event names, Catalog Products).

## 2. Dodo Payments (switch on when approved)

1. After approval, in the Dodo dashboard (**Test mode** first): create two **subscription products**, monthly, USD:
   "Snidget Pro" $17.99 and "Snidget Max" $34.99 (tax category: SaaS / digital service). Copy the product ids (`pdt_…`).
2. Developer > **API keys**: create a key.
3. Developer > **Webhooks**: add endpoint `https://snidget.online/webhooks/dodo`, events: all `subscription.*`,
   `payment.succeeded`, `refund.succeeded`, `dispute.*`. Copy the signing secret (`whsec_…`).
4. Settings: set the customer-portal return URL to `https://snidget.online/app#account` (the app also sends it).
5. Render env: `DODO_ENV=test`, `DODO_API_KEY`, `DODO_WEBHOOK_SECRET`, `DODO_PRODUCT_IDS_BASIC`, `DODO_PRODUCT_IDS_PRO`.
   The card button now uses Dodo (it comes before Paddle in `BILLING_PROVIDERS`).
6. Test with Dodo's test cards: buy, see the plan, open "Cancel, pause or manage billing", cancel at period end,
   refund from the dashboard (access ends at once).
7. Live: same steps in live mode, `DODO_ENV=live` and the live key / secret / product ids.

NOT VERIFIED (no account yet): that checkout `metadata.user_id` is copied onto the subscription (we also match by Dodo
customer id and by the account email), and the exact event payloads (assumed to be the API objects, as the docs say).
Watch `public.webhook_events.outcome` on the first test purchase: `applied` is good, `no_user` means the matching needs
a look. Docs used are listed at the top of `server/src/billing/dodo.ts`.

## 3. Paddle (appeal pending)

Unchanged: `PADDLE_*` env vars (see `server/.env.example` and `server/README.md`). If Paddle and Dodo are both set,
the first in `BILLING_PROVIDERS` gets the card button. To hide Paddle without deleting its keys:
`BILLING_PROVIDERS=paypal,dodo`.

## 4. Checking that it works

- `public.webhook_events`: every event, its `provider`, `outcome` (`applied`, `duplicate`, `ignored_old`,
  `ignored_other_sub`, `refunded`, `refund_partial`, `chargeback`, `no_user`, `unknown_price …`, `error: …`).
  `error` rows are retried by the provider; `unknown_price` means a plan/product id is missing in the env.
- `public.subscriptions`: one row per user (`provider`, `status`, `current_period_end`, `cancel_at_period_end`).
- Server log lines `paypal webhook rejected: …` / `dodo webhook rejected: …` show signature problems
  (wrong `PAYPAL_WEBHOOK_ID` or `DODO_WEBHOOK_SECRET`, or sandbox/live mixed up).
