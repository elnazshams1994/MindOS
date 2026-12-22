-- Phase 10: background jobs can run in their own process(es).
-- Heartbeats let the platform see a stalled worker; singleton steps are serialized with advisory locks in code.

create table job_heartbeats (
  job             text primary key check (job ~ '^[a-z_]{2,40}$'),
  instance        text not null check (length(instance) <= 80),
  last_started_at timestamptz,
  last_ok_at      timestamptz,
  last_error_at   timestamptz,
  last_error_type text check (length(last_error_type) <= 80),
  interval_sec    integer not null check (interval_sec between 1 and 86400)
);
alter table job_heartbeats enable row level security;
alter table job_heartbeats force row level security;
-- No policies: only the definer functions below touch it.

create or replace function app.job_heartbeat(p_job text, p_instance text, p_phase text, p_interval int, p_error text default null)
returns void language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  if p_phase not in ('start', 'ok', 'error') then raise exception 'bad phase'; end if;
  insert into job_heartbeats as h (job, instance, last_started_at, last_ok_at, last_error_at, last_error_type, interval_sec)
  values (p_job, left(p_instance, 80),
          case when p_phase = 'start' then now() end,
          case when p_phase = 'ok' then now() end,
          case when p_phase = 'error' then now() end,
          case when p_phase = 'error' then left(p_error, 80) end, p_interval)
  on conflict (job) do update set
    instance        = excluded.instance,
    interval_sec    = excluded.interval_sec,
    last_started_at = coalesce(excluded.last_started_at, h.last_started_at),
    last_ok_at      = coalesce(excluded.last_ok_at, h.last_ok_at),
    last_error_at   = coalesce(excluded.last_error_at, h.last_error_at),
    last_error_type = case when p_phase = 'error' then excluded.last_error_type else h.last_error_type end;
end $$;

-- A job is stale when it has not succeeded for 3 intervals (at least 5 minutes).
create or replace function app.jobs_status()
returns table (job text, instance text, last_ok_at timestamptz, last_error_at timestamptz, last_error_type text, stale boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select h.job, h.instance, h.last_ok_at, h.last_error_at, h.last_error_type,
         coalesce(h.last_ok_at, 'epoch'::timestamptz) < now() - greatest(interval '5 minutes', make_interval(secs => h.interval_sec * 3))
    from job_heartbeats h order by h.job
$$;

revoke all on job_heartbeats from public;
grant execute on function app.job_heartbeat(text, text, text, int, text), app.jobs_status() to mindos_app;
