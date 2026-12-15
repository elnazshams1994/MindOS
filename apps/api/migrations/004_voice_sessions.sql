-- MindOS — Phase 4: online voice sessions (WebRTC) and optional, consented recording.
-- Media flows peer-to-peer (production: through TURN relay only). The server handles authorization,
-- signaling relay and session state; it never sees audio except a recording both parties agreed to.

-- Recording is a tenant feature flag, OFF until legal/clinical approval (PRD: "Pending Legal Review").
-- Deliberately not exposed through the clinic API: it is switched by the platform operator.
alter table clinic_settings add column recording_enabled boolean not null default false;

create or replace function app.is_party(p_patient uuid, p_therapist uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select exists (select 1 from clinic_memberships m
                   where m.id = app.current_membership() and m.user_id = app.current_user_id()
                     and m.tenant_id = app.current_tenant() and m.status = 'active'
                     and m.id in (p_patient, p_therapist)) $$;

create table voice_sessions (
  id                       uuid primary key default gen_random_uuid(),
  tenant_id                uuid not null references tenants(id),
  appointment_id           uuid not null unique references appointments(id),
  patient_membership_id    uuid not null references clinic_memberships(id),
  therapist_membership_id  uuid not null references clinic_memberships(id),
  status                   text not null default 'waiting'
                             check (status in ('waiting','connecting','active','interrupted','ended')),
  recording_state          text not null default 'off'
                             check (recording_state in ('off','requested','recording','stopped')),
  -- Patient's recording-consent policy version at the moment they accepted recording in this session.
  recording_consent_version text,
  first_connected_at       timestamptz,
  ended_at                 timestamptz,
  ended_reason             text check (ended_reason is null or ended_reason in ('therapist_ended','time_over','cancelled')),
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  version                  integer not null default 1
);
create trigger voice_sessions_touch before update on voice_sessions for each row execute function app.touch_updated();

-- Lifecycle trail (metadata only; no IPs, no SDP, no audio).
create table voice_session_events (
  id               bigserial primary key,
  tenant_id        uuid not null references tenants(id),
  voice_session_id uuid not null references voice_sessions(id),
  actor_role       text check (actor_role in ('patient','therapist','system')),
  event            text not null check (event in ('joined','left','media_connected','media_interrupted','media_restored',
                     'ended','recording_requested','recording_accepted','recording_declined','recording_stopped')),
  occurred_at      timestamptz not null default now()
);
create index voice_session_events_idx on voice_session_events (voice_session_id, occurred_at);
create trigger voice_session_events_append_only before update or delete on voice_session_events
  for each row execute function app.forbid_mutation();

-- A recording is valid ('available') only after it was finalised with a contiguous, verified set of
-- chunks. Anything else stays 'incomplete' and is never offered for processing.
create table recordings (
  id                       uuid primary key default gen_random_uuid(),
  tenant_id                uuid not null references tenants(id),
  voice_session_id         uuid not null references voice_sessions(id),
  therapy_case_id          uuid not null references therapy_cases(id),
  status                   text not null default 'recording' check (status in ('recording','available','incomplete')),
  mime_type                text not null check (mime_type in ('audio/webm','audio/ogg','audio/mp4')),
  chunk_count              integer not null default 0,
  total_bytes              bigint not null default 0,
  started_at               timestamptz not null default now(),
  finalized_at             timestamptz,
  patient_consent_version  text not null,
  sensitivity_level        smallint not null default 3 check (sensitivity_level = 3)
);
create unique index recordings_one_open on recordings (voice_session_id) where status = 'recording';

create table recording_chunks (
  recording_id  uuid not null references recordings(id),
  tenant_id     uuid not null references tenants(id),
  seq           integer not null check (seq >= 0),
  bytes         integer not null check (bytes > 0),
  sha256        bytea not null,
  object_key    text not null,
  created_at    timestamptz not null default now(),
  primary key (recording_id, seq)
);
create trigger recording_chunks_append_only before update or delete on recording_chunks
  for each row execute function app.forbid_mutation();

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check check (kind in (
  'appointment_confirmed','appointment_cancelled','appointment_reminder','care_request','waitlist_slot_open',
  'payment_required','crisis_alert','new_message','homework_assigned','memory_shared','voice_session_ready'));

-- RLS: the two parties of the session only. Recordings: the therapist of the case only.
alter table voice_sessions enable row level security;
alter table voice_sessions force row level security;
create policy voice_sessions_parties on voice_sessions for all
  using (tenant_id = app.current_tenant() and app.is_party(patient_membership_id, therapist_membership_id))
  with check (tenant_id = app.current_tenant() and app.is_party(patient_membership_id, therapist_membership_id));

alter table voice_session_events enable row level security;
alter table voice_session_events force row level security;
create policy voice_session_events_parties on voice_session_events for all
  using (tenant_id = app.current_tenant() and exists (select 1 from voice_sessions v where v.id = voice_session_id))
  with check (tenant_id = app.current_tenant() and exists (select 1 from voice_sessions v where v.id = voice_session_id));

do $$
declare t text;
begin
  foreach t in array array['recordings']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy %I on %I for all
      using (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')
      with check (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = 'therapist')$p$, t || '_therapist', t);
  end loop;
end $$;
alter table recording_chunks enable row level security;
alter table recording_chunks force row level security;
create policy recording_chunks_therapist on recording_chunks for all
  using (tenant_id = app.current_tenant() and exists (select 1 from recordings r where r.id = recording_id))
  with check (tenant_id = app.current_tenant() and exists (select 1 from recordings r where r.id = recording_id));

grant select, insert, update on voice_sessions, recordings to mindos_app;
grant select, insert on voice_session_events, recording_chunks to mindos_app;
grant usage on sequence voice_session_events_id_seq to mindos_app;
grant execute on all functions in schema app to mindos_app;

-- Background sweeps (worker, no user context): narrow definer functions.
-- Sessions past their appointment end (+ grace) are ended; their open recordings become 'incomplete'.
create or replace function app.end_overdue_voice_sessions(p_grace_minutes int) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare n integer;
begin
  update voice_sessions v set status = 'ended', ended_at = now(), ended_reason = 'time_over',
         recording_state = case when v.recording_state in ('requested','recording') then 'stopped' else v.recording_state end
    from appointments a
   where a.id = v.appointment_id and v.status <> 'ended'
     and upper(a.period) + make_interval(mins => p_grace_minutes) < now();
  get diagnostics n = row_count;
  update recordings r set status = 'incomplete'
    from voice_sessions v where v.id = r.voice_session_id and r.status = 'recording' and v.status = 'ended';
  return n;
end $$;
grant execute on function app.end_overdue_voice_sessions(int) to mindos_app;
