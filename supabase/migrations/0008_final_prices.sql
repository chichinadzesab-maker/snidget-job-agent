-- Final prices chosen by the owner on 2026-11-25. Internal ids stay (code and Paddle env use them):
--   basic -> shown as "Pro", $11.99/month;  pro -> shown as "Max", $23.99/month.
update public.plans set name = 'Pro', price_cents = 1199 where id = 'basic';
update public.plans set name = 'Max', price_cents = 2399 where id = 'pro';
