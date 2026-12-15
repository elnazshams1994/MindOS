-- Phase 6: clinic administration, platform owner, support access grants, retention & data-subject requests.

-- ---------------------------------------------------------------------------
-- Append-only tables may lose rows only through the retention engine: a security-definer function
-- (owned by the admin role) that sets app.retention for its own transaction. The application role can
-- set the setting itself, but it is never the current_user inside those functions, so it cannot use it.
-- ---------------------------------------------------------------------------
create or replace function app.forbid_mutation() returns trigger
  language plpgsql as
$$ begin
  if tg_op = 'DELETE' and current_setting('app.retention', true) = 'on' and current_user <> 'mindos_app' then
    return old;
  end if;
  raise exception 'append-only table %: % is not allowed', tg_table_name, tg_op
    using errcode = 'insufficient_privilege';
end $$;

create or replace function app.current_role_is(p_role text) returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select exists (select 1 from clinic_memberships m
                   where m.id = app.current_membership() and m.user_id = app.current_user_id()
                     and m.tenant_id = app.current_tenant() and m.status = 'active' and m.role = p_role) $$;
grant execute on function app.current_role_is(text) to mindos_app;

-- ---------------------------------------------------------------------------
-- Retention policies (defaults are drafts pending legal review — open decision #4).
-- ---------------------------------------------------------------------------
create table retention_policies (
  tenant_id    uuid not null references tenants(id),
  data_type    text not null check (data_type in ('audio','transcript','ai_draft','message','audit','backup')),
  retain_days  integer check (retain_days is null or retain_days between 1 and 36500),   -- null = keep
  updated_at   timestamptz not null default now(),
  updated_by   uuid,
  primary key (tenant_id, data_type),
  -- Audit trails must be kept at least 5 years and cannot be kept forever; backups are rotated by infrastructure.
  check (data_type <> 'audit' or retain_days between 1825 and 3650),
  check (data_type <> 'backup' or retain_days between 7 and 365)
);
create or replace function app.default_retention(p_tenant uuid) returns void
language sql volatile security definer set search_path = public, pg_temp as
$$ insert into retention_policies (tenant_id, data_type, retain_days) values
     (p_tenant, 'audio', 90), (p_tenant, 'transcript', 730), (p_tenant, 'ai_draft', 180),
     (p_tenant, 'message', null), (p_tenant, 'audit', 2190), (p_tenant, 'backup', 35)
   on conflict do nothing $$;
select app.default_retention(id) from tenants;
create or replace function app.tenant_defaults() returns trigger
language plpgsql security definer set search_path = public, pg_temp as
$$ begin perform app.default_retention(new.id); return new; end $$;
create trigger tenants_defaults after insert on tenants for each row execute function app.tenant_defaults();

create table retention_runs (
  id          bigserial primary key,
  tenant_id   uuid not null references tenants(id),
  data_type   text not null,
  purged      integer not null,
  ran_at      timestamptz not null default now()
);

alter table recordings drop constraint recordings_status_check;
alter table recordings add constraint recordings_status_check check (status in ('recording','available','incomplete','purged'));
alter table recordings add column purged_at timestamptz;
alter table transcripts add column purged_at timestamptz;
alter table ai_drafts add column purged_at timestamptz;
alter table messages add column purged_at timestamptz;

-- Audio: the worker deletes the encrypted objects first (idempotent), then this marks the recording purged.
create or replace function app.retention_audio_due(p_limit int) returns table (tenant_id uuid, recording_id uuid, object_keys text[])
language sql stable security definer set search_path = public, pg_temp as
$$ select r.tenant_id, r.id, coalesce((select array_agg(ch.object_key order by ch.seq) from recording_chunks ch where ch.recording_id = r.id), '{}')
     from recordings r join retention_policies p on p.tenant_id = r.tenant_id and p.data_type = 'audio'
    where r.status in ('available','incomplete') and p.retain_days is not null
      and coalesce(r.finalized_at, r.started_at) < now() - make_interval(days => p.retain_days)
    order by r.started_at limit p_limit $$;

create or replace function app.retention_purge_recording(p_recording uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare t uuid; begin
  perform set_config('app.retention', 'on', true);
  delete from recording_chunks where recording_id = p_recording;
  update recordings set status = 'purged', purged_at = now(), chunk_count = 0, total_bytes = 0
   where id = p_recording and status <> 'recording' returning tenant_id into t;
  if t is not null then insert into retention_runs (tenant_id, data_type, purged) values (t, 'audio', 1); end if;
  perform set_config('app.retention', 'off', true);
end $$;

-- Transcripts, AI drafts, messages and audit trails, all tenants, in one pass.
create or replace function app.retention_purge_db() returns table (tenant_id uuid, data_type text, purged integer)
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare p record; n integer; ids uuid[]; begin
  perform set_config('app.retention', 'on', true);
  for p in select rp.tenant_id, rp.data_type, rp.retain_days from retention_policies rp
            where rp.retain_days is not null and rp.data_type in ('transcript','ai_draft','message','audit') loop
    n := 0;
    if p.data_type = 'transcript' then
      with due as (update transcripts tr set purged_at = now()
                    where tr.tenant_id = p.tenant_id and tr.purged_at is null and tr.created_at < now() - make_interval(days => p.retain_days)
                    returning tr.id)
      select coalesce(array_agg(due.id), '{}') into ids from due;
      delete from transcript_versions v where v.transcript_id = any(ids);
      n := coalesce(array_length(ids, 1), 0);
    elsif p.data_type = 'ai_draft' then
      update ai_drafts d set content_enc = '\x'::bytea, purged_at = now()
       where d.tenant_id = p.tenant_id and d.purged_at is null and d.created_at < now() - make_interval(days => p.retain_days);
      get diagnostics n = row_count;
    elsif p.data_type = 'message' then
      update messages m set body_enc = '\x'::bytea, purged_at = now()
       where m.tenant_id = p.tenant_id and m.purged_at is null and m.created_at < now() - make_interval(days => p.retain_days);
      get diagnostics n = row_count;
    elsif p.data_type = 'audit' then
      delete from audit_records a where a.tenant_id = p.tenant_id and a.occurred_at < now() - make_interval(days => p.retain_days);
      get diagnostics n = row_count;
      delete from ai_audit_records a where a.tenant_id = p.tenant_id and a.created_at < now() - make_interval(days => p.retain_days);
    end if;
    if n > 0 then
      insert into retention_runs (tenant_id, data_type, purged) values (p.tenant_id, p.data_type, n);
      tenant_id := p.tenant_id; data_type := p.data_type; purged := n; return next;
    end if;
  end loop;
  perform set_config('app.retention', 'off', true);
end $$;
grant execute on function app.retention_audio_due(int), app.retention_purge_recording(uuid), app.retention_purge_db() to mindos_app;

-- ---------------------------------------------------------------------------
-- Platform staff (no clinic membership, no clinical access). Everything cross-tenant goes through
-- definer functions that check the caller first.
-- ---------------------------------------------------------------------------
create or replace function app.is_platform(p_role text default null) returns boolean
language sql stable security definer set search_path = public, pg_temp as
$$ select exists (select 1 from platform_staff ps join users u on u.id = ps.user_id
                   where ps.user_id = app.current_user_id() and ps.status = 'active' and u.status = 'active'
                     and (p_role is null or ps.role = p_role)) $$;

create or replace function app.require_platform(p_role text default null) returns void
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  if not app.is_platform(p_role) then raise exception 'platform access denied' using errcode = 'insufficient_privilege'; end if;
end $$;

create or replace function app.platform_tenants() returns table (
  id uuid, slug text, name text, status text, created_at timestamptz,
  managers integer, therapists integer, reception integer, patients integer, last_activity timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform(null);
  return query
    select t.id, t.slug, t.name, t.status, t.created_at,
           count(*) filter (where m.role = 'clinic_manager' and m.status = 'active')::int,
           count(*) filter (where m.role = 'therapist' and m.status = 'active')::int,
           count(*) filter (where m.role = 'reception' and m.status = 'active')::int,
           count(*) filter (where m.role = 'patient' and m.status in ('active','pending_consent'))::int,
           (select max(a.occurred_at) from audit_records a where a.tenant_id = t.id)
      from tenants t left join clinic_memberships m on m.tenant_id = t.id
     group by t.id order by t.created_at;
end $$;

create or replace function app.platform_provision(p_slug text, p_name text, p_manager_phone text, p_status text)
returns table (tenant_id uuid, membership_id uuid)
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare t uuid; u uuid; m uuid; begin
  perform app.require_platform('platform_owner');
  if p_status not in ('trial','active') then raise exception 'bad status' using errcode = '22023'; end if;
  insert into tenants (slug, name, status, created_by) values (p_slug, p_name, p_status, app.current_user_id()) returning id into t;
  insert into clinic_settings (tenant_id) values (t) on conflict do nothing;
  insert into users (phone_e164) values (p_manager_phone) on conflict (phone_e164) do nothing;
  select id into u from users where phone_e164 = p_manager_phone;
  insert into clinic_memberships (tenant_id, user_id, role, status, joined_via)
  values (t, u, 'clinic_manager', 'active', 'platform_provisioning') returning id into m;
  insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, result)
  values (t, app.current_user_id(), 'platform_owner', 'platform.clinic.provision', 'tenant', t, 'success');
  tenant_id := t; membership_id := m; return next;
end $$;

create or replace function app.platform_set_tenant_status(p_tenant uuid, p_status text) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform('platform_owner');
  if p_status not in ('trial','active','suspended') then raise exception 'bad status' using errcode = '22023'; end if;
  update tenants set status = p_status, updated_by = app.current_user_id() where id = p_tenant;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, result, metadata)
  values (p_tenant, app.current_user_id(), 'platform_owner', 'platform.clinic.status', 'tenant', p_tenant, 'success', jsonb_build_object('status', p_status));
end $$;

-- Technical status: counts only, across tenants, never content.
create or replace function app.platform_health() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform(null);
  return jsonb_build_object(
    'migrations', (select coalesce(jsonb_agg(version order by version), '[]') from schema_migrations),
    'notifications', (select jsonb_build_object(
        'pending', count(*) filter (where status = 'pending'),
        'failed24h', count(*) filter (where status = 'failed' and created_at > now() - interval '24 hours'),
        'sent24h', count(*) filter (where status = 'sent' and created_at > now() - interval '24 hours')) from notifications),
    'aiJobs', (select jsonb_build_object(
        'queued', count(*) filter (where status = 'queued'), 'running', count(*) filter (where status = 'running'),
        'failed7d', count(*) filter (where status = 'failed' and created_at > now() - interval '7 days')) from ai_jobs),
    'voice', (select jsonb_build_object('live', count(*) filter (where status in ('waiting','connecting','active','interrupted')))
                from voice_sessions),
    'retention', (select jsonb_build_object('lastRun', max(ran_at), 'purged30d', coalesce(sum(purged) filter (where ran_at > now() - interval '30 days'), 0))
                    from retention_runs),
    'tenants', (select jsonb_object_agg(status, n) from (select status, count(*) as n from tenants group by status) s)
  );
end $$;
grant execute on function app.is_platform(text), app.require_platform(text), app.platform_tenants(),
  app.platform_provision(text, text, text, text), app.platform_set_tenant_status(uuid, text), app.platform_health() to mindos_app;

-- ---------------------------------------------------------------------------
-- Support access: ticket → request → clinic manager approval → time-boxed, scoped, read-only grant → audit → expiry.
-- Scopes are operational only; there is no clinical scope.
-- ---------------------------------------------------------------------------
create table support_access_requests (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  requested_by      uuid not null references users(id),
  ticket_ref        text not null check (ticket_ref ~ '^[A-Z0-9-]{3,40}$'),
  reason            text not null check (length(reason) between 5 and 500),
  scope             text not null check (scope in ('settings','members','schedule')),
  duration_minutes  integer not null check (duration_minutes between 15 and 240),
  status            text not null default 'pending' check (status in ('pending','approved','rejected','revoked')),
  decided_by        uuid,
  decided_at        timestamptz,
  expires_at        timestamptz,
  created_at        timestamptz not null default now(),
  check ((status = 'approved') = (expires_at is not null))
);
create index support_access_tenant_idx on support_access_requests (tenant_id, created_at desc);
alter table support_access_requests enable row level security;
alter table support_access_requests force row level security;
-- Clinic side: managers of the tenant only (decisions); platform side only through the functions below.
create policy support_access_manager on support_access_requests for all
  using (tenant_id = app.current_tenant() and app.current_role_is('clinic_manager'))
  with check (tenant_id = app.current_tenant() and app.current_role_is('clinic_manager'));
grant select, update on support_access_requests to mindos_app;

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check check (kind in (
  'appointment_confirmed','appointment_cancelled','appointment_reminder','care_request','waitlist_slot_open',
  'payment_required','crisis_alert','new_message','homework_assigned','memory_shared','voice_session_ready',
  'support_access_request','data_request'));

create or replace function app.support_request(p_tenant uuid, p_ticket text, p_reason text, p_scope text, p_minutes int) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare r uuid; begin
  perform app.require_platform(null);
  if not exists (select 1 from tenants where id = p_tenant and status in ('trial','active','suspended')) then
    raise exception 'not found' using errcode = 'P0002';
  end if;
  insert into support_access_requests (tenant_id, requested_by, ticket_ref, reason, scope, duration_minutes)
  values (p_tenant, app.current_user_id(), p_ticket, p_reason, p_scope, p_minutes) returning id into r;
  insert into notifications (tenant_id, user_id, kind, channel)
  select p_tenant, m.user_id, 'support_access_request', 'in_app' from clinic_memberships m
   where m.tenant_id = p_tenant and m.role = 'clinic_manager' and m.status = 'active';
  insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, result, metadata)
  values (p_tenant, app.current_user_id(), 'platform_support', 'support.request', 'support_access', r, 'success',
          jsonb_build_object('scope', p_scope, 'ticket', p_ticket, 'minutes', p_minutes));
  return r;
end $$;

create or replace function app.support_my_requests() returns table (
  id uuid, tenant_id uuid, tenant_name text, ticket_ref text, scope text, duration_minutes integer, status text,
  expires_at timestamptz, active boolean, created_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform(null);
  return query select s.id, s.tenant_id, t.name, s.ticket_ref, s.scope, s.duration_minutes, s.status, s.expires_at,
                      (s.status = 'approved' and s.expires_at > now()), s.created_at
                 from support_access_requests s join tenants t on t.id = s.tenant_id
                where s.requested_by = app.current_user_id() order by s.created_at desc limit 100;
end $$;

-- The read itself: only with an approved, unexpired grant for that tenant and scope; every read is audited
-- in the clinic's own audit log (which the clinic manager can see).
create or replace function app.support_check(p_tenant uuid, p_scope text) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare g uuid; begin
  perform app.require_platform(null);
  select id into g from support_access_requests
   where tenant_id = p_tenant and requested_by = app.current_user_id() and scope = p_scope
     and status = 'approved' and expires_at > now() order by expires_at desc limit 1;
  insert into audit_records (tenant_id, actor_user_id, actor_role, action, resource_type, resource_id, result, reason)
  values (p_tenant, app.current_user_id(), 'platform_support', 'support.read.' || p_scope, 'support_access', g,
          case when g is null then 'denied' else 'success' end, case when g is null then 'NO_ACTIVE_GRANT' end);
  return g;
end $$;

create or replace function app.support_read_settings(p_tenant uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  if app.support_check(p_tenant, 'settings') is null then return null; end if;
  return (select to_jsonb(s) - 'tenant_id' - 'updated_by' from clinic_settings s where s.tenant_id = p_tenant);
end $$;

create or replace function app.support_read_members(p_tenant uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  if app.support_check(p_tenant, 'members') is null then return null; end if;
  -- Staff only, phones masked; patients appear only as a count.
  return jsonb_build_object(
    'staff', (select coalesce(jsonb_agg(jsonb_build_object('role', m.role, 'status', m.status, 'joinedAt', m.created_at,
                 'phone', left(u.phone_e164, 6) || '****' || right(u.phone_e164, 2)) order by m.role), '[]')
                from clinic_memberships m join users u on u.id = m.user_id
               where m.tenant_id = p_tenant and m.role <> 'patient'),
    'patients', (select count(*) from clinic_memberships where tenant_id = p_tenant and role = 'patient'));
end $$;

create or replace function app.support_read_schedule(p_tenant uuid) returns jsonb
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  if app.support_check(p_tenant, 'schedule') is null then return null; end if;
  -- Times and states for the next 7 days; no patient identity, no fees.
  return (select coalesce(jsonb_agg(jsonb_build_object('start', lower(a.period), 'end', upper(a.period), 'status', a.status,
            'mode', a.mode, 'therapist', a.therapist_membership_id) order by lower(a.period)), '[]')
            from appointments a where a.tenant_id = p_tenant
             and lower(a.period) between now() - interval '1 day' and now() + interval '7 days');
end $$;
grant execute on function app.support_request(uuid, text, text, text, int), app.support_my_requests(),
  app.support_check(uuid, text), app.support_read_settings(uuid), app.support_read_members(uuid), app.support_read_schedule(uuid) to mindos_app;

-- ---------------------------------------------------------------------------
-- Data-subject requests (patient): export is served immediately and logged; deletion needs the clinic
-- manager's decision because clinical records have their own legal retention.
-- ---------------------------------------------------------------------------
create table data_subject_requests (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  membership_id   uuid not null references clinic_memberships(id),
  user_id         uuid not null references users(id),
  kind            text not null check (kind in ('export','deletion')),
  status          text not null default 'pending' check (status in ('pending','completed','rejected')),
  outcome         text check (outcome is null or outcome ~ '^[a-z_]{1,40}$'),
  decided_by      uuid,
  decided_at      timestamptz,
  created_at      timestamptz not null default now()
);
create unique index dsr_one_open_deletion on data_subject_requests (membership_id) where kind = 'deletion' and status = 'pending';
alter table data_subject_requests enable row level security;
alter table data_subject_requests force row level security;
create policy dsr_self on data_subject_requests for select using (tenant_id = app.current_tenant() and user_id = app.current_user_id());
create policy dsr_self_insert on data_subject_requests for insert
  with check (tenant_id = app.current_tenant() and user_id = app.current_user_id() and membership_id = app.current_membership());
create policy dsr_manager on data_subject_requests for all
  using (tenant_id = app.current_tenant() and app.current_role_is('clinic_manager'))
  with check (tenant_id = app.current_tenant() and app.current_role_is('clinic_manager'));
grant select, insert, update on data_subject_requests to mindos_app;

-- Account closure: the clinic relationship ends and identifying profile data is removed; clinical records stay
-- under their own retention (decided with legal counsel), and are no longer reachable by the patient.
create or replace function app.close_patient_account(p_request uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare r record; begin
  if not app.current_role_is('clinic_manager') then raise exception 'not allowed' using errcode = 'insufficient_privilege'; end if;
  select * into r from data_subject_requests where id = p_request and tenant_id = app.current_tenant() and kind = 'deletion' and status = 'pending' for update;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  update clinic_memberships set status = 'revoked' where id = r.membership_id and role = 'patient';
  update patient_profiles set first_name = null, last_name = null, birth_year = null where membership_id = r.membership_id;
  update appointments set status = 'cancelled', cancelled_by_role = 'clinic_manager'
   where patient_membership_id = r.membership_id and status in ('requested','pending_confirmation','confirmed') and lower(period) > now();
  update care_relationships set status = 'ended' where patient_membership_id = r.membership_id and status in ('requested','pending','active','paused');
  update auth_sessions set revoked_at = now(), revoke_reason = 'account_closed'
   where user_id = r.user_id and active_membership_id = r.membership_id and revoked_at is null;
  update data_subject_requests set status = 'completed', outcome = 'account_closed', decided_by = app.current_user_id(), decided_at = now()
   where id = p_request;
end $$;
grant execute on function app.close_patient_account(uuid) to mindos_app;

-- Retention policies: readable by the clinic manager; changed only within the bounds above.
alter table retention_policies enable row level security;
alter table retention_policies force row level security;
create policy retention_manager on retention_policies for all
  using (tenant_id = app.current_tenant() and app.current_role_is('clinic_manager'))
  with check (tenant_id = app.current_tenant() and app.current_role_is('clinic_manager'));
alter table retention_runs enable row level security;
alter table retention_runs force row level security;
create policy retention_runs_manager on retention_runs for select
  using (tenant_id = app.current_tenant() and app.current_role_is('clinic_manager'));
grant select, update on retention_policies to mindos_app;
grant select on retention_runs to mindos_app;

-- Clinic operations counts for the manager dashboard (tables the manager cannot read row by row).
create or replace function app.clinic_ops_counts() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  if not app.current_role_is('clinic_manager') then raise exception 'not allowed' using errcode = 'insufficient_privilege'; end if;
  return jsonb_build_object(
    'aiFailed7d', (select count(*) from ai_jobs where tenant_id = app.current_tenant() and status = 'failed' and created_at > now() - interval '7 days'),
    'aiQueued', (select count(*) from ai_jobs where tenant_id = app.current_tenant() and status in ('queued','running')),
    'openCrisisAlerts', (select count(*) from crisis_alerts where tenant_id = app.current_tenant() and status = 'open'
                           and created_at < now() - interval '24 hours'),
    'liveVoice', (select count(*) from voice_sessions where tenant_id = app.current_tenant() and status in ('waiting','connecting','active','interrupted')),
    'pendingDeletion', (select count(*) from data_subject_requests where tenant_id = app.current_tenant() and kind = 'deletion' and status = 'pending'),
    'pendingSupport', (select count(*) from support_access_requests where tenant_id = app.current_tenant() and status = 'pending')
  );
end $$;
grant execute on function app.clinic_ops_counts() to mindos_app;
