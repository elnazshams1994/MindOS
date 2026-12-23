-- Phase 11: real payment gateway, settlement of lost callbacks, refund records, second factor and staff management for the platform.

-- ---------------------------------------------------------------------------
-- 1. Payment gateway: the clinic's own merchant id, encrypted with the tenant's field key (never returned to a client).
-- ---------------------------------------------------------------------------
alter table payment_configurations drop constraint payment_configurations_provider_check;
alter table payment_configurations add constraint payment_configurations_provider_check check (provider in ('mock', 'zarinpal'));
alter table payment_configurations add column merchant_enc bytea;

-- ---------------------------------------------------------------------------
-- 2. Settlement and refunds. MindOS never moves money back: the clinic refunds in its gateway panel or at the desk and records it here.
-- ---------------------------------------------------------------------------
alter table payments drop constraint payments_status_check;
alter table payments add constraint payments_status_check check (status in ('initiated','paid','failed','cancelled','refunded'));
alter table payments
  -- A second successful payment for the same appointment (two tabs): kept as paid, to be refunded.
  add column duplicate boolean not null default false,
  add column checked_at timestamptz,
  add column refund_decision text check (refund_decision in ('refunded','kept')),
  add column refund_ref text check (refund_ref is null or length(refund_ref) <= 80),
  add column refund_decided_at timestamptz,
  add column refund_decided_by uuid references users(id),
  add constraint payments_refund_consistent check (
    (refund_decision is null) = (refund_decided_at is null) and (status = 'refunded') = (refund_decision is not distinct from 'refunded'));
drop index payments_one_paid_per_appointment;
create unique index payments_one_paid_per_appointment on payments (appointment_id) where status = 'paid' and not duplicate;
create index payments_unsettled_idx on payments (created_at) where status in ('initiated','failed');

-- Payments whose callback may have been lost (browser closed, gateway down). Ids only; each is re-verified at most
-- every 5 minutes, for 2 hours.
create or replace function app.claim_unsettled_payments(p_provider text, p_limit int)
returns table (id uuid, tenant_id uuid)
language sql volatile security definer set search_path = public, pg_temp as
$$ update payments p set checked_at = now()
    where p.id in (select x.id from payments x
                    where x.provider = p_provider and x.authority is not null and x.status in ('initiated','failed')
                      and x.created_at between now() - interval '2 hours' and now() - interval '2 minutes'
                      and (x.checked_at is null or x.checked_at < now() - interval '5 minutes')
                    order by x.checked_at nulls first, x.created_at limit p_limit for update skip locked)
  returning p.id, p.tenant_id $$;
grant execute on function app.claim_unsettled_payments(text, int) to mindos_app;

-- ---------------------------------------------------------------------------
-- 3. Second factor (TOTP, RFC 6238) for platform staff. Bound to the login session, re-entered after 12 hours.
-- ---------------------------------------------------------------------------
alter table auth_sessions add column mfa_verified_at timestamptz;

create table platform_mfa (
  user_id       uuid primary key references users(id),
  secret_enc    bytea not null,            -- wrapped by the KEK (Vault in production)
  confirmed_at  timestamptz,               -- null until the first correct code
  last_step     bigint not null default 0, -- a code is accepted once
  failed        integer not null default 0,
  locked_until  timestamptz,
  created_at    timestamptz not null default now()
);
alter table platform_mfa enable row level security;
alter table platform_mfa force row level security;
create policy platform_mfa_own on platform_mfa for all
  using (user_id = app.current_user_id()) with check (user_id = app.current_user_id());
grant select, insert, update on platform_mfa to mindos_app;

-- ---------------------------------------------------------------------------
-- 4. Platform staff management (owner only). The first owner is created with scripts/platform-staff.ts.
-- ---------------------------------------------------------------------------
create or replace function app.platform_staff_list() returns table (
  id uuid, phone text, role text, status text, mfa boolean, is_self boolean, created_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform('platform_owner');
  return query select s.id, u.phone_e164, s.role, s.status, coalesce(m.confirmed_at is not null, false),
                      s.user_id = app.current_user_id(), s.created_at
                 from platform_staff s join users u on u.id = s.user_id left join platform_mfa m on m.user_id = s.user_id
                order by s.status, s.created_at;
end $$;

create or replace function app.platform_staff_audit(p_action text, p_staff uuid, p_role text) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform('platform_owner');
  insert into audit_records (actor_user_id, actor_role, action, resource_type, resource_id, result, metadata)
  values (app.current_user_id(), 'platform_owner', p_action, 'platform_staff', p_staff, 'success', jsonb_build_object('role', p_role));
  insert into security_events (severity, event_type, user_id, details)
  values ('high', replace(p_action, '.', '_'), app.current_user_id(), jsonb_build_object('staff', p_staff, 'role', p_role));
end $$;

create or replace function app.platform_staff_add(p_phone text, p_role text) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare u uuid; s uuid; begin
  perform app.require_platform('platform_owner');
  if p_role not in ('platform_owner','platform_support') then raise exception 'bad role' using errcode = '22023'; end if;
  insert into users (phone_e164) values (p_phone) on conflict (phone_e164) do nothing;
  select id into u from users where phone_e164 = p_phone;
  -- Platform staff hold no clinic membership (Ch8/Ch12).
  if exists (select 1 from clinic_memberships where user_id = u and status <> 'revoked') then
    raise exception 'clinic member' using errcode = '23505';
  end if;
  insert into platform_staff (user_id, role) values (u, p_role)
    on conflict (user_id) do update set role = excluded.role, status = 'active' where platform_staff.status = 'revoked'
    returning id into s;
  if s is null then raise exception 'already staff' using errcode = '23505'; end if;
  perform app.platform_staff_audit('platform.staff.add', s, p_role);
  return s;
end $$;

-- Revoking or resetting also ends the person's sessions. Nobody can do it to themselves, so an owner always remains.
create or replace function app.platform_staff_change(p_staff uuid, p_action text) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare s platform_staff; begin
  perform app.require_platform('platform_owner');
  if p_action not in ('revoke','reset_mfa') then raise exception 'bad action' using errcode = '22023'; end if;
  -- Serialised, so two owners cannot revoke each other at the same moment.
  perform pg_advisory_xact_lock(hashtext('platform_staff_change'));
  perform app.require_platform('platform_owner');
  select * into s from platform_staff where id = p_staff and status = 'active' for update;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  if s.user_id = app.current_user_id() then raise exception 'self' using errcode = '42501'; end if;
  if p_action = 'revoke' then update platform_staff set status = 'revoked' where id = p_staff; end if;
  delete from platform_mfa where user_id = s.user_id;
  update auth_sessions set revoked_at = now(), revoke_reason = 'platform_staff_change' where user_id = s.user_id and revoked_at is null;
  perform app.platform_staff_audit('platform.staff.' || p_action, p_staff, s.role);
end $$;
revoke execute on function app.platform_staff_audit(text, uuid, text) from public;
grant execute on function app.platform_staff_list(), app.platform_staff_add(text, text), app.platform_staff_change(uuid, text) to mindos_app;
