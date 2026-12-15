-- MindOS — Phase 3: clinical core.
-- All free-text clinical content (L3) is stored only as AES-256-GCM ciphertext (bytea, suffix _enc),
-- encrypted by the API with per-tenant data keys (see src/lib/field-crypto.ts).
--
-- Access rule enforced by the database (in addition to API checks):
--   a clinical row is visible only to the therapist or the patient of its therapy case, through the
--   membership bound to the request, and only while the care relationship is active, paused or ended.
--   Reception, clinic managers and platform staff get zero rows.

create or replace function app.current_membership() returns uuid
  language sql stable as
$$ select nullif(current_setting('app.membership_id', true), '')::uuid $$;

-- Which party of the therapy case the current request is: 'therapist', 'patient' or null.
-- The bound membership must belong to the current user and tenant and be active.
create or replace function app.case_party(p_case uuid) returns text
language sql stable security definer set search_path = public, pg_temp as
$$ select case when tc.therapist_membership_id = m.id then 'therapist'
               when tc.patient_membership_id = m.id then 'patient' end
     from therapy_cases tc
     join care_relationships cr on cr.id = tc.care_relationship_id
     join clinic_memberships m on m.id = app.current_membership()
    where tc.id = p_case
      and tc.tenant_id = app.current_tenant()
      and m.tenant_id = tc.tenant_id and m.user_id = app.current_user_id() and m.status = 'active'
      and cr.status in ('active','paused','ended') $$;

-- ---------------------------------------------------------------------------
-- Envelope encryption keys: DEKs stored only wrapped by a KEK that is never in the database.
-- ---------------------------------------------------------------------------
create table encryption_keys (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  wrapped_key  bytea not null,
  provider     text not null,
  status       text not null default 'active' check (status in ('active','retired')),
  created_at   timestamptz not null default now(),
  retired_at   timestamptz
);
create unique index encryption_keys_one_active on encryption_keys (tenant_id) where status = 'active';

-- ---------------------------------------------------------------------------
-- Clinical notes: therapist only, versioned (versions are append-only).
-- ---------------------------------------------------------------------------
create table clinical_notes (
  id                       uuid primary key,
  tenant_id                uuid not null references tenants(id),
  therapy_case_id          uuid not null references therapy_cases(id),
  appointment_id           uuid references appointments(id),
  therapist_membership_id  uuid not null references clinic_memberships(id),
  current_version          integer not null default 1,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  version                  integer not null default 1,
  sensitivity_level        smallint not null default 3 check (sensitivity_level = 3)
);
create index clinical_notes_case_idx on clinical_notes (therapy_case_id, created_at desc);
create trigger clinical_notes_touch before update on clinical_notes for each row execute function app.touch_updated();

create table clinical_note_versions (
  note_id          uuid not null references clinical_notes(id),
  tenant_id        uuid not null references tenants(id),
  therapy_case_id  uuid not null references therapy_cases(id),
  version          integer not null,
  body_enc         bytea not null,
  created_at       timestamptz not null default now(),
  created_by       uuid not null,
  primary key (note_id, version)
);
create trigger clinical_note_versions_append_only before update or delete on clinical_note_versions
  for each row execute function app.forbid_mutation();

-- ---------------------------------------------------------------------------
-- Session summaries: Draft → Under review → Approved / Rejected. Written by the therapist
-- (AI drafts arrive in Phase 5 and will never approve themselves). Versioned.
-- ---------------------------------------------------------------------------
create table session_summaries (
  id                       uuid primary key,
  tenant_id                uuid not null references tenants(id),
  therapy_case_id          uuid not null references therapy_cases(id),
  appointment_id           uuid not null unique references appointments(id),
  therapist_membership_id  uuid not null references clinic_memberships(id),
  source                   text not null default 'therapist' check (source in ('therapist','ai')),
  status                   text not null default 'draft' check (status in ('draft','under_review','approved','rejected')),
  current_version          integer not null default 1,
  approved_at              timestamptz,
  approved_by              uuid,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  version                  integer not null default 1,
  sensitivity_level        smallint not null default 3 check (sensitivity_level = 3)
);
create trigger session_summaries_touch before update on session_summaries for each row execute function app.touch_updated();

create table session_summary_versions (
  summary_id          uuid not null references session_summaries(id),
  tenant_id           uuid not null references tenants(id),
  therapy_case_id     uuid not null references therapy_cases(id),
  version             integer not null,
  content_enc         bytea not null,   -- JSON: themes, interventions, plan (therapist-only)
  patient_note_enc    bytea,            -- the part the therapist chooses to share with the patient
  created_at          timestamptz not null default now(),
  created_by          uuid not null,
  primary key (summary_id, version)
);
create trigger session_summary_versions_append_only before update or delete on session_summary_versions
  for each row execute function app.forbid_mutation();

-- Therapy memory: created only from approved summaries; therapist decides patient visibility.
create table therapy_memory_items (
  id                  uuid primary key,
  tenant_id           uuid not null references tenants(id),
  therapy_case_id     uuid not null references therapy_cases(id),
  summary_id          uuid not null references session_summaries(id),
  appointment_id      uuid not null references appointments(id),
  kind                text not null check (kind in ('session_takeaway','clinical_summary')),
  content_enc         bytea not null,
  visible_to_patient  boolean not null default false,
  created_at          timestamptz not null default now(),
  check (kind = 'session_takeaway' or not visible_to_patient)
);
create index therapy_memory_case_idx on therapy_memory_items (therapy_case_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Goals, homework, progress
-- ---------------------------------------------------------------------------
create table goals (
  id                  uuid primary key,
  tenant_id           uuid not null references tenants(id),
  therapy_case_id     uuid not null references therapy_cases(id),
  horizon             text not null check (horizon in ('short','medium','long')),
  title_enc           bytea not null,
  status              text not null default 'active' check (status in ('active','achieved','paused','dropped')),
  visible_to_patient  boolean not null default true,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  version             integer not null default 1
);
create trigger goals_touch before update on goals for each row execute function app.touch_updated();

create table homework (
  id                uuid primary key,
  tenant_id         uuid not null references tenants(id),
  therapy_case_id   uuid not null references therapy_cases(id),
  kind              text not null check (kind in ('text','checklist')),
  title_enc         bytea not null,
  instructions_enc  bytea,
  checklist_enc     bytea,          -- JSON array of item labels
  progress_enc      bytea,          -- JSON array of booleans (patient)
  response_enc      bytea,          -- patient's written response
  feedback_enc      bytea,          -- therapist feedback
  due_at            timestamptz,
  status            text not null default 'assigned' check (status in ('assigned','in_progress','submitted','reviewed','cancelled')),
  submitted_at      timestamptz,
  late_submission   boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  version           integer not null default 1
);
create index homework_case_idx on homework (therapy_case_id, created_at desc);
create trigger homework_touch before update on homework for each row execute function app.touch_updated();

-- Scores are small numbers needed for charts; any free-text note is encrypted.
create table progress_records (
  id               uuid primary key,
  tenant_id        uuid not null references tenants(id),
  therapy_case_id  uuid not null references therapy_cases(id),
  measure          text not null check (measure in ('mood','anxiety','sleep','stress')),
  score            smallint not null check (score between 0 and 10),
  recorded_by      text not null check (recorded_by in ('patient','therapist')),
  note_enc         bytea,
  recorded_at      timestamptz not null default now()
);
create index progress_case_idx on progress_records (therapy_case_id, measure, recorded_at);

-- "Only I can see this": visible to the patient's own membership only — never to the therapist.
create table patient_private_notes (
  id                     uuid primary key,
  tenant_id              uuid not null references tenants(id),
  patient_membership_id  uuid not null references clinic_memberships(id),
  body_enc               bytea not null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  version                integer not null default 1
);
create trigger patient_private_notes_touch before update on patient_private_notes for each row execute function app.touch_updated();

-- ---------------------------------------------------------------------------
-- Therapeutic messaging: one thread per therapy case, no delete, no forward, no groups.
-- ---------------------------------------------------------------------------
create table messages (
  id                    uuid primary key,
  tenant_id             uuid not null references tenants(id),
  therapy_case_id       uuid not null references therapy_cases(id),
  sender_role           text not null check (sender_role in ('patient','therapist')),
  sender_membership_id  uuid not null references clinic_memberships(id),
  body_enc              bytea not null,
  crisis_flag           boolean not null default false,
  read_at               timestamptz,
  created_at            timestamptz not null default now()
);
create index messages_case_idx on messages (therapy_case_id, created_at);
create trigger messages_no_delete before delete on messages for each row execute function app.forbid_mutation();

-- Crisis alerts: separate from the normal queue; therapist only. Stores matched rule categories, never text.
create table crisis_alerts (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id),
  therapy_case_id  uuid not null references therapy_cases(id),
  message_id       uuid not null references messages(id),
  categories       text[] not null,
  status           text not null default 'open' check (status in ('open','acknowledged','resolved')),
  created_at       timestamptz not null default now(),
  acknowledged_at  timestamptz,
  acknowledged_by  uuid
);
create index crisis_alerts_open_idx on crisis_alerts (therapy_case_id) where status <> 'resolved';

-- A patient's message raises an alert in a table the patient cannot read or write directly.
-- Only the patient party of the case, for their own message, can raise it.
create or replace function app.raise_crisis_alert(p_case uuid, p_message uuid, p_categories text[]) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  if app.case_party(p_case) is distinct from 'patient' or not exists (
       select 1 from messages where id = p_message and therapy_case_id = p_case
          and sender_membership_id = app.current_membership() and crisis_flag) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  insert into crisis_alerts (tenant_id, therapy_case_id, message_id, categories)
  values (app.current_tenant(), p_case, p_message, p_categories);
end $$;

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check check (kind in (
  'appointment_confirmed','appointment_cancelled','appointment_reminder','care_request','waitlist_slot_open',
  'payment_required','crisis_alert','new_message','homework_assigned','memory_shared'));

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table encryption_keys enable row level security;
alter table encryption_keys force row level security;
create policy encryption_keys_tenant on encryption_keys for all
  using (tenant_id = app.current_tenant()) with check (tenant_id = app.current_tenant());

do $$
declare t text;
begin
  -- Therapist of the case only.
  foreach t in array array['clinical_notes','clinical_note_versions','session_summaries','session_summary_versions','crisis_alerts']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy %I on %I for all
      using (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')
      with check (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')$p$, t || '_therapist', t);
  end loop;
  -- Both parties of the case (patient visibility further limited below where needed).
  foreach t in array array['homework','progress_records','messages']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy %I on %I for all
      using (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) is not null)
      with check (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) is not null)$p$, t || '_parties', t);
  end loop;
  -- Therapist sees all; patient sees only what is marked visible to them; only the therapist writes.
  foreach t in array array['therapy_memory_items','goals']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy %I on %I for select
      using (tenant_id = app.current_tenant() and (app.case_party(therapy_case_id) = 'therapist'
             or (app.case_party(therapy_case_id) = 'patient' and visible_to_patient)))$p$, t || '_read', t);
    execute format($p$create policy %I on %I for insert
      with check (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')$p$, t || '_insert', t);
    execute format($p$create policy %I on %I for update
      using (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')
      with check (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')$p$, t || '_update', t);
  end loop;
end $$;

alter table patient_private_notes enable row level security;
alter table patient_private_notes force row level security;
create policy patient_private_notes_owner on patient_private_notes for all
  using (tenant_id = app.current_tenant() and patient_membership_id = app.current_membership()
         and exists (select 1 from clinic_memberships m where m.id = patient_membership_id and m.user_id = app.current_user_id()))
  with check (tenant_id = app.current_tenant() and patient_membership_id = app.current_membership()
         and exists (select 1 from clinic_memberships m where m.id = patient_membership_id and m.user_id = app.current_user_id()));

grant select, insert on encryption_keys to mindos_app;
grant update (status, retired_at) on encryption_keys to mindos_app;
grant select, insert, update on clinical_notes, session_summaries, goals, homework, patient_private_notes to mindos_app;
grant select, insert on clinical_note_versions, session_summary_versions, therapy_memory_items, progress_records, messages to mindos_app;
grant update (visible_to_patient) on therapy_memory_items to mindos_app;
grant update (read_at) on messages to mindos_app;
grant select, insert, update on crisis_alerts to mindos_app;
grant delete on patient_private_notes to mindos_app;
grant execute on all functions in schema app to mindos_app;
