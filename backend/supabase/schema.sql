-- ============================================================================
-- FlowGuard — Supabase schema (all modules)
-- Run via:  SUPABASE_ACCESS_TOKEN=sbp_xxx node scripts/migrate.mjs
-- or paste into the Supabase SQL Editor. Idempotent: safe to re-run.
-- ============================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- Users -----
create table if not exists public.app_users (
  id            uuid primary key default gen_random_uuid(),
  full_name     text        not null,
  email         text        not null unique,
  role          text        not null check (
                  role in (
                    'customer','zone-specialist','general-manager',
                    'inventory-officer','technical-team','contractor',
                    'inhouse-team','commercial-department'
                  )
                ),
  password_hash text        not null,
  created_at    timestamptz not null default now()
);
alter table public.app_users add column if not exists start_date    date;
alter table public.app_users add column if not exists is_archived   boolean not null default false;
alter table public.app_users add column if not exists avatar_url    text;
alter table public.app_users add column if not exists barangay      text    not null default 'Boac';
alter table public.app_users add column if not exists otp_secret    text;
alter table public.app_users add column if not exists otp_enabled   boolean not null default false;
alter table public.app_users add column if not exists job_level     text;
create index if not exists app_users_email_idx on public.app_users (lower(email));

-- ----------------------------------------------------- Incident module ------
create table if not exists public.incidents (
  id          uuid primary key default gen_random_uuid(),
  ref_code    text unique not null,
  type        text not null default 'complaint'
              check (type in ('complaint','leak','new-connection','disconnection','other')),
  description text not null,
  location    text,
  urgency     text check (urgency in ('low','medium','high')),
  status      text not null default 'under_verification'
              check (status in ('under_verification','in_progress','for_estimation','for_billing','resolved','cancelled','declined')),
  reported_by text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
-- Migrate existing tables: replace the old status check constraint (without
-- for_billing) with the new one that includes it. Safe to re-run (DO block
-- checks if the old constraint exists before dropping).
do $$ begin
  -- Drop old constraint if it exists (any version)
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.incidents'::regclass
      and conname = 'incidents_status_check'
  ) then
    alter table public.incidents drop constraint incidents_status_check;
  end if;
  -- Migrate any existing rows that use old status values
  update public.incidents set status = 'for_estimation'  where status = 'scheduled';
  -- Add new constraint
  begin
    alter table public.incidents
      add constraint incidents_status_check
      check (status in ('under_verification','in_progress','for_estimation','for_billing','resolved','cancelled','declined'));
  exception when duplicate_object then null;
  end;
end $$;

-- ---------------------------------------------------- Job order module ------
create table if not exists public.job_orders (
  id             uuid primary key default gen_random_uuid(),
  ref_code       text unique not null,
  incident_ref   text,
  title          text not null,
  scope          text,
  team           text check (team in ('in-house','contractor')),
  assigned_to    text,
  estimated_cost numeric(12,2) default 0,
  scheduled_date date,
  schedule_period text check (schedule_period in ('AM','PM')),
  scheduled_start_time time,
  scheduled_end_time time,
  status         text not null default 'pending'
                 check (status in ('pending','in_progress','completed','cancelled')),
  created_at     timestamptz not null default now()
);

-- ----------------------------------------------------- Inventory module -----
create table if not exists public.materials (
  id          uuid primary key default gen_random_uuid(),
  sku         text unique not null,
  name        text not null,
  category    text,
  description text,
  quantity    integer not null default 0,
  unit        text default 'units',
  unit_price  numeric(12,2) default 0,
  supplier    text,
  source      text default 'mother-company',
  min_level   integer not null default 10,
  status      text not null default 'in_stock'
              check (status in ('in_stock','low_stock','out_of_stock','defective')),
  created_at  timestamptz not null default now()
);

create table if not exists public.material_requests (
  id            uuid primary key default gen_random_uuid(),
  ref_code      text unique not null,
  material_sku  text,
  material_name text,
  job_order_ref text,
  quantity      integer not null default 1,
  requested_by  text,
  status        text not null default 'pending'
                check (status in ('pending','approved','released','rejected')),
  created_at    timestamptz not null default now()
);

-- --------------------------------------------- Asset lifecycle module -------
create table if not exists public.assets (
  id                      uuid primary key default gen_random_uuid(),
  asset_tag               text unique not null,
  name                    text not null,
  type                    text,
  location                text,
  install_date            date,
  expected_lifespan_years integer default 10,
  last_maintenance        date,
  condition               text not null default 'good'
                          check (condition in ('good','needs_maintenance','needs_replacement','dispose')),
  created_at              timestamptz not null default now()
);

-- ----------------------------------------------- Service advisory module ----
create table if not exists public.advisories (
  id           uuid primary key default gen_random_uuid(),
  title        text not null,
  body         text,
  area         text,
  type         text not null default 'maintenance'
               check (type in ('maintenance','interruption','emergency')),
  status       text not null default 'draft'
               check (status in ('draft','approved','published')),
  created_at   timestamptz not null default now(),
  published_at timestamptz
);

-- ------------------------------------------ Pending registrations (OTP) -----
create table if not exists public.pending_registrations (
  id            uuid primary key default gen_random_uuid(),
  full_name     text        not null,
  email         text        not null unique,
  password_hash text        not null,
  barangay      text        default 'Boac',
  otp_code      text        not null,
  otp_expires   timestamptz not null,
  attempts      integer     not null default 0,
  created_at    timestamptz not null default now()
);
create index if not exists pending_registrations_email_idx on public.pending_registrations (lower(email));

-- Incremental columns (safe to re-run).
alter table public.app_users         add column if not exists avatar_url text;
alter table public.app_users         add column if not exists start_date date;
alter table public.app_users         add column if not exists is_archived boolean not null default false;
alter table public.app_users         add column if not exists barangay text default 'Boac';
alter table public.app_users         add column if not exists otp_secret text;
alter table public.app_users         add column if not exists otp_enabled boolean not null default false;
alter table public.app_users         alter column otp_enabled set default false;
-- Serial number for customer accounts (CUST-#####). Populated on customer creation.
alter table public.app_users         add column if not exists serial_number text unique;
-- Back-fill serial numbers for existing customers that don't have one yet.
do $$ declare rec record; seq integer := 1; begin
  for rec in
    select id from public.app_users
    where role = 'customer' and serial_number is null
    order by created_at
  loop
    loop
      begin
        update public.app_users
           set serial_number = 'CUST-' || lpad(seq::text, 5, '0')
         where id = rec.id;
        seq := seq + 1;
        exit;
      exception when unique_violation then
        seq := seq + 1;
      end;
    end loop;
  end loop;
end $$;
-- Make incidents.urgency nullable (Commercial Dept/GM sets it; null = not yet assessed).
alter table public.incidents         alter column urgency drop not null;
alter table public.incidents         alter column urgency drop default;
-- Drop the old urgency check constraint and re-add allowing NULL.
do $$ begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.incidents'::regclass
      and conname = 'incidents_urgency_check'
  ) then
    alter table public.incidents drop constraint incidents_urgency_check;
  end if;
  begin
    alter table public.incidents
      add constraint incidents_urgency_check
      check (urgency in ('low','medium','high'));
  exception when duplicate_object then null;
  end;
end $$;
alter table public.incidents         add column if not exists archived boolean not null default false;
-- Zone-specialist remarks forwarded to the technical team + customer photo evidence.
alter table public.incidents         add column if not exists remarks text;
-- Separate on-site plan and the customer account designated to own/pay the bill.
alter table public.incidents         add column if not exists site_action text;
alter table public.incidents         add column if not exists site_action_updated_at timestamptz;
-- Structured Site Visit Plan (#19): date + AM/PM, companions (names), materials to bring.
alter table public.incidents         add column if not exists site_visit_date       date;
alter table public.incidents         add column if not exists site_visit_period     text;
alter table public.incidents         add column if not exists site_visit_companions jsonb not null default '[]'::jsonb;
alter table public.incidents         add column if not exists site_visit_materials  jsonb not null default '[]'::jsonb;
alter table public.incidents         add column if not exists site_visit_notes      text;
alter table public.incidents         add column if not exists reported_by_id uuid;
alter table public.incidents         add column if not exists bill_to_customer_id uuid;
alter table public.incidents         add column if not exists bill_to_customer_name text;
alter table public.incidents         add column if not exists bill_to_serial_number text;
create index if not exists incidents_reported_by_id_idx on public.incidents (reported_by_id);
create index if not exists incidents_bill_to_customer_id_idx on public.incidents (bill_to_customer_id);
alter table public.incidents         add column if not exists images  jsonb not null default '[]'::jsonb;
-- Estimated cost added by the Technical Team (triggers for_estimation status).
alter table public.incidents         add column if not exists estimated_cost numeric(12,2);
alter table public.job_orders        add column if not exists archived boolean not null default false;
-- Team assignment for a job order (general manager assigns a tech-team crew).
alter table public.job_orders        add column if not exists team_name    text;
alter table public.job_orders        add column if not exists team_leader  text;
alter table public.job_orders        add column if not exists team_members jsonb not null default '[]'::jsonb;
alter table public.job_orders        add column if not exists schedule_period text;
alter table public.job_orders        add column if not exists scheduled_start_time time;
alter table public.job_orders        add column if not exists scheduled_end_time time;

-- Technical Department roster calendar. Manual entries are maintained from
-- the Team Schedule tab; job_order entries are rebuilt from JO assignments.
create table if not exists public.team_schedules (
  id              uuid primary key default gen_random_uuid(),
  member_id       uuid not null,
  member_name     text not null,
  member_role     text not null check (member_role in ('inhouse-team','contractor')),
  schedule_date   date not null,
  schedule_period text not null check (schedule_period in ('AM','PM','NO_WORK')),
  activity        text not null,
  source          text not null default 'manual' check (source in ('manual','job_order')),
  job_order_ref   text,
  archived        boolean not null default false,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists team_schedules_date_idx on public.team_schedules (schedule_date);
create index if not exists team_schedules_member_idx on public.team_schedules (member_id, schedule_date);
create unique index if not exists team_schedules_job_member_idx
  on public.team_schedules (job_order_ref, member_id)
  where job_order_ref is not null;
alter table public.team_schedules drop constraint if exists team_schedules_schedule_period_check;
alter table public.team_schedules add constraint team_schedules_schedule_period_check
  check (schedule_period in ('AM','PM','NO_WORK'));

alter table public.materials         add column if not exists archived boolean not null default false;
alter table public.materials         add column if not exists weight_kg numeric(10,2) default 0;
alter table public.materials         add column if not exists size text;
alter table public.materials         add column if not exists color text;
alter table public.material_requests add column if not exists archived boolean not null default false;
-- Set once, server-side, when an approved request's stock has been deducted
-- from inventory — guarantees the deduction happens exactly once.
alter table public.material_requests add column if not exists stock_deducted boolean not null default false;
-- Unified Requests migration: material_requests now absorbs supply_requests.
-- request_type: 'mrf'      = formal Material Request Form (linked to job order / SKU)
--               'general'  = informal supply/general request (formerly supply_requests)
--               'purchase' = procurement request with pricing (formerly purchase_requests)
alter table public.material_requests add column if not exists request_type    text not null default 'mrf'
                                     check (request_type in ('mrf','general','purchase'));
alter table public.material_requests add column if not exists reason          text;
alter table public.material_requests add column if not exists requested_by_id uuid;
-- Purchase-type columns (formerly in purchase_requests)
alter table public.material_requests add column if not exists category    text;
alter table public.material_requests add column if not exists description text;
alter table public.material_requests add column if not exists unit        text default 'units';
alter table public.material_requests add column if not exists min_level   integer default 10;
alter table public.material_requests add column if not exists weight_kg   numeric(10,2) default 0;
alter table public.material_requests add column if not exists size        text;
alter table public.material_requests add column if not exists color       text;
alter table public.material_requests add column if not exists unit_price  numeric(12,2) default 0;
alter table public.material_requests add column if not exists total_cost  numeric(12,2) default 0;
alter table public.material_requests add column if not exists source      text default 'external';
alter table public.material_requests add column if not exists supplier    text;
alter table public.material_requests add column if not exists justification text;
-- Customer general-request fulfillment fields
--   payment_option: how the customer intends to pay ('cash_on_delivery' or 'gcash')
--   delivery_address: where to deliver the requested item (pre-filled from the customer's barangay)
alter table public.material_requests add column if not exists payment_option   text;
alter table public.material_requests add column if not exists delivery_address text;
-- MRF workflow + multi-material requests: pending → verified (Inventory) → approved (GM) → released (Inventory).
alter table public.material_requests add column if not exists items       jsonb not null default '[]'::jsonb;
alter table public.material_requests add column if not exists verified_by text;
alter table public.material_requests add column if not exists verified_at timestamptz;
alter table public.material_requests add column if not exists approved_by text;
alter table public.material_requests add column if not exists approved_at timestamptz;
alter table public.material_requests add column if not exists released_by text;
alter table public.material_requests add column if not exists released_at timestamptz;
alter table public.material_requests drop constraint if exists material_requests_status_check;
alter table public.material_requests add constraint material_requests_status_check
  check (status in ('pending','verified','approved','released','rejected','ordered','received'));
-- supply_requests and purchase_requests are superseded by material_requests.
-- Kept in schema for backward compatibility; no new rows should be written here.
alter table public.assets            add column if not exists archived boolean not null default false;
alter table public.advisories        add column if not exists archived boolean not null default false;

-- ----------------------------------------------- Audit log -----------------
create table if not exists public.audit_logs (
  id          uuid primary key default gen_random_uuid(),
  entity      text        not null,
  entity_id   text,
  action      text        not null,
  actor       text,
  actor_role  text,
  details     jsonb       not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
alter table public.audit_logs add column if not exists archived boolean not null default false;

-- --------------------------------------------- Supplier profiles -----------
-- Must be created BEFORE material_requests.supplier_id references it.
create table if not exists public.suppliers (
  id              uuid primary key default gen_random_uuid(),
  name            text unique not null,
  contact_person  text,
  email           text,
  phone           text,
  address         text,
  notes           text,
  status          text not null default 'active' check (status in ('active','inactive')),
  archived        boolean not null default false,
  created_at      timestamptz not null default now()
);

-- Now safe to add supplier_id FK columns (suppliers table exists).
alter table public.material_requests add column if not exists supplier_id uuid references public.suppliers(id) on delete set null;
alter table public.materials         add column if not exists supplier_id uuid references public.suppliers(id) on delete set null;

-- --------------------------------------------- Purchase requests -----------
create table if not exists public.purchase_requests (
  id              uuid primary key default gen_random_uuid(),
  ref_code        text unique not null,
  material_name   text not null,
  quantity        integer not null default 1,
  unit            text default 'units',
  unit_price      numeric(12,2) default 0,
  total_cost      numeric(12,2) default 0,
  supplier        text,
  justification   text,
  requested_by    text,
  status          text not null default 'pending'
                  check (status in ('pending','approved','ordered','received','rejected')),
  created_at      timestamptz not null default now()
);
alter table public.purchase_requests add column if not exists archived boolean not null default false;
alter table public.purchase_requests add column if not exists supplier_id uuid references public.suppliers(id) on delete set null;
alter table public.purchase_requests add column if not exists category text;
alter table public.purchase_requests add column if not exists description text;
alter table public.purchase_requests add column if not exists min_level integer default 10;
alter table public.purchase_requests add column if not exists weight_kg numeric(10,2) default 0;
alter table public.purchase_requests add column if not exists size text;
alter table public.purchase_requests add column if not exists color text;
alter table public.purchase_requests add column if not exists source text default 'external';

-- --------------------------------------------- E-Billing -------------------
create table if not exists public.payments (
  id              uuid primary key default gen_random_uuid(),
  ref_code        text unique not null,
  customer_name   text,
  customer_email  text,
  amount          numeric(12,2) not null default 0,
  due_date        date,
  paid_date       date,
  status          text not null default 'pending'
                  check (status in ('pending','paid','late','overdue')),
  notes           text,
  created_at      timestamptz not null default now()
);
alter table public.payments add column if not exists archived boolean not null default false;
alter table public.payments add column if not exists customer_id uuid;
alter table public.payments add column if not exists customer_serial_number text;
create index if not exists payments_customer_id_idx on public.payments (customer_id);
alter table public.payments add column if not exists incident_ref text;
alter table public.payments add column if not exists job_order_ref text;
alter table public.payments add column if not exists service_description text;
alter table public.payments add column if not exists payment_method text;
alter table public.payments add column if not exists account_name text;
alter table public.payments add column if not exists account_number text;
alter table public.payments add column if not exists payment_qr jsonb not null default '[]'::jsonb;
alter table public.payments add column if not exists amount_paid numeric(12,2);
alter table public.payments add column if not exists payment_date date;
alter table public.payments add column if not exists payment_reference text;
alter table public.payments add column if not exists payment_proof jsonb not null default '[]'::jsonb;
alter table public.payments add column if not exists verification_notes text;
alter table public.payments drop constraint if exists payments_status_check;
-- partially_paid: part of the bill paid, the rest still owed (panel feedback #3).
alter table public.payments add constraint payments_status_check
  check (status in ('pending','unpaid','for_verification','partially_paid','paid','rejected','late','overdue'));

-- Reusable payment destinations configured by the General Manager.
create table if not exists public.payment_methods (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  payment_method  text not null,
  account_name    text not null,
  account_number  text,
  payment_qr      jsonb not null default '[]'::jsonb,
  archived        boolean not null default false,
  created_at      timestamptz not null default now()
);

-- --------------------------------------------- Supply requests --------------
create table if not exists public.supply_requests (
  id              uuid primary key default gen_random_uuid(),
  ref_code        text unique not null,
  item_name       text not null,
  quantity        integer not null default 1,
  reason          text,
  requested_by    text,
  requested_by_id uuid,
  status          text not null default 'pending'
                  check (status in ('pending','approved','fulfilled','rejected')),
  created_at      timestamptz not null default now()
);
alter table public.supply_requests add column if not exists archived boolean not null default false;

-- --------------------------------------- Customer service conversations ----
-- One stream per customer + optional incident. A NULL incident_ref is the
-- customer's general Customer Service conversation.
create table if not exists public.support_messages (
  id             uuid primary key default gen_random_uuid(),
  customer_id    uuid not null,
  customer_name  text not null,
  customer_email text,
  incident_ref   text,
  sender_id      uuid not null,
  sender_name    text not null,
  sender_role    text not null check (sender_role in ('customer','commercial-department')),
  message        text not null check (char_length(trim(message)) between 1 and 2000),
  archived       boolean not null default false,
  created_at     timestamptz not null default now()
);
alter table public.support_messages add column if not exists archived boolean not null default false;
create index if not exists support_messages_customer_idx
  on public.support_messages (customer_id, incident_ref, created_at);

-- RLS on (backend uses the service-role key, which bypasses it).
alter table public.app_users            enable row level security;
alter table public.incidents            enable row level security;
alter table public.job_orders           enable row level security;
alter table public.team_schedules       enable row level security;
alter table public.materials            enable row level security;
alter table public.material_requests    enable row level security;
alter table public.assets               enable row level security;
alter table public.advisories           enable row level security;
alter table public.audit_logs           enable row level security;
alter table public.suppliers            enable row level security;
alter table public.purchase_requests    enable row level security;
alter table public.payments             enable row level security;
alter table public.payment_methods      enable row level security;
alter table public.supply_requests      enable row level security;
alter table public.support_messages     enable row level security;
alter table public.pending_registrations enable row level security;

-- ============================================================================
-- No seed business data. Tables start empty; the only account created is the
-- administrator (see backend/src/models/seed.ts / scripts/migrate.mjs).
-- ============================================================================

-- --------------------------------------------- Role constraint migration ----
-- Adds 'inhouse-team' and 'commercial-department' to the app_users role check. Safe to re-run.
alter table public.app_users drop constraint if exists app_users_role_check;
alter table public.app_users add constraint app_users_role_check
  check (
    role in (
      'customer','zone-specialist','general-manager',
      'inventory-officer','technical-team','contractor',
      'inhouse-team','commercial-department'
    )
  );

-- ------------------------------ Capstone reminders #3/#4/#6 (2026-09-26) ----
-- #4 Grouped complaint categories. Old values stay valid for existing rows.
alter table public.incidents drop constraint if exists incidents_type_check;
alter table public.incidents add constraint incidents_type_check
  check (type in (
    'odor-water','dirty-water',                                       -- Water Quality
    'low-pressure','no-water',                                        -- Water Supply
    'leak','burst-main',                                              -- Leak / Pipe
    'new-connection','reconnection','meter-replacement','disconnection', -- Service Request
    'complaint','other'                                               -- Other
  ));

-- #6 Safety stock: units that must stay in inventory (never released to 0).
alter table public.materials add column if not exists safety_level integer not null default 1;

-- #3 Walk-in cash payments recorded at the office.
alter table public.payments add column if not exists recorded_by text;

-- ---------------------- Itemized charges + no-charge complaints (2026-09-26) ----
alter table public.incidents add column if not exists charges  jsonb   not null default '[]'::jsonb;
alter table public.incidents add column if not exists billable boolean not null default true;
alter table public.payments  add column if not exists charges  jsonb   not null default '[]'::jsonb;

-- ------------- Terms and Conditions + senior citizen discount (2026-11-03) ----
alter table public.app_users add column if not exists is_senior         boolean not null default false;
alter table public.app_users add column if not exists senior_id_number  text;
alter table public.app_users add column if not exists terms_accepted_at timestamptz;

-- ------------------ Waste management: Not in Good Condition (2026-11-03) ----
create table if not exists public.waste_disposals (
  id                  uuid primary key default gen_random_uuid(),
  ref_code            text unique,
  job_order_ref       text not null,
  mrf_id              text,
  material_sku        text,
  material_name       text not null,
  quantity            numeric not null default 0 check (quantity >= 0),
  unit                text,
  condition           text not null default 'damaged',
  remarks             text,
  status              text not null default 'pending_disposal'
                      check (status in ('pending_disposal','disposed','verified','rejected')),
  reported_by         text,
  reported_by_id      text,
  reported_by_role    text,
  disposal_method     text,
  disposal_location   text,
  disposal_images     jsonb not null default '[]'::jsonb,
  disposal_notes      text,
  disposed_by         text,
  disposed_by_id      text,
  disposed_at         timestamptz,
  verified_by         text,
  verified_at         timestamptz,
  verification_notes  text,
  archived            boolean not null default false,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index if not exists waste_disposals_job_order_idx on public.waste_disposals (job_order_ref);
create index if not exists waste_disposals_status_idx    on public.waste_disposals (status);

-- RLS on (backend uses the service-role key, which bypasses it).
alter table public.waste_disposals enable row level security;

-- ---------- Zone Specialist required materials, entered once (2026-11-03) ----
alter table public.incidents add column if not exists required_materials jsonb not null default '[]'::jsonb;

-- ---------- FIFO stock batches (2026-11-07) -----------------------------
create table if not exists public.material_batches (
  id                  uuid primary key default gen_random_uuid(),
  material_id         uuid not null references public.materials(id) on delete cascade,
  material_sku        text,
  batch_no            integer not null,
  quantity_received   numeric not null default 0 check (quantity_received >= 0),
  quantity_remaining  numeric not null default 0 check (quantity_remaining >= 0),
  unit_price          numeric(12,2) not null default 0,
  supplier            text,
  supplier_id         uuid references public.suppliers(id) on delete set null,
  source              text,
  reference           text,
  received_by         text,
  received_at         timestamptz not null default now(),
  archived            boolean not null default false,
  created_at          timestamptz not null default now(),
  unique (material_id, batch_no)
);
create index if not exists material_batches_material_idx on public.material_batches (material_id);

-- Stock that existed before batches becomes each item's opening batch #1.
insert into public.material_batches
  (material_id, material_sku, batch_no, quantity_received, quantity_remaining, unit_price, supplier, supplier_id, source, reference, received_at)
select m.id, m.sku, 1, m.quantity, m.quantity, coalesce(m.unit_price, 0), m.supplier, m.supplier_id, m.source, 'Opening stock', m.created_at
from public.materials m
where m.quantity > 0
  and not exists (select 1 from public.material_batches b where b.material_id = m.id);

-- RLS on (backend uses the service-role key, which bypasses it).
alter table public.material_batches enable row level security;

-- Usable leftovers returned to stock from a job order (they were not used, so
-- they come off the job order's material cost): [{ material_sku, quantity, amount, batches }]
alter table public.job_orders add column if not exists returned_materials jsonb not null default '[]'::jsonb;

-- ---------------- Job order target completion date (2026-11-19) ----------
-- The Commercial Department sets the date a job order must be finished by
-- ("set to works") when it creates the job order. Safe to re-run.
alter table public.job_orders add column if not exists target_completion_date date;
create index if not exists job_orders_target_completion_idx on public.job_orders (target_completion_date);

-- ------------- Register asset on job order completion (2026-11-19) ------
-- The assigned team leader's last step: register the installed asset (linked
-- to the job order), or record why no new asset was installed. Safe to re-run.
alter table public.assets     add column if not exists job_order_ref   text;
alter table public.job_orders add column if not exists asset_tag       text;
alter table public.job_orders add column if not exists no_asset_reason text;
create index if not exists assets_job_order_ref_idx on public.assets (job_order_ref);

-- ------------- Purchase Order Number on stock batches (2026-11-28) -------
-- Every restock done by hand, and the initial stock of a new item, records
-- the PO Number it was bought under. Older batches stay blank. Safe to re-run.
alter table public.material_batches add column if not exists po_number text;
create index if not exists material_batches_po_number_idx on public.material_batches (po_number);

-- ------------- Commercial review of the investigation findings (2026-11-28) --
-- The Zone Specialist encodes the findings; the Commercial Department approves
-- them (complaint -> In Progress) or disapproves them with a reason, which
-- sends them back to the Zone Specialist. Safe to re-run.
alter table public.incidents add column if not exists findings_status text
  check (findings_status in ('pending','approved','disapproved'));
alter table public.incidents add column if not exists findings_reason       text;
alter table public.incidents add column if not exists findings_submitted_at timestamptz;
alter table public.incidents add column if not exists findings_reviewed_at  timestamptz;
alter table public.incidents add column if not exists findings_reviewed_by  text;

-- ------------- Customer registration window: 2 months (2026-11-28) --------
-- A customer account that has not become a registered Maynilad customer
-- (no CAN / account number) by its registration deadline is deactivated
-- (is_archived = true), never deleted. Accounts that existed before this was
-- added get 2 months from the first run. Safe to re-run.
alter table public.app_users add column if not exists account_number        text;
alter table public.app_users add column if not exists registration_deadline timestamptz;
create unique index if not exists app_users_account_number_idx
  on public.app_users (account_number) where account_number is not null;
update public.app_users
   set registration_deadline = now() + interval '2 months'
 where role = 'customer' and registration_deadline is null and coalesce(account_number, '') = '';

-- ─── API role privileges ────────────────────────────────────────────────────
-- Newer Supabase projects no longer auto-grant table access to the API roles
-- for tables created in the SQL editor, which makes every backend query fail
-- with "permission denied for table …". The backend only uses the
-- service_role (secret) key, so only that role is granted. Safe to re-run.
grant usage on schema public to service_role;
grant all on all tables    in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant all on all functions in schema public to service_role;
alter default privileges in schema public grant all on tables    to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant all on functions to service_role;

-- ------------- Materials used on a job order (2026-11-28) -----------------
-- When completing a job order, the team leader records how much of each
-- released material was actually used. Released minus used, returned and
-- reported Not in Good Condition is what is still unaccounted for: the
-- Inventory Officer and General Manager are alerted until it is returned.
-- Older job orders stay empty and are not checked. Safe to re-run.
alter table public.job_orders add column if not exists used_materials jsonb not null default '[]'::jsonb;

-- ------------- Water Billing for registered customers (2026-12-19) ---------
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

-- --------------------- Partial payment (2026-12-19, panel feedback #3) ----
-- A bill can be paid in parts. Each confirmed payment (an online payment
-- staff verified, or cash recorded at the office) is kept in installments:
-- amount, method, reference / OR, date, who confirmed it, and the proof. The
-- bill is Partially Paid until the payments reach its amount, then Paid. The
-- status check above allows partially_paid.
alter table public.payments add column if not exists installments jsonb not null default '[]'::jsonb;
