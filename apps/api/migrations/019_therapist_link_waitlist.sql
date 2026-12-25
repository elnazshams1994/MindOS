-- Therapist's own link and the reception desk's waiting list.
-- (017 and 018 are reserved by other branches.)

-- ---------------------------------------------------------------------------
-- 1. A short random code per therapist: /t/<code> is the page the therapist shares.
-- ---------------------------------------------------------------------------
alter table therapist_profiles
  add column link_code text not null default substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)
    check (link_code ~ '^[a-z0-9]{10}$');
create unique index therapist_profiles_link_code_idx on therapist_profiles (link_code);

-- The visitor has no clinic yet, so the lookup runs without tenant context. It returns only what the public page shows,
-- and only for a therapist the clinic manager has made visible.
create function app.find_therapist_by_link(p_code text)
returns table (membership_id uuid, clinic_slug text, clinic_name text, self_registration boolean, display_name text, title text,
               bio text, support_areas text[], session_modes text[], session_minutes integer, session_fee_rials bigint,
               accepting_new_patients boolean)
language sql stable security definer set search_path = public, pg_temp as
$$ select p.membership_id, t.slug, t.name, t.allow_patient_self_registration, p.display_name, p.title,
          p.bio, p.support_areas, p.session_modes, p.session_minutes, p.session_fee_rials, p.accepting_new_patients
     from therapist_profiles p
     join clinic_memberships m on m.id = p.membership_id and m.status = 'active'
     join tenants t on t.id = p.tenant_id and t.status in ('trial','active')
    where p.link_code = p_code and p.is_visible $$;
revoke all on function app.find_therapist_by_link(text) from public;
grant execute on function app.find_therapist_by_link(text) to mindos_app;

-- ---------------------------------------------------------------------------
-- 2. Waiting list: when the patient can come (empty = any time) and who added them. Scheduling data only, no free text.
-- ---------------------------------------------------------------------------
alter table waitlist_entries
  add column preferred_weekdays smallint[] not null default '{}' check (preferred_weekdays <@ array[0,1,2,3,4,5,6]::smallint[]),
  add column preferred_parts text[] not null default '{}' check (preferred_parts <@ array['morning','afternoon','evening']),
  add column preferred_mode text not null default 'any' check (preferred_mode in ('in_person','online','any')),
  add column source text not null default 'patient' check (source in ('patient','reception'));
create index waitlist_desk_idx on waitlist_entries (tenant_id, status, created_at);
