-- MindOS — Migration 002: Clinic settings, therapist profiles, availability, therapy requests,
-- care relationships, therapy cases, appointments, waiting list, payments, notifications.
-- SDS Vol5 Ch3 (scheduling), Ch10 (care relationship), Vol4 (clinic management), Final decisions (payment).

create extension if not exists btree_gist;

-- ---------------------------------------------------------------------------
-- Clinic settings (one row per tenant)
-- ---------------------------------------------------------------------------
create table clinic_settings (
  tenant_id                   uuid primary key references tenants(id),
  cancellation_window_hours   smallint not null default 24 check (cancellation_window_hours between 0 and 168),
  min_booking_lead_minutes    integer  not null default 120 check (min_booking_lead_minutes between 0 and 10080),
  booking_horizon_days        smallint not null default 30 check (booking_horizon_days between 1 and 180),
  buffer_minutes              smallint not null default 10 check (buffer_minutes between 0 and 120),
  payment_mode                text not null default 'none' check (payment_mode in ('none','before_confirmation')),
  payment_hold_minutes        smallint not null default 30 check (payment_hold_minutes between 5 and 240),
  updated_at                  timestamptz not null default now(),
  updated_by                  uuid,
  version                     integer not null default 1,
  sensitivity_level           smallint not null default 2 check (sensitivity_level = 2)
);
create trigger clinic_settings_touch before update on clinic_settings for each row execute function app.touch_updated();
insert into clinic_settings (tenant_id) select id from tenants on conflict do nothing;

-- Payment gateway configuration: the clinic's own gateway (MindOS does not own a gateway).
-- Credentials are referenced, never stored here (secrets manager, Ch12).
create table payment_configurations (
  tenant_id       uuid primary key references tenants(id),
  provider        text not null check (provider in ('mock')),
  merchant_ref    text,
  is_enabled      boolean not null default false,
  updated_at      timestamptz not null default now(),
  updated_by      uuid,
  version         integer not null default 1
);
create trigger payment_configurations_touch before update on payment_configurations for each row execute function app.touch_updated();

-- ---------------------------------------------------------------------------
-- Therapist profile (public-facing L1/L2; visibility separate from account status — Ch10)
-- ---------------------------------------------------------------------------
create table therapist_profiles (
  id                     uuid primary key default gen_random_uuid(),
  tenant_id              uuid not null references tenants(id),
  membership_id          uuid not null unique references clinic_memberships(id),
  display_name           text check (display_name is null or length(display_name) between 2 and 120),
  title                  text check (title is null or length(title) <= 120),
  bio                    text check (bio is null or length(bio) <= 1500),
  support_areas          text[] not null default '{}',
  session_modes          text[] not null default '{in_person}',
  session_minutes        smallint not null default 50 check (session_minutes between 20 and 180),
  session_fee_rials      bigint not null default 0 check (session_fee_rials >= 0),
  is_visible             boolean not null default false,
  accepting_new_patients boolean not null default true,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  updated_by             uuid,
  version                integer not null default 1,
  sensitivity_level      smallint not null default 1 check (sensitivity_level = 1),
  check (session_modes <@ array['in_person','online']::text[] and cardinality(session_modes) > 0),
  check (support_areas <@ array['anxiety','depression','relationship','family','child_adolescent',
                                'stress','grief','self_esteem','addiction','trauma','other']::text[])
);
create trigger therapist_profiles_touch before update on therapist_profiles for each row execute function app.touch_updated();
insert into therapist_profiles (tenant_id, membership_id)
  select tenant_id, id from clinic_memberships where role = 'therapist' on conflict do nothing;

-- Weekly availability in the clinic's local time (weekday: 0 = Sunday … 6 = Saturday, as in Postgres dow)
create table therapist_availability_rules (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  therapist_membership_id uuid not null references clinic_memberships(id),
  weekday        smallint not null check (weekday between 0 and 6),
  start_time     time not null,
  end_time       time not null,
  mode           text not null check (mode in ('in_person','online')),
  created_at     timestamptz not null default now(),
  created_by     uuid,
  check (end_time > start_time)
);
create index availability_rules_idx on therapist_availability_rules (tenant_id, therapist_membership_id);

create table therapist_time_off (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  therapist_membership_id uuid not null references clinic_memberships(id),
  period         tstzrange not null check (not isempty(period)),
  created_at     timestamptz not null default now(),
  created_by     uuid
);
create index time_off_idx on therapist_time_off using gist (therapist_membership_id, period);

-- ---------------------------------------------------------------------------
-- Therapy request (structured answers only; free text is L3 and waits for field encryption — ADR-0002)
-- ---------------------------------------------------------------------------
create table therapy_requests (
  id                        uuid primary key default gen_random_uuid(),
  tenant_id                 uuid not null references tenants(id),
  patient_membership_id     uuid not null references clinic_memberships(id),
  support_areas             text[] not null check (cardinality(support_areas) between 1 and 3),
  preferred_mode            text not null check (preferred_mode in ('in_person','online','any')),
  status                    text not null default 'submitted'
                              check (status in ('submitted','under_review','matched','appointment_pending','completed','cancelled')),
  selected_therapist_membership_id uuid references clinic_memberships(id),
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  version                   integer not null default 1,
  sensitivity_level         smallint not null default 3 check (sensitivity_level = 3)
);
create index therapy_requests_patient_idx on therapy_requests (tenant_id, patient_membership_id);
create trigger therapy_requests_touch before update on therapy_requests for each row execute function app.touch_updated();

-- ---------------------------------------------------------------------------
-- Care relationship: the basis of every therapist access to a patient (Ch10)
-- ---------------------------------------------------------------------------
create table care_relationships (
  id                       uuid primary key default gen_random_uuid(),
  tenant_id                uuid not null references tenants(id),
  patient_membership_id    uuid not null references clinic_memberships(id),
  therapist_membership_id  uuid not null references clinic_memberships(id),
  therapy_request_id       uuid references therapy_requests(id),
  status                   text not null check (status in ('requested','pending','active','paused','ended','cancelled')),
  started_at               timestamptz,
  ended_at                 timestamptz,
  created_at               timestamptz not null default now(),
  created_by               uuid,
  updated_at               timestamptz not null default now(),
  updated_by               uuid,
  version                  integer not null default 1,
  sensitivity_level        smallint not null default 2 check (sensitivity_level = 2)
);
-- At most one open relationship per patient/therapist pair.
create unique index care_relationships_open_pair on care_relationships (patient_membership_id, therapist_membership_id)
  where status in ('requested','pending','active','paused');
create trigger care_relationships_touch before update on care_relationships for each row execute function app.touch_updated();

-- Clinical container; content (notes, summaries) arrives in Phase 3 with field-level encryption.
create table therapy_cases (
  id                       uuid primary key default gen_random_uuid(),
  tenant_id                uuid not null references tenants(id),
  care_relationship_id     uuid not null unique references care_relationships(id),
  patient_membership_id    uuid not null references clinic_memberships(id),
  therapist_membership_id  uuid not null references clinic_memberships(id),
  status                   text not null default 'active' check (status in ('active','completed','suspended','transferred','archived')),
  opened_at                timestamptz not null default now(),
  closed_at                timestamptz,
  updated_at               timestamptz not null default now(),
  version                  integer not null default 1,
  sensitivity_level        smallint not null default 3 check (sensitivity_level = 3)
);
create trigger therapy_cases_touch before update on therapy_cases for each row execute function app.touch_updated();

-- ---------------------------------------------------------------------------
-- Appointments. No double booking for therapist or patient — enforced by the database.
-- ---------------------------------------------------------------------------
create table appointments (
  id                       uuid primary key default gen_random_uuid(),
  tenant_id                uuid not null references tenants(id),
  patient_membership_id    uuid not null references clinic_memberships(id),
  therapist_membership_id  uuid not null references clinic_memberships(id),
  care_relationship_id     uuid not null references care_relationships(id),
  appointment_type         text not null check (appointment_type in ('initial_consultation','follow_up')),
  mode                     text not null check (mode in ('in_person','online')),
  period                   tstzrange not null check (not isempty(period) and lower_inc(period) and not upper_inc(period)),
  status                   text not null check (status in ('requested','pending_confirmation','confirmed','checked_in',
                                                           'in_progress','completed','cancelled','no_show')),
  fee_rials                bigint not null default 0 check (fee_rials >= 0),
  payment_status           text not null default 'not_required'
                             check (payment_status in ('not_required','pending','paid','failed','refunded')),
  payment_due_at           timestamptz,
  late_cancellation        boolean not null default false,
  cancelled_by_role        text,
  cancel_reason            text check (cancel_reason is null or cancel_reason in
                             ('patient_request','therapist_unavailable','clinic','payment_timeout','care_declined','rescheduled','other')),
  rescheduled_from_id      uuid references appointments(id),
  created_at               timestamptz not null default now(),
  created_by               uuid,
  updated_at               timestamptz not null default now(),
  updated_by               uuid,
  version                  integer not null default 1,
  sensitivity_level        smallint not null default 2 check (sensitivity_level = 2),
  constraint appointments_no_therapist_overlap exclude using gist
    (therapist_membership_id with =, period with &&)
    where (status in ('requested','pending_confirmation','confirmed','checked_in','in_progress')),
  constraint appointments_no_patient_overlap exclude using gist
    (patient_membership_id with =, period with &&)
    where (status in ('requested','pending_confirmation','confirmed','checked_in','in_progress'))
);
create index appointments_tenant_time_idx on appointments using gist (tenant_id, period);
create index appointments_patient_idx on appointments (patient_membership_id, lower(period));
create trigger appointments_touch before update on appointments for each row execute function app.touch_updated();

create table appointment_events (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  appointment_id  uuid not null references appointments(id),
  from_status     text,
  to_status       text not null,
  actor_user_id   uuid,
  actor_role      text,
  reason          text,
  occurred_at     timestamptz not null default now()
);
create index appointment_events_idx on appointment_events (appointment_id, occurred_at);
create trigger appointment_events_append_only before update or delete on appointment_events
  for each row execute function app.forbid_mutation();

create table waitlist_entries (
  id                       uuid primary key default gen_random_uuid(),
  tenant_id                uuid not null references tenants(id),
  patient_membership_id    uuid not null references clinic_memberships(id),
  therapist_membership_id  uuid not null references clinic_memberships(id),
  status                   text not null default 'waiting' check (status in ('waiting','notified','booked','cancelled')),
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  version                  integer not null default 1
);
create unique index waitlist_open_idx on waitlist_entries (patient_membership_id, therapist_membership_id)
  where status in ('waiting','notified');
create trigger waitlist_touch before update on waitlist_entries for each row execute function app.touch_updated();

-- ---------------------------------------------------------------------------
-- Payments (L2; separate from clinical data). Webhook/callback is verified server-to-server.
-- ---------------------------------------------------------------------------
create table payments (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  appointment_id  uuid not null references appointments(id),
  amount_rials    bigint not null check (amount_rials > 0),
  provider        text not null,
  authority       text unique,
  provider_ref    text,
  status          text not null default 'initiated' check (status in ('initiated','paid','failed','cancelled')),
  created_at      timestamptz not null default now(),
  created_by      uuid,
  verified_at     timestamptz,
  updated_at      timestamptz not null default now(),
  version         integer not null default 1,
  sensitivity_level smallint not null default 2 check (sensitivity_level = 2)
);
create unique index payments_one_paid_per_appointment on payments (appointment_id) where status = 'paid';
create trigger payments_touch before update on payments for each row execute function app.touch_updated();

-- Gateway callbacks arrive without a user session: find the tenant by authority only.
create or replace function app.find_payment_by_authority(p_authority text)
returns table (id uuid, tenant_id uuid)
language sql stable security definer set search_path = public, pg_temp as
$$ select p.id, p.tenant_id from payments p where p.authority = p_authority $$;

-- ---------------------------------------------------------------------------
-- Notifications: in-app + outbound queue. Payload holds ids only, never clinical text.
-- ---------------------------------------------------------------------------
create table notifications (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  user_id         uuid not null references users(id),
  kind            text not null check (kind in ('appointment_confirmed','appointment_cancelled','appointment_reminder',
                                                'care_request','waitlist_slot_open','payment_required')),
  appointment_id  uuid references appointments(id),
  channel         text not null check (channel in ('in_app','sms')),
  send_after      timestamptz not null default now(),
  status          text not null default 'pending' check (status in ('pending','sent','skipped','failed')),
  attempts        smallint not null default 0,
  read_at         timestamptz,
  created_at      timestamptz not null default now(),
  sent_at         timestamptz
);
create index notifications_due_idx on notifications (status, send_after) where status = 'pending';
create index notifications_user_idx on notifications (tenant_id, user_id, created_at desc);

-- Background jobs operate across tenants; this definer function returns only due SMS ids.
create or replace function app.claim_due_notifications(p_limit int)
returns table (id uuid, tenant_id uuid, user_id uuid)
language sql volatile security definer set search_path = public, pg_temp as
$$ update notifications n set attempts = attempts + 1
     where n.id in (select id from notifications
                     where status = 'pending' and channel = 'sms' and send_after <= now()
                     order by send_after limit p_limit for update skip locked)
   returning n.id, n.tenant_id, n.user_id $$;

create or replace function app.expire_unpaid_appointments()
returns table (id uuid, tenant_id uuid)
language sql volatile security definer set search_path = public, pg_temp as
$$ select a.id, a.tenant_id from appointments a
    where a.status = 'pending_confirmation' and a.payment_status = 'pending' and a.payment_due_at < now()
    limit 100 $$;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['clinic_settings','payment_configurations','therapist_profiles','therapist_availability_rules',
    'therapist_time_off','therapy_requests','care_relationships','therapy_cases','appointments','appointment_events',
    'waitlist_entries','payments','notifications']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy %I on %I for all using (tenant_id = app.current_tenant()) with check (tenant_id = app.current_tenant())',
                   t || '_tenant', t);
  end loop;
end $$;

grant select, insert, update on clinic_settings, payment_configurations, therapist_profiles,
  therapy_requests, care_relationships, therapy_cases, appointments, waitlist_entries, payments, notifications to mindos_app;
grant select, insert, delete on therapist_availability_rules, therapist_time_off to mindos_app;
grant select, insert on appointment_events to mindos_app;
grant execute on all functions in schema app to mindos_app;
