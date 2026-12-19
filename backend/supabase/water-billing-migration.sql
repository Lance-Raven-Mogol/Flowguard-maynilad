-- Water Billing for registered customers (2026-12-19, panel feedback #11).
-- The Commercial Department issues one water bill a month to each customer
-- with a CAN: billing period, consumption (cu.m.) and amount. Water bills live
-- in payments next to the service bills, so paying, verifying and recording
-- cash work the same; bill_type tells them apart. Older bills stay 'service'.
-- Safe to re-run.
alter table public.payments add column if not exists bill_type               text not null default 'service';
alter table public.payments add column if not exists billing_period          date;
alter table public.payments add column if not exists consumption             numeric(12,2);
alter table public.payments add column if not exists customer_account_number text;
alter table public.payments drop constraint if exists payments_bill_type_check;
alter table public.payments add constraint payments_bill_type_check check (bill_type in ('service','water'));
create unique index if not exists payments_water_period_idx
  on public.payments (customer_id, billing_period) where bill_type = 'water' and not archived;
