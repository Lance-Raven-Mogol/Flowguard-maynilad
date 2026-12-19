-- Partial payment (2026-12-19, panel feedback #3).
-- A bill can be paid in parts. Each confirmed payment (an online payment
-- staff verified, or cash recorded at the office) is kept in installments:
-- amount, method, reference / OR, date, who confirmed it, and the proof. The
-- bill is Partially Paid until the payments reach its amount, then Paid.
-- Safe to re-run.
alter table public.payments add column if not exists installments jsonb not null default '[]'::jsonb;
alter table public.payments drop constraint if exists payments_status_check;
alter table public.payments add constraint payments_status_check
  check (status in ('pending','unpaid','for_verification','partially_paid','paid','rejected','late','overdue'));
