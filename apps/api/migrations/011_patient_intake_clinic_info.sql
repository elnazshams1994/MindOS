-- Patient panel completion (design brief "اصول طراحی پنل مراجع"):
--   1. Clinic profile for patients: contact, address, about, services, FAQ and a cancellation note (L1, public inside the clinic).
--   2. Pre-session forms: intake form and the GAD-7 questionnaire (L3, encrypted, patient-owned,
--      readable by the patient's therapist once the patient has chosen them).

-- ---------------------------------------------------------------------------
-- 1. Clinic profile (written by the clinic manager, read by everyone in the clinic)
-- ---------------------------------------------------------------------------
create table clinic_profiles (
  tenant_id          uuid primary key references tenants(id),
  phone              text check (phone is null or phone ~ '^[0-9+\- ]{5,20}$'),
  address            text check (address is null or length(address) <= 300),
  map_url            text check (map_url is null or (map_url ~ '^https://' and length(map_url) <= 500)),
  hours              text check (hours is null or length(hours) <= 200),
  about              text check (about is null or length(about) <= 2000),
  services           text[] not null default '{}' check (cardinality(services) <= 20),
  faq                jsonb not null default '[]'::jsonb check (jsonb_typeof(faq) = 'array' and jsonb_array_length(faq) <= 20),
  cancellation_note  text check (cancellation_note is null or length(cancellation_note) <= 600),
  updated_at         timestamptz not null default now(),
  updated_by         uuid,
  version            integer not null default 1,
  sensitivity_level  smallint not null default 1 check (sensitivity_level = 1)
);
create trigger clinic_profiles_touch before update on clinic_profiles for each row execute function app.touch_updated();
insert into clinic_profiles (tenant_id) select id from tenants on conflict do nothing;

alter table clinic_profiles enable row level security;
alter table clinic_profiles force row level security;
create policy clinic_profiles_tenant on clinic_profiles for all
  using (tenant_id = app.current_tenant()) with check (tenant_id = app.current_tenant());
grant select, insert, update on clinic_profiles to mindos_app;

-- ---------------------------------------------------------------------------
-- 2. Pre-session forms. One current answer set per patient and form; resubmitting replaces it.
--    Answers (and any score) live only inside answers_enc: no clinical value in plaintext.
-- ---------------------------------------------------------------------------
create table intake_forms (
  id                     uuid primary key,
  tenant_id              uuid not null references tenants(id),
  patient_membership_id  uuid not null references clinic_memberships(id),
  kind                   text not null check (kind in ('intake','gad7')),
  answers_enc            bytea not null,
  submitted_at           timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  version                integer not null default 1,
  sensitivity_level      smallint not null default 3 check (sensitivity_level = 3),
  unique (patient_membership_id, kind)
);
create trigger intake_forms_touch before update on intake_forms for each row execute function app.touch_updated();

-- The therapist a patient has chosen (pending request onwards) may read; nobody else in the clinic can.
create or replace function app.is_patient_therapist(p_patient uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select exists (
     select 1 from care_relationships cr
       join clinic_memberships m on m.id = app.current_membership()
      where cr.patient_membership_id = p_patient and cr.therapist_membership_id = m.id
        and cr.tenant_id = app.current_tenant() and m.tenant_id = cr.tenant_id
        and m.user_id = app.current_user_id() and m.status = 'active' and m.role = 'therapist'
        and cr.status in ('pending','active','paused','ended')) $$;

alter table intake_forms enable row level security;
alter table intake_forms force row level security;
create policy intake_forms_owner on intake_forms for all
  using (tenant_id = app.current_tenant() and patient_membership_id = app.current_membership()
         and exists (select 1 from clinic_memberships m where m.id = patient_membership_id and m.user_id = app.current_user_id()))
  with check (tenant_id = app.current_tenant() and patient_membership_id = app.current_membership()
         and exists (select 1 from clinic_memberships m where m.id = patient_membership_id and m.user_id = app.current_user_id()));
create policy intake_forms_therapist_read on intake_forms for select
  using (tenant_id = app.current_tenant() and app.is_patient_therapist(patient_membership_id));

grant select, insert, update on intake_forms to mindos_app;
grant execute on function app.is_patient_therapist(uuid) to mindos_app;
