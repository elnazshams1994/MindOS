-- Phase 9: Web Push notifications with SMS fallback.
-- A subscription belongs to one user and one login session (device): signing out, or an incident
-- revoke of sessions, stops pushes to that device. Payloads are neutral texts; push services only
-- relay ciphertext (RFC 8291).

create table push_subscriptions (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references users(id),
  session_id       uuid not null references auth_sessions(id),
  endpoint         text not null check (endpoint ~ '^https://' and length(endpoint) <= 1000),
  p256dh           text not null check (length(p256dh) between 80 and 100),
  auth             text not null check (length(auth) between 16 and 32),
  created_at       timestamptz not null default now(),
  last_success_at  timestamptz,
  failures         smallint not null default 0,
  revoked_at       timestamptz,
  revoke_reason    text check (revoke_reason is null or revoke_reason in ('user','gone','session_ended','failures'))
);
-- One live subscription per browser endpoint; a new login on the same device takes it over.
create unique index push_subscriptions_endpoint_live on push_subscriptions (endpoint) where revoked_at is null;
create index push_subscriptions_user_idx on push_subscriptions (user_id) where revoked_at is null;

alter table push_subscriptions enable row level security;
alter table push_subscriptions force row level security;
create policy push_subscriptions_owner on push_subscriptions for all
  using (user_id = app.current_user_id()) with check (user_id = app.current_user_id());
grant select, insert, update on push_subscriptions to mindos_app;

-- Push state of each notification. in_app rows get a push when the user has a working subscription;
-- SMS rows of fallback kinds are replaced by a push when one is delivered, otherwise sent as SMS.
alter table notifications add column push_status text not null default 'none'
  check (push_status in ('none','pending','sent','failed'));
alter table notifications add column push_attempts smallint not null default 0;
create index notifications_push_due_idx on notifications (created_at) where push_status = 'pending';

-- New in-app notifications are queued for push; SMS of push-preferred kinds too.
create or replace function app.notification_push_default() returns trigger language plpgsql as
$$ begin
  if new.channel = 'in_app' or new.kind in ('appointment_reminder','appointment_confirmed','voice_session_ready','waitlist_slot_open','crisis_alert') then
    new.push_status := 'pending';
  end if;
  return new;
end $$;
create trigger notifications_push_default before insert on notifications for each row execute function app.notification_push_default();

-- Worker: due pushes across tenants, with the user's live subscriptions (session still valid).
-- SMS rows are pushed only once due (send_after), so a reminder is not pushed early.
create or replace function app.claim_due_pushes(p_limit int)
returns table (notification_id uuid, tenant_id uuid, user_id uuid, kind text, channel text, attempts smallint, subscriptions jsonb)
language sql volatile security definer set search_path = public, pg_temp as
$$ with live as (
     select distinct s.user_id from push_subscriptions s join auth_sessions a on a.id = s.session_id
      where s.revoked_at is null and a.revoked_at is null and a.absolute_expires_at > now()),
   -- users without a live device: nothing to push, the row is settled at once
   settled as (
     update notifications n set push_status = 'none'
      where n.push_status = 'pending' and n.send_after <= now() and not exists (select 1 from live where live.user_id = n.user_id)),
   due as (
     select n.id from notifications n
      where n.push_status = 'pending' and n.send_after <= now() and n.created_at > now() - interval '2 days'
        and (n.channel = 'in_app' or n.status = 'pending')
        and exists (select 1 from live where live.user_id = n.user_id)
      order by n.send_after limit p_limit for update skip locked)
   update notifications n set push_attempts = push_attempts + 1
     from due where n.id = due.id
   returning n.id, n.tenant_id, n.user_id, n.kind, n.channel, n.push_attempts,
     coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth))
                 from push_subscriptions s join auth_sessions a on a.id = s.session_id
                where s.user_id = n.user_id and s.revoked_at is null
                  and a.revoked_at is null and a.absolute_expires_at > now()), '[]'::jsonb) $$;

-- Delivery result, per notification and per subscription.
create or replace function app.push_result(p_notification uuid, p_status text, p_sent uuid[], p_gone uuid[], p_failed uuid[])
returns void language plpgsql volatile security definer set search_path = public, pg_temp as
$$ begin
  update notifications set push_status = p_status where id = p_notification;
  update push_subscriptions set last_success_at = now(), failures = 0 where id = any(p_sent);
  update push_subscriptions set revoked_at = now(), revoke_reason = 'gone' where id = any(p_gone) and revoked_at is null;
  update push_subscriptions set failures = failures + 1 where id = any(p_failed);
  update push_subscriptions set revoked_at = now(), revoke_reason = 'failures' where id = any(p_failed) and failures >= 10 and revoked_at is null;
end $$;

-- Subscriptions of ended sessions are closed (sign-out, expiry, incident revoke).
create or replace function app.close_push_for_ended_sessions() returns integer
language sql volatile security definer set search_path = public, pg_temp as
$$ with x as (
     update push_subscriptions s set revoked_at = now(), revoke_reason = 'session_ended'
       from auth_sessions a
      where a.id = s.session_id and s.revoked_at is null and (a.revoked_at is not null or a.absolute_expires_at <= now())
     returning s.id)
   select count(*)::int from x $$;

-- Subscribe this device for the signed-in user and session; any earlier owner of the endpoint is replaced.
create or replace function app.push_subscribe(p_session uuid, p_endpoint text, p_p256dh text, p_auth text) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare u uuid := app.current_user_id(); sid uuid; begin
  if u is null or not exists (select 1 from auth_sessions a where a.id = p_session and a.user_id = u and a.revoked_at is null) then
    raise exception 'session not valid' using errcode = '42501';
  end if;
  update push_subscriptions set revoked_at = now(), revoke_reason = 'user' where endpoint = p_endpoint and revoked_at is null;
  insert into push_subscriptions (user_id, session_id, endpoint, p256dh, auth) values (u, p_session, p_endpoint, p_p256dh, p_auth) returning id into sid;
  return sid;
end $$;

-- SMS waits while its push is being tried (the push step runs first in every worker tick).
create or replace function app.claim_due_notifications(p_limit int)
returns table (id uuid, tenant_id uuid, user_id uuid)
language sql volatile security definer set search_path = public, pg_temp as
$$ update notifications n set attempts = attempts + 1
     where n.id in (select id from notifications
                     where status = 'pending' and channel = 'sms' and send_after <= now()
                       -- waits only for users with a live device subscription, and never more than 5 minutes
                       and (push_status <> 'pending' or send_after < now() - interval '5 minutes'
                            or not exists (select 1 from push_subscriptions s join auth_sessions a on a.id = s.session_id
                                            where s.user_id = notifications.user_id and s.revoked_at is null
                                              and a.revoked_at is null and a.absolute_expires_at > now()))
                     order by send_after limit p_limit for update skip locked)
   returning n.id, n.tenant_id, n.user_id $$;

grant execute on function app.push_subscribe(uuid, text, text, text) to mindos_app;
grant execute on function app.claim_due_pushes(int), app.push_result(uuid, text, uuid[], uuid[], uuid[]), app.close_push_for_ended_sessions() to mindos_app;
