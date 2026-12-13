-- MindOS — Migration 001: Core identity, tenancy, consent, audit, security
-- SDS Vol5 Ch1-2 (base fields), Ch8 (security), Ch9-10 (identity/membership), Ch12 (governance)
--
-- Roles (created by the dev/test bootstrap, or by infra in staging/production):
--   mindos_admin : owns the schema, runs migrations, BYPASSRLS (separate admin DB user, Ch12)
--   mindos_app   : runtime role, least privilege, NOBYPASSRLS, subject to RLS on every tenant table

create schema if not exists app;

-- ---------------------------------------------------------------------------
-- Request context helpers (set per transaction by the API with set_config(..., true))
-- ---------------------------------------------------------------------------
create or replace function app.current_tenant() returns uuid
  language sql stable as
$$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;

create or replace function app.current_user_id() returns uuid
  language sql stable as
$$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

create or replace function app.touch_updated() returns trigger
  language plpgsql as
$$ begin
  new.updated_at := now();
  new.version := old.version + 1;
  return new;
end $$;

create or replace function app.forbid_mutation() returns trigger
  language plpgsql as
$$ begin
  raise exception 'append-only table %: % is not allowed', tg_table_name, tg_op
    using errcode = 'insufficient_privilege';
end $$;

-- ---------------------------------------------------------------------------
-- Tenants (clinics). Readable before login to resolve a clinic by slug.
-- ---------------------------------------------------------------------------
create table tenants (
  id                              uuid primary key default gen_random_uuid(),
  slug                            text not null unique check (slug ~ '^[a-z0-9-]{3,40}$'),
  name                            text not null check (length(name) between 2 and 200),
  status                          text not null default 'trial'
                                    check (status in ('trial','active','suspended','archived')),
  timezone                        text not null default 'Asia/Tehran',
  allow_patient_self_registration boolean not null default true,
  created_at                      timestamptz not null default now(),
  created_by                      uuid,
  updated_at                      timestamptz not null default now(),
  updated_by                      uuid,
  version                         integer not null default 1,
  sensitivity_level               smallint not null default 2 check (sensitivity_level = 2)
);
create trigger tenants_touch before update on tenants for each row execute function app.touch_updated();

-- ---------------------------------------------------------------------------
-- Identity (global; one identity may hold memberships in several clinics — Ch9)
-- Decision (ADR-003): phone number is globally unique per identity.
-- ---------------------------------------------------------------------------
create table users (
  id                uuid primary key default gen_random_uuid(),
  phone_e164        text not null unique check (phone_e164 ~ '^\+989[0-9]{9}$'),
  display_name      text check (display_name is null or length(display_name) <= 120),
  status            text not null default 'active'
                      check (status in ('active','suspended','deactivated')),
  created_at        timestamptz not null default now(),
  created_by        uuid,
  updated_at        timestamptz not null default now(),
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer not null default 1,
  sensitivity_level smallint not null default 1 check (sensitivity_level = 1)
);
create trigger users_touch before update on users for each row execute function app.touch_updated();

-- Platform staff are not clinic members and have no clinical access (Ch8/Ch12).
create table platform_staff (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null unique references users(id),
  role       text not null check (role in ('platform_owner','platform_support')),
  status     text not null default 'active' check (status in ('active','revoked')),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Clinic membership: Identity ≠ Membership ≠ Role (Ch9-10). Role is never taken from the client.
-- ---------------------------------------------------------------------------
create table clinic_memberships (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  user_id           uuid not null references users(id),
  role              text not null check (role in ('patient','therapist','reception','clinic_manager')),
  status            text not null check (status in ('pending_consent','active','suspended','revoked')),
  joined_via        text not null check (joined_via in ('self_registration','invitation','platform_provisioning')),
  created_at        timestamptz not null default now(),
  created_by        uuid,
  updated_at        timestamptz not null default now(),
  updated_by        uuid,
  version           integer not null default 1,
  sensitivity_level smallint not null default 1 check (sensitivity_level = 1),
  unique (tenant_id, user_id, role)
);
create index clinic_memberships_user_idx on clinic_memberships (user_id);
create index clinic_memberships_tenant_role_idx on clinic_memberships (tenant_id, role, status);
create trigger clinic_memberships_touch before update on clinic_memberships
  for each row execute function app.touch_updated();

create table patient_profiles (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  membership_id     uuid not null unique references clinic_memberships(id),
  user_id           uuid not null references users(id),
  first_name        text check (first_name is null or length(first_name) <= 80),
  last_name         text check (last_name is null or length(last_name) <= 80),
  birth_year        smallint check (birth_year is null or birth_year between 1900 and 2100),
  created_at        timestamptz not null default now(),
  created_by        uuid,
  updated_at        timestamptz not null default now(),
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer not null default 1,
  sensitivity_level smallint not null default 1 check (sensitivity_level = 1)
);
create trigger patient_profiles_touch before update on patient_profiles
  for each row execute function app.touch_updated();

-- ---------------------------------------------------------------------------
-- Staff invitations: one-time, expiring, revocable, audited, scoped to tenant + role (Ch9)
-- ---------------------------------------------------------------------------
create table invitations (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  phone_e164        text not null check (phone_e164 ~ '^\+989[0-9]{9}$'),
  role              text not null check (role in ('therapist','reception')),
  token_hash        bytea not null unique,
  status            text not null default 'pending'
                      check (status in ('pending','accepted','revoked','expired')),
  expires_at        timestamptz not null,
  accepted_by       uuid references users(id),
  accepted_at       timestamptz,
  created_at        timestamptz not null default now(),
  created_by        uuid not null references users(id),
  updated_at        timestamptz not null default now(),
  updated_by        uuid,
  version           integer not null default 1,
  sensitivity_level smallint not null default 1 check (sensitivity_level = 1)
);
create index invitations_tenant_idx on invitations (tenant_id, status);
create trigger invitations_touch before update on invitations
  for each row execute function app.touch_updated();

-- ---------------------------------------------------------------------------
-- Authentication: OTP challenges, sessions, refresh tokens (rotation + reuse detection)
-- Secrets are stored only as keyed hashes.
-- ---------------------------------------------------------------------------
create table otp_challenges (
  id           uuid primary key default gen_random_uuid(),
  phone_e164   text not null,
  code_hash    bytea not null,
  attempts     smallint not null default 0,
  max_attempts smallint not null default 5,
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  invalidated_at timestamptz,
  created_at   timestamptz not null default now()
);
create index otp_challenges_phone_idx on otp_challenges (phone_e164, created_at desc);

create table auth_sessions (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references users(id),
  active_membership_id uuid references clinic_memberships(id),
  user_agent           text,
  ip                   inet,
  created_at           timestamptz not null default now(),
  last_seen_at         timestamptz not null default now(),
  idle_expires_at      timestamptz not null,
  absolute_expires_at  timestamptz not null,
  revoked_at           timestamptz,
  revoke_reason        text
);
create index auth_sessions_user_idx on auth_sessions (user_id);

create table refresh_tokens (
  id          uuid primary key default gen_random_uuid(),
  session_id  uuid not null references auth_sessions(id),
  token_hash  bytea not null unique,
  parent_id   uuid references refresh_tokens(id),
  used_at     timestamptz,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);
create index refresh_tokens_session_idx on refresh_tokens (session_id);

-- ---------------------------------------------------------------------------
-- Consent: append-only decisions; current state = latest decision per type (Ch6-7, brief §5)
-- Absence of a 'granted' row means NOT granted (recording/STT/AI/training default OFF).
-- ---------------------------------------------------------------------------
create table consent_records (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  user_id        uuid not null references users(id),
  membership_id  uuid not null references clinic_memberships(id),
  consent_type   text not null check (consent_type in (
                   'privacy_policy','terms_of_service','reminders_notifications',
                   'long_term_retention','therapist_sharing','voice_session',
                   'recording','speech_to_text','ai_processing','model_training')),
  decision       text not null check (decision in ('granted','revoked')),
  policy_version text not null check (length(policy_version) between 1 and 40),
  ip             inet,
  created_at     timestamptz not null default now(),
  sensitivity_level smallint not null default 2 check (sensitivity_level = 2)
);
create index consent_records_lookup_idx on consent_records (tenant_id, user_id, consent_type, created_at desc);
create trigger consent_records_append_only before update or delete on consent_records
  for each row execute function app.forbid_mutation();

-- ---------------------------------------------------------------------------
-- Audit records: append-only, NO clinical content (Ch8). Results: success / denied / failed.
-- ---------------------------------------------------------------------------
create table audit_records (
  id             uuid primary key default gen_random_uuid(),
  occurred_at    timestamptz not null default now(),
  tenant_id      uuid references tenants(id),
  actor_user_id  uuid,
  actor_role     text,
  action         text not null,
  resource_type  text,
  resource_id    uuid,
  patient_id     uuid,
  result         text not null check (result in ('success','denied','failed')),
  reason         text,
  correlation_id text,
  ip             inet,
  metadata       jsonb not null default '{}'::jsonb
);
create index audit_records_tenant_idx on audit_records (tenant_id, occurred_at desc);
create trigger audit_records_append_only before update or delete on audit_records
  for each row execute function app.forbid_mutation();

create table security_events (
  id             uuid primary key default gen_random_uuid(),
  occurred_at    timestamptz not null default now(),
  severity       text not null check (severity in ('low','medium','high','critical')),
  event_type     text not null,
  user_id        uuid,
  tenant_id      uuid,
  session_id     uuid,
  ip             inet,
  correlation_id text,
  details        jsonb not null default '{}'::jsonb
);
create index security_events_time_idx on security_events (occurred_at desc);
create trigger security_events_append_only before update or delete on security_events
  for each row execute function app.forbid_mutation();

-- ---------------------------------------------------------------------------
-- Idempotency keys for critical state changes (Ch11): invitations, consent, (later) booking/payment
-- ---------------------------------------------------------------------------
create table idempotency_keys (
  key           text not null check (length(key) between 8 and 100),
  user_id       uuid not null,
  route         text not null,
  status_code   smallint not null,
  response_body jsonb not null,
  created_at    timestamptz not null default now(),
  primary key (user_id, route, key)
);

-- ---------------------------------------------------------------------------
-- Security-definer lookup: an invitee is not yet a tenant member, so the invitation
-- must be found by token hash without tenant context. Returns only what is needed.
-- ---------------------------------------------------------------------------
create or replace function app.find_invitation_by_token(p_hash bytea)
returns table (id uuid, tenant_id uuid, phone_e164 text, role text, status text, expires_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as
$$ select i.id, i.tenant_id, i.phone_e164, i.role, i.status, i.expires_at
     from invitations i where i.token_hash = p_hash $$;

-- ---------------------------------------------------------------------------
-- Row-Level Security: tenant isolation enforced by the database, not only by code.
-- FORCE makes it apply to the table owner too; only mindos_admin (BYPASSRLS) is exempt.
-- ---------------------------------------------------------------------------
alter table clinic_memberships enable row level security;
alter table clinic_memberships force row level security;
create policy memberships_read on clinic_memberships for select
  using (tenant_id = app.current_tenant() or user_id = app.current_user_id());
create policy memberships_insert on clinic_memberships for insert
  with check (tenant_id = app.current_tenant());
create policy memberships_update on clinic_memberships for update
  using (tenant_id = app.current_tenant()) with check (tenant_id = app.current_tenant());

alter table patient_profiles enable row level security;
alter table patient_profiles force row level security;
create policy patient_profiles_tenant on patient_profiles for all
  using (tenant_id = app.current_tenant()) with check (tenant_id = app.current_tenant());

alter table invitations enable row level security;
alter table invitations force row level security;
create policy invitations_tenant on invitations for all
  using (tenant_id = app.current_tenant()) with check (tenant_id = app.current_tenant());

alter table consent_records enable row level security;
alter table consent_records force row level security;
create policy consent_read on consent_records for select
  using (tenant_id = app.current_tenant() and user_id = app.current_user_id());
create policy consent_insert on consent_records for insert
  with check (tenant_id = app.current_tenant() and user_id = app.current_user_id());

alter table audit_records enable row level security;
alter table audit_records force row level security;
create policy audit_insert on audit_records for insert with check (true);
create policy audit_read on audit_records for select using (tenant_id = app.current_tenant());

-- ---------------------------------------------------------------------------
-- Grants: least privilege for the runtime role
-- ---------------------------------------------------------------------------
revoke all on all tables in schema public from public;
grant usage on schema app to mindos_app;
grant execute on all functions in schema app to mindos_app;

grant select on tenants to mindos_app;
grant select, insert, update on users to mindos_app;
grant select on platform_staff to mindos_app;
grant select, insert, update on clinic_memberships, patient_profiles, invitations to mindos_app;
grant select, insert, update on otp_challenges, auth_sessions, refresh_tokens to mindos_app;
grant select, insert on consent_records to mindos_app;
grant select, insert on audit_records to mindos_app;
grant insert on security_events to mindos_app;
grant select, insert on idempotency_keys to mindos_app;
