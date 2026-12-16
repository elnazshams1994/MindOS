-- Phase 7: hardening and pilot readiness.

-- ---------------------------------------------------------------------------
-- Recording / STT / AI are switched on per clinic only after a recorded legal AND clinical approval.
-- Switching off is always allowed (kill switch). Enforced by the database, whoever updates the row.
-- ---------------------------------------------------------------------------
create table feature_approvals (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id),
  feature          text not null check (feature in ('recording','stt','ai')),
  legal_ref        text not null check (length(legal_ref) between 3 and 120),     -- e.g. opinion number / document id
  legal_approver   text not null check (length(legal_approver) between 3 and 120),
  clinical_ref     text not null check (length(clinical_ref) between 3 and 120),
  clinical_approver text not null check (length(clinical_approver) between 3 and 120),
  recorded_by      uuid references users(id),
  created_at       timestamptz not null default now(),
  revoked_at       timestamptz,
  revoked_by       uuid
);
create unique index feature_approvals_one_active on feature_approvals (tenant_id, feature) where revoked_at is null;

create or replace function app.feature_approved(p_tenant uuid, p_feature text) returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select exists (select 1 from feature_approvals where tenant_id = p_tenant and feature = p_feature and revoked_at is null) $$;

create or replace function app.guard_feature_flags() returns trigger
language plpgsql as
$$ begin
  if new.recording_enabled and not coalesce(old.recording_enabled, false) and not app.feature_approved(new.tenant_id, 'recording') then
    raise exception 'recording needs a recorded legal and clinical approval' using errcode = 'check_violation';
  end if;
  if new.stt_enabled and not coalesce(old.stt_enabled, false) and not app.feature_approved(new.tenant_id, 'stt') then
    raise exception 'speech-to-text needs a recorded legal and clinical approval' using errcode = 'check_violation';
  end if;
  if new.ai_enabled and not coalesce(old.ai_enabled, false) and not app.feature_approved(new.tenant_id, 'ai') then
    raise exception 'AI drafts need a recorded legal and clinical approval' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger clinic_settings_feature_guard before insert or update on clinic_settings
  for each row execute function app.guard_feature_flags();

-- Flags switched on before this gate existed (development only) go off until an approval is recorded.
alter table clinic_settings disable trigger clinic_settings_feature_guard;
update clinic_settings s set
  recording_enabled = s.recording_enabled and app.feature_approved(s.tenant_id, 'recording'),
  stt_enabled = s.stt_enabled and app.feature_approved(s.tenant_id, 'stt'),
  ai_enabled = s.ai_enabled and app.feature_approved(s.tenant_id, 'ai');
alter table clinic_settings enable trigger clinic_settings_feature_guard;

alter table feature_approvals enable row level security;
alter table feature_approvals force row level security;
create policy feature_approvals_manager on feature_approvals for select
  using (tenant_id = app.current_tenant() and app.current_role_is('clinic_manager'));
grant select on feature_approvals to mindos_app;

-- Platform owner records the approval and switches the feature on (or off, which also revokes the approval).
create or replace function app.platform_set_feature(
  p_tenant uuid, p_feature text, p_enabled boolean,
  p_legal_ref text default null, p_legal_approver text default null, p_clinical_ref text default null, p_clinical_approver text default null)
returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare col text; begin
  perform app.require_platform('platform_owner');
  col := case p_feature when 'recording' then 'recording_enabled' when 'stt' then 'stt_enabled' when 'ai' then 'ai_enabled' end;
  if col is null then raise exception 'bad feature' using errcode = '22023'; end if;
  if p_enabled then
    if not app.feature_approved(p_tenant, p_feature) then
      insert into feature_approvals (tenant_id, feature, legal_ref, legal_approver, clinical_ref, clinical_approver, recorded_by)
      values (p_tenant, p_feature, p_legal_ref, p_legal_approver, p_clinical_ref, p_clinical_approver, app.current_user_id());
    end if;
  else
    update feature_approvals set revoked_at = now(), revoked_by = app.current_user_id()
     where tenant_id = p_tenant and feature = p_feature and revoked_at is null;
  end if;
  execute format('update clinic_settings set %I = $2 where tenant_id = $1', col) using p_tenant, p_enabled;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, result, metadata)
  values (p_tenant, app.current_user_id(), 'platform_owner', 'platform.feature.' || case when p_enabled then 'enable' else 'disable' end,
          'tenant', p_tenant, 'success', jsonb_build_object('feature', p_feature, 'legalRef', p_legal_ref, 'clinicalRef', p_clinical_ref));
end $$;

-- Clinic manager: kill switch only (switch off). Switching on stays with the platform owner + approvals.
create or replace function app.clinic_disable_feature(p_feature text) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare col text; begin
  if not app.current_role_is('clinic_manager') then raise exception 'not allowed' using errcode = 'insufficient_privilege'; end if;
  col := case p_feature when 'recording' then 'recording_enabled' when 'stt' then 'stt_enabled' when 'ai' then 'ai_enabled' end;
  if col is null then raise exception 'bad feature' using errcode = '22023'; end if;
  execute format('update clinic_settings set %I = false where tenant_id = $1', col) using app.current_tenant();
  update feature_approvals set revoked_at = now(), revoked_by = app.current_user_id()
   where tenant_id = app.current_tenant() and feature = p_feature and revoked_at is null;
end $$;
grant execute on function app.feature_approved(uuid, text), app.platform_set_feature(uuid, text, boolean, text, text, text, text),
  app.clinic_disable_feature(text) to mindos_app;

-- ---------------------------------------------------------------------------
-- Emergency actions (incident response): sign everyone of a clinic out, or one account everywhere.
-- ---------------------------------------------------------------------------
create or replace function app.platform_revoke_sessions(p_tenant uuid, p_phone text) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare n integer; begin
  perform app.require_platform('platform_owner');
  if (p_tenant is null) = (p_phone is null) then raise exception 'give a clinic or a phone' using errcode = '22023'; end if;
  if p_tenant is not null then
    update auth_sessions s set revoked_at = now(), revoke_reason = 'incident_response'
      from clinic_memberships m where m.id = s.active_membership_id and m.tenant_id = p_tenant and s.revoked_at is null;
  else
    update auth_sessions s set revoked_at = now(), revoke_reason = 'incident_response'
      from users u where u.id = s.user_id and u.phone_e164 = p_phone and s.revoked_at is null;
  end if;
  get diagnostics n = row_count;
  insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, result, metadata)
  values (p_tenant, app.current_user_id(), 'platform_owner', 'platform.sessions.revoke', case when p_tenant is null then 'user' else 'tenant' end,
          'success', jsonb_build_object('revoked', n));
  insert into security_events (severity, event_type, user_id, tenant_id, details)
  values ('high', 'incident_sessions_revoked', app.current_user_id(), p_tenant, jsonb_build_object('revoked', n));
  return n;
end $$;
grant execute on function app.platform_revoke_sessions(uuid, text) to mindos_app;

-- Cross-tenant probe detection: which clinic does a case id belong to (the id only, never data).
create or replace function app.case_tenant(p_case uuid) returns uuid
language sql stable security definer set search_path = public, pg_temp as
$$ select tenant_id from therapy_cases where id = p_case $$;
grant execute on function app.case_tenant(uuid) to mindos_app;

-- ---------------------------------------------------------------------------
-- Backups: every backup and restore test is recorded (metadata only), for alerting and the release gate.
-- ---------------------------------------------------------------------------
create table backup_runs (
  id            bigserial primary key,
  kind          text not null check (kind in ('full','tenant','restore_test')),
  tenant_id     uuid references tenants(id),
  status        text not null check (status in ('succeeded','failed')),
  started_at    timestamptz not null,
  finished_at   timestamptz not null default now(),
  bytes         bigint,
  sha256        text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  location      text,           -- file name only, never a credential
  error_code    text check (error_code is null or error_code ~ '^[a-z_]{1,40}$'),
  details       jsonb not null default '{}'::jsonb
);

-- ---------------------------------------------------------------------------
-- Security alerts (Ch12.62). Rules run every minute; one open alert per rule and subject, counting repeats.
-- Platform staff see them; they carry ids and counts, never content.
-- ---------------------------------------------------------------------------
create table security_alerts (
  id           uuid primary key default gen_random_uuid(),
  rule         text not null,
  severity     text not null check (severity in ('medium','high','critical')),
  subject      text not null,            -- ip / user id / tenant id the rule grouped by
  tenant_id    uuid,
  hits         integer not null,
  first_seen   timestamptz not null default now(),
  last_seen    timestamptz not null default now(),
  status       text not null default 'open' check (status in ('open','acknowledged')),
  acknowledged_by uuid,
  acknowledged_at timestamptz
);
create unique index security_alerts_one_open on security_alerts (rule, subject) where status = 'open';

create or replace function app.raise_alert(p_rule text, p_severity text, p_subject text, p_tenant uuid, p_hits integer) returns void
language sql volatile security definer set search_path = public, pg_temp as
$$ insert into security_alerts (rule, severity, subject, tenant_id, hits) values (p_rule, p_severity, p_subject, p_tenant, p_hits)
   on conflict (rule, subject) where status = 'open' do update set hits = greatest(security_alerts.hits, excluded.hits), last_seen = now() $$;

create or replace function app.detect_security_alerts() returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare r record; n integer := 0; begin
  -- Auth abuse: OTP rate limits / lockouts from one address.
  for r in select host(ip) as s, count(*)::int as c from security_events
            where occurred_at > now() - interval '15 minutes' and event_type in ('otp_rate_limited','otp_locked_after_max_attempts') and ip is not null
            group by ip having count(*) >= 5 loop
    perform app.raise_alert('auth_abuse', 'high', r.s, null, r.c); n := n + 1;
  end loop;
  -- Refresh-token reuse means a stolen token: always critical.
  for r in select coalesce(user_id::text, host(ip), 'unknown') as s, count(*)::int as c from security_events
            where occurred_at > now() - interval '15 minutes' and event_type = 'refresh_token_reuse' group by 1 loop
    perform app.raise_alert('token_reuse', 'critical', r.s, null, r.c); n := n + 1;
  end loop;
  -- Repeated authorization failures by one account.
  for r in select actor_user_id::text as s, max(tenant_id::text)::uuid as t, count(*)::int as c from audit_records
            where occurred_at > now() - interval '10 minutes' and result = 'denied' and actor_user_id is not null
            group by actor_user_id having count(*) >= 20 loop
    perform app.raise_alert('authorization_failures', 'medium', r.s, r.t, r.c); n := n + 1;
  end loop;
  -- Cross-tenant probes.
  for r in select coalesce(user_id::text, host(ip), 'unknown') as s, max(tenant_id::text)::uuid as t, count(*)::int as c from security_events
            where occurred_at > now() - interval '60 minutes' and event_type = 'cross_tenant_attempt' group by 1 loop
    perform app.raise_alert('cross_tenant_attempt', 'critical', r.s, r.t, r.c); n := n + 1;
  end loop;
  -- Unusual clinical access: one account opening many different patients' records in an hour.
  for r in select actor_user_id::text as s, max(tenant_id::text)::uuid as t, count(distinct patient_id)::int as c from audit_records
            where occurred_at > now() - interval '60 minutes' and result = 'success' and patient_id is not null and action like 'clinical.%'
            group by actor_user_id having count(distinct patient_id) >= 40 loop
    perform app.raise_alert('clinical_access_spike', 'high', r.s, r.t, r.c); n := n + 1;
  end loop;
  -- STT/AI failures, SMS failures (per clinic).
  for r in select tenant_id::text as s, tenant_id as t, count(*)::int as c from ai_jobs
            where status = 'failed' and finished_at > now() - interval '60 minutes' group by tenant_id having count(*) >= 5 loop
    perform app.raise_alert('ai_failures', 'medium', r.s, r.t, r.c); n := n + 1;
  end loop;
  for r in select tenant_id::text as s, tenant_id as t, count(*)::int as c from notifications
            where status = 'failed' and created_at > now() - interval '60 minutes' group by tenant_id having count(*) >= 10 loop
    perform app.raise_alert('sms_failures', 'medium', r.s, r.t, r.c); n := n + 1;
  end loop;
  -- Backups: a failed run, or no successful full backup in 26 hours once backups have started.
  for r in select 'backup' as s, count(*)::int as c from backup_runs where status = 'failed' and finished_at > now() - interval '26 hours' having count(*) > 0 loop
    perform app.raise_alert('backup_failed', 'critical', r.s, null, r.c); n := n + 1;
  end loop;
  if exists (select 1 from backup_runs where kind = 'full')
     and not exists (select 1 from backup_runs where kind = 'full' and status = 'succeeded' and finished_at > now() - interval '26 hours') then
    perform app.raise_alert('backup_missing', 'critical', 'backup', null, 1); n := n + 1;
  end if;
  return n;
end $$;

create or replace function app.platform_alerts() returns table (
  id uuid, rule text, severity text, subject text, tenant_name text, hits integer, first_seen timestamptz, last_seen timestamptz, status text)
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform(null);
  return query select a.id, a.rule, a.severity,
      -- Phone numbers are never shown; user subjects are shortened ids.
      case when a.subject ~ '^[0-9a-f-]{36}$' then left(a.subject, 8) else a.subject end,
      t.name, a.hits, a.first_seen, a.last_seen, a.status
    from security_alerts a left join tenants t on t.id = a.tenant_id
   order by a.status = 'open' desc, a.last_seen desc limit 200;
end $$;

create or replace function app.platform_ack_alert(p_id uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform(null);
  update security_alerts set status = 'acknowledged', acknowledged_by = app.current_user_id(), acknowledged_at = now()
   where id = p_id and status = 'open';
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
end $$;
grant execute on function app.detect_security_alerts(), app.platform_alerts(), app.platform_ack_alert(uuid) to mindos_app;

-- Platform health: open alerts and the last backup / restore test.
create or replace function app.platform_backup_status() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform(null);
  return jsonb_build_object(
    'lastFull', (select jsonb_build_object('at', finished_at, 'status', status, 'bytes', bytes) from backup_runs where kind = 'full' order by finished_at desc limit 1),
    'lastRestoreTest', (select jsonb_build_object('at', finished_at, 'status', status, 'seconds', (details->>'seconds')::numeric)
                          from backup_runs where kind = 'restore_test' order by finished_at desc limit 1),
    'openAlerts', (select count(*) from security_alerts where status = 'open'),
    'criticalAlerts', (select count(*) from security_alerts where status = 'open' and severity = 'critical'));
end $$;
grant execute on function app.platform_backup_status() to mindos_app;

-- Search performance (load test target < 1 s): trigram indexes for the reception patient search.
create extension if not exists pg_trgm;
create index if not exists patient_profiles_first_trgm on patient_profiles using gin (first_name gin_trgm_ops);
create index if not exists patient_profiles_last_trgm on patient_profiles using gin (last_name gin_trgm_ops);

-- Feature status of one clinic for the platform owner: flags and the active approvals (references only).
create or replace function app.platform_tenant_features(p_tenant uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform(null);
  return jsonb_build_object(
    'flags', (select jsonb_build_object('recording', recording_enabled, 'stt', stt_enabled, 'ai', ai_enabled) from clinic_settings where tenant_id = p_tenant),
    'approvals', (select coalesce(jsonb_agg(jsonb_build_object('feature', feature, 'legalRef', legal_ref, 'legalApprover', legal_approver,
                    'clinicalRef', clinical_ref, 'clinicalApprover', clinical_approver, 'at', created_at)), '[]')
                    from feature_approvals where tenant_id = p_tenant and revoked_at is null));
end $$;
grant execute on function app.platform_tenant_features(uuid) to mindos_app;
