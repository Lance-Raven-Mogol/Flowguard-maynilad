-- Materials used on a job order (2026-11-28).
-- When completing a job order, the team leader records how much of each
-- released material was actually used. Released minus used, returned and
-- reported Not in Good Condition is what is still unaccounted for: the
-- Inventory Officer and General Manager are alerted until it is returned.
-- Older job orders stay empty and are not checked. Safe to re-run.
alter table public.job_orders add column if not exists used_materials jsonb not null default '[]'::jsonb;
