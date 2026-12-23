-- Phase 12: home pages of the platform panel. Counts, clinic names and times only: never clinical content, patients or money.
-- The owner sees growth and clinics to follow up; support sees its own requests and clinics with technical trouble.

create index if not exists support_access_requester_idx on support_access_requests (requested_by, created_at desc);

create or replace function app.platform_owner_dashboard() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as
$$ declare today date := (now() at time zone 'Asia/Tehran')::date; begin
  perform app.require_platform('platform_owner');
  return (
    with clinics as (
      select t.id, t.name, t.status, t.created_at,
             (select count(*) from clinic_memberships m where m.tenant_id = t.id and m.role = 'clinic_manager' and m.status = 'active') as managers,
             (select count(*) from clinic_memberships m where m.tenant_id = t.id and m.role = 'therapist' and m.status = 'active') as therapists,
             -- What the platform team does to a clinic is not activity of the clinic.
             (select a.occurred_at from audit_records a
               where a.tenant_id = t.id and coalesce(a.actor_role, '') not in ('platform_owner','platform_support','system')
               order by a.occurred_at desc limit 1) as last_activity
        from tenants t where t.status <> 'archived'),
    held as (
      select a.tenant_id, today - (lower(a.period) at time zone 'Asia/Tehran')::date as days_ago
        from appointments a
       where a.status = 'completed' and lower(a.period) > now() - interval '62 days' and lower(a.period) <= now()),
    follow_up as (
      select c.*, case
          when c.status = 'suspended' then 'suspended'
          when c.managers = 0 then 'no_manager'
          when c.therapists = 0 then 'no_therapist'
          when c.status = 'trial' and c.created_at < now() - interval '30 days' then 'trial_over_30d'
          when coalesce(c.last_activity, c.created_at) < now() - interval '14 days' then 'inactive_14d' end as reason
        from clinics c)
    select jsonb_build_object(
      'clinics', (select jsonb_build_object(
          'total', count(*), 'active', count(*) filter (where status = 'active'), 'trial', count(*) filter (where status = 'trial'),
          'suspended', count(*) filter (where status = 'suspended'), 'new30d', count(*) filter (where created_at > now() - interval '30 days'),
          'used7d', count(*) filter (where last_activity > now() - interval '7 days')) from clinics),
      'people', (select jsonb_build_object(
          'therapists', count(*) filter (where role = 'therapist' and status = 'active'),
          'patients', count(*) filter (where role = 'patient' and status in ('active','pending_consent')),
          'newPatients30d', count(*) filter (where role = 'patient' and status in ('active','pending_consent') and created_at > now() - interval '30 days'))
          from clinic_memberships),
      'sessions', jsonb_build_object(
          'last30d', (select count(*) from held where days_ago < 30),
          'prev30d', (select count(*) from held where days_ago between 30 and 59),
          -- Eight full 7-day blocks ending today, oldest first, so the last bar is never a half week.
          'weekly', (select jsonb_agg(jsonb_build_object('from', today - (w * 7 + 6), 'to', today - w * 7,
                        'count', (select count(*) from held where days_ago between w * 7 and w * 7 + 6)) order by w desc)
                       from generate_series(0, 7) w)),
      'followUp', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'reason', reason,
                        'since', case when reason = 'inactive_14d' then coalesce(last_activity, created_at) else created_at end)
                        order by created_at), '[]') from follow_up where reason is not null),
      'team', (select jsonb_build_object(
          'owners', count(*) filter (where s.role = 'platform_owner'), 'support', count(*) filter (where s.role = 'platform_support'),
          'withoutMfa', count(*) filter (where not exists (select 1 from platform_mfa m where m.user_id = s.user_id and m.confirmed_at is not null)))
          from platform_staff s where s.status = 'active'),
      'supportAccess', (select jsonb_build_object(
          'active', count(*) filter (where status = 'approved' and expires_at > now()),
          'pending', count(*) filter (where status = 'pending'),
          'last30d', count(*) filter (where created_at > now() - interval '30 days')) from support_access_requests)));
end $$;

create or replace function app.platform_support_dashboard() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as
$$ begin
  perform app.require_platform(null);
  return (
    with trouble as (
      select t.id, t.name, t.status,
             (select count(*) from notifications n where n.tenant_id = t.id and n.status = 'failed' and n.created_at > now() - interval '24 hours') as sms,
             (select count(*) from ai_jobs j where j.tenant_id = t.id and j.status = 'failed' and j.created_at > now() - interval '7 days') as ai,
             (select count(*) from security_alerts s where s.tenant_id = t.id and s.status = 'open') as alerts
        from tenants t where t.status <> 'archived')
    select jsonb_build_object(
      'mine', (select jsonb_build_object(
          'active', count(*) filter (where status = 'approved' and expires_at > now()),
          'pending', count(*) filter (where status = 'pending'),
          'last30d', count(*) filter (where created_at > now() - interval '30 days'))
          from support_access_requests where requested_by = app.current_user_id()),
      'open', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'tenantId', s.tenant_id, 'tenantName', t.name, 'ticketRef', s.ticket_ref,
                  'scope', s.scope, 'active', s.status = 'approved', 'expiresAt', s.expires_at, 'createdAt', s.created_at)
                  order by s.status = 'approved' desc, s.expires_at, s.created_at), '[]')
                 from support_access_requests s join tenants t on t.id = s.tenant_id
                where s.requested_by = app.current_user_id()
                  and (s.status = 'pending' or (s.status = 'approved' and s.expires_at > now()))),
      'clinicCount', (select count(*) from trouble),
      'trouble', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'suspended', status = 'suspended',
                     'smsFailed24h', sms, 'aiFailed7d', ai, 'openAlerts', alerts) order by alerts desc, sms + ai desc, name), '[]')
                    from trouble where sms + ai + alerts > 0 or status = 'suspended')));
end $$;

revoke all on function app.platform_owner_dashboard(), app.platform_support_dashboard() from public;
grant execute on function app.platform_owner_dashboard(), app.platform_support_dashboard() to mindos_app;
