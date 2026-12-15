-- Phase 5: speech-to-text and AI drafts (self-hosted only), always reviewed by the therapist.
-- Consent chain: voice_session → recording → speech_to_text → ai_processing (model_training separate, default off).

-- Tenant feature flags, off until legal/clinical sign-off. Not exposed through the API.
alter table clinic_settings add column stt_enabled boolean not null default false;
alter table clinic_settings add column ai_enabled  boolean not null default false;

-- The patient's consent decisions are readable only by the patient under RLS. The therapist of the case (and
-- jobs running on the therapist's behalf) may ask a yes/no question about the current policy version, nothing more.
create or replace function app.patient_consent(p_case uuid, p_type text, p_version text) returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select coalesce((
     select cr.decision = 'granted' and cr.policy_version = p_version
       from consent_records cr
       join clinic_memberships m on m.user_id = cr.user_id and m.tenant_id = cr.tenant_id
       join therapy_cases tc on tc.patient_membership_id = m.id
      where tc.id = p_case and cr.tenant_id = app.current_tenant() and cr.consent_type = p_type
        and app.case_party(p_case) is not null
      order by cr.created_at desc, cr.id limit 1), false) $$;
grant execute on function app.patient_consent(uuid, text, text) to mindos_app;

-- ---------------------------------------------------------------------------
-- Jobs (Postgres queue; BullMQ/Redis deferred — see ADR-0005). Jobs run with the authority of the
-- therapist who requested them, and authorization is checked again right before each run.
-- ---------------------------------------------------------------------------
create table ai_jobs (
  id                        uuid primary key default gen_random_uuid(),
  tenant_id                 uuid not null references tenants(id),
  therapy_case_id           uuid not null references therapy_cases(id),
  kind                      text not null check (kind in ('stt','session_summary','progress_analysis')),
  recording_id              uuid references recordings(id),
  transcript_id             uuid,
  appointment_id            uuid references appointments(id),
  requested_by_membership   uuid not null references clinic_memberships(id),
  requested_by_user         uuid not null,
  status                    text not null default 'queued' check (status in ('queued','running','succeeded','failed','cancelled')),
  attempts                  smallint not null default 0,
  max_attempts              smallint not null default 3,
  run_after                 timestamptz not null default now(),
  locked_until              timestamptz,
  error_code                text check (error_code is null or error_code ~ '^[a-z_]{1,40}$'),  -- a code, never content
  model_name                text,
  model_version             text,
  prompt_version            text,
  training_eligible         boolean not null default false,  -- model_training consent at request time; nothing trains on it yet
  correlation_id            text,
  created_at                timestamptz not null default now(),
  started_at                timestamptz,
  finished_at               timestamptz
);
create index ai_jobs_due_idx on ai_jobs (run_after) where status = 'queued';
-- One live job per target.
create unique index ai_jobs_one_stt on ai_jobs (recording_id) where kind = 'stt' and status in ('queued','running');
create unique index ai_jobs_one_summary on ai_jobs (transcript_id) where kind = 'session_summary' and status in ('queued','running');
create unique index ai_jobs_one_progress on ai_jobs (therapy_case_id) where kind = 'progress_analysis' and status in ('queued','running');

-- Worker claim (no user context): returns only identifiers; the work itself runs under withTx as the requester.
create or replace function app.claim_ai_jobs(p_limit int) returns table (id uuid, tenant_id uuid, user_id uuid, membership_id uuid)
language sql volatile security definer set search_path = public, pg_temp as
$$ with due as (
     select j.id from ai_jobs j
      where (j.status = 'queued' and j.run_after <= now())
         or (j.status = 'running' and j.locked_until < now())   -- a crashed worker's job is picked up again
      order by j.run_after limit p_limit for update skip locked)
   update ai_jobs j set status = 'running', locked_until = now() + interval '15 minutes', started_at = now(), attempts = j.attempts + 1
     from due where j.id = due.id
   returning j.id, j.tenant_id, j.requested_by_user, j.requested_by_membership $$;
grant execute on function app.claim_ai_jobs(int) to mindos_app;

-- ---------------------------------------------------------------------------
-- Transcripts (L3, encrypted, versioned). Machine output is a draft until the therapist approves it.
-- ---------------------------------------------------------------------------
create table transcripts (
  id                 uuid primary key,
  tenant_id          uuid not null references tenants(id),
  therapy_case_id    uuid not null references therapy_cases(id),
  recording_id       uuid not null unique references recordings(id),
  appointment_id     uuid not null references appointments(id),
  status             text not null default 'draft' check (status in ('draft','approved')),
  current_version    integer not null default 1,
  -- Crisis rules run on every version before any AI step. An error is 'unknown', never 'clear'.
  crisis_status      text not null check (crisis_status in ('clear','flagged','unknown')),
  crisis_categories  text[] not null default '{}',
  language           text,
  duration_sec       integer,
  model_name         text not null,
  model_version      text not null,
  approved_at        timestamptz,
  approved_by        uuid,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  version            integer not null default 1,
  sensitivity_level  smallint not null default 3 check (sensitivity_level = 3)
);
create trigger transcripts_touch before update on transcripts for each row execute function app.touch_updated();
alter table ai_jobs add constraint ai_jobs_transcript_fk foreign key (transcript_id) references transcripts(id);

create table transcript_versions (
  transcript_id    uuid not null references transcripts(id),
  tenant_id        uuid not null references tenants(id),
  therapy_case_id  uuid not null references therapy_cases(id),
  version          integer not null,
  source           text not null check (source in ('stt','therapist')),
  text_enc         bytea not null,
  created_at       timestamptz not null default now(),
  created_by       uuid,   -- null for machine output
  primary key (transcript_id, version)
);
create trigger transcript_versions_append_only before update or delete on transcript_versions
  for each row execute function app.forbid_mutation();

-- ---------------------------------------------------------------------------
-- AI drafts: never approved by the AI; the therapist accepts (possibly edited) or rejects.
-- ---------------------------------------------------------------------------
create table ai_drafts (
  id                 uuid primary key,
  tenant_id          uuid not null references tenants(id),
  therapy_case_id    uuid not null references therapy_cases(id),
  kind               text not null check (kind in ('session_summary','progress_analysis')),
  job_id             uuid not null unique references ai_jobs(id),
  appointment_id     uuid references appointments(id),
  transcript_id      uuid references transcripts(id),
  status             text not null default 'pending_review' check (status in ('pending_review','accepted','rejected')),
  content_enc        bytea not null,
  input_refs         jsonb not null default '{}',   -- ids/counts of what the input was built from; no content
  model_name         text not null,
  model_version      text not null,
  prompt_version     text not null,
  reviewed_at        timestamptz,
  reviewed_by        uuid,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  version            integer not null default 1,
  check ((kind = 'session_summary') = (appointment_id is not null)),
  sensitivity_level  smallint not null default 3 check (sensitivity_level = 3)
);
create trigger ai_drafts_touch before update on ai_drafts for each row execute function app.touch_updated();

-- AI audit: metadata only (model, sizes, timing, outcome codes). Never prompts or outputs.
create table ai_audit_records (
  id               bigserial primary key,
  tenant_id        uuid not null references tenants(id),
  therapy_case_id  uuid not null references therapy_cases(id),
  job_id           uuid not null references ai_jobs(id),
  kind             text not null,
  event            text not null check (event in ('authorized','denied','succeeded','failed','validation_failed','cancelled')),
  model_name       text,
  model_version    text,
  prompt_version   text,
  input_chars      integer,
  output_chars     integer,
  duration_ms      integer,
  error_code       text check (error_code is null or error_code ~ '^[a-z_]{1,40}$'),
  correlation_id   text,
  created_at       timestamptz not null default now()
);
create trigger ai_audit_records_append_only before update or delete on ai_audit_records
  for each row execute function app.forbid_mutation();

-- Crisis alerts can now come from a transcript as well as from a message.
alter table crisis_alerts alter column message_id drop not null;
alter table crisis_alerts add column transcript_id uuid references transcripts(id);
alter table crisis_alerts add constraint crisis_alerts_source check ((message_id is null) <> (transcript_id is null));

-- Recording finalize can enqueue STT; the summary source records AI assistance.
-- (session_summaries.source already allows 'ai'.)

-- ---------------------------------------------------------------------------
-- RLS: therapist of the case only. Patients never see transcripts, drafts, jobs or AI audit.
-- ---------------------------------------------------------------------------
do $$ declare t text; begin
  foreach t in array array['ai_jobs','transcripts','transcript_versions','ai_drafts','ai_audit_records'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy %I on %I for all
      using (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')
      with check (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')$p$, t || '_therapist', t);
  end loop;
end $$;

grant select, insert, update on ai_jobs, transcripts, ai_drafts to mindos_app;
grant select, insert on transcript_versions, ai_audit_records to mindos_app;
grant usage on sequence ai_audit_records_id_seq to mindos_app;

-- If the requesting therapist has lost access, RLS hides the job from the worker's transaction:
-- this ends it without revealing anything.
create or replace function app.cancel_ai_job(p_id uuid, p_code text) returns void
language sql volatile security definer set search_path = public, pg_temp as
$$ update ai_jobs set status = 'cancelled', error_code = p_code, finished_at = now(), locked_until = null
    where id = p_id and status = 'running' $$;
grant execute on function app.cancel_ai_job(uuid, text) to mindos_app;
