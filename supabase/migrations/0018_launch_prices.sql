-- Launch prices (29 Nov 2026): Pro $17.99, Max $34.99 a month. Must match the PayPal plans in PAYPAL_PLAN_IDS_*
-- and the Dodo products (the webhooks refuse payments below the plan price).
update public.plans set price_cents = 1799 where id = 'basic';
update public.plans set price_cents = 3499 where id = 'pro';
