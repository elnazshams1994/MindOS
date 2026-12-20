-- Phase 8: file attachments on therapy messages and homework.
-- Files are L3: type-checked from their bytes, malware-scanned, then encrypted (envelope AES-GCM) into the
-- object store; metadata and the encrypted display name live here. Both parties of the case can read;
-- each party can add only as themselves. Rows are append-only; retention empties them (purged_at).

create table attachments (
  id                 uuid primary key,
  tenant_id          uuid not null references tenants(id),
  therapy_case_id    uuid not null references therapy_cases(id),
  message_id         uuid references messages(id),
  homework_id        uuid references homework(id),
  uploader_role      text not null check (uploader_role in ('patient','therapist')),
  uploaded_by        uuid not null references clinic_memberships(id),
  name_enc           bytea not null,
  mime_type          text not null check (mime_type in ('application/pdf','image/png','image/jpeg','image/webp','text/plain; charset=utf-8')),
  bytes              integer not null check (bytes between 1 and 10485760),
  sha256             bytea not null,
  object_key         text not null unique,
  scanner            text not null,
  created_at         timestamptz not null default now(),
  purged_at          timestamptz,
  sensitivity_level  smallint not null default 3 check (sensitivity_level = 3),
  check ((message_id is null) <> (homework_id is null))
);
create index attachments_message_idx on attachments (message_id) where message_id is not null;
create index attachments_homework_idx on attachments (homework_id) where homework_id is not null;
create index attachments_retention_idx on attachments (tenant_id, created_at) where purged_at is null;
create trigger attachments_no_delete before delete on attachments for each row execute function app.forbid_mutation();

alter table attachments enable row level security;
alter table attachments force row level security;
create policy attachments_read on attachments for select
  using (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) is not null);
create policy attachments_insert on attachments for insert
  with check (tenant_id = app.current_tenant() and app.case_party(therapy_case_id) = uploader_role
              and uploaded_by = app.current_membership());
grant select, insert on attachments to mindos_app;

-- A blocked upload: security event + alert, written even though the upload itself is refused.
create or replace function app.report_malware_upload(p_tenant uuid, p_user uuid, p_signature text, p_scanner text, p_correlation text)
returns void language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  insert into security_events (severity, event_type, user_id, tenant_id, correlation_id, details)
  values ('high', 'malware_upload_blocked', p_user, p_tenant, p_correlation,
          jsonb_build_object('signature', left(p_signature, 200), 'scanner', p_scanner));
  perform app.raise_alert('malware_upload', 'high', p_user::text, p_tenant, 1);
end $$;
grant execute on function app.report_malware_upload(uuid, uuid, text, text, text) to mindos_app;

-- Retention: attachments follow the clinic's 'message' policy. The worker deletes the encrypted object
-- first (idempotent), then this marks the row purged.
create or replace function app.retention_attachments_due(p_limit int) returns table (attachment_id uuid, object_key text)
language sql stable security definer set search_path = public, pg_temp as
$$ select a.id, a.object_key from attachments a
     join retention_policies p on p.tenant_id = a.tenant_id and p.data_type = 'message'
    where a.purged_at is null and p.retain_days is not null and a.created_at < now() - make_interval(days => p.retain_days)
    order by a.created_at limit p_limit $$;

create or replace function app.retention_purge_attachment(p_id uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare t uuid; begin
  update attachments set purged_at = now(), name_enc = '\x'::bytea where id = p_id and purged_at is null returning tenant_id into t;
  if t is not null then insert into retention_runs (tenant_id, data_type, purged) values (t, 'message', 1); end if;
end $$;
grant execute on function app.retention_attachments_due(int), app.retention_purge_attachment(uuid) to mindos_app;
