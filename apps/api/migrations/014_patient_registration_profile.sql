-- Sign-up completion: a newly registered patient fills in a short profile right after the required consents.
--   Required: name, birth year, occupation, education, marital status. Optional: gender, city, address, referrer.
-- (013 is used by the platform dashboard branch.)

alter table patient_profiles
  add column occupation     text check (occupation is null or length(occupation) <= 80),
  add column education      text check (education is null or education in
    ('below_diploma','diploma','associate','bachelor','master','doctorate','seminary','other')),
  add column marital_status text check (marital_status is null or marital_status in ('single','married','divorced','widowed')),
  add column gender         text check (gender is null or gender in ('female','male','other')),
  add column city           text check (city is null or length(city) <= 80),
  add column address        text check (address is null or length(address) <= 300),
  add column referrer       text check (referrer is null or length(referrer) <= 120);

-- Set on self-registration, cleared when the required fields are saved. Memberships that existed before this
-- migration stay false: a patient in the middle of treatment is not locked out of their sessions.
alter table clinic_memberships add column profile_pending boolean not null default false;

-- Account closure (006) must also remove the new identifying fields.
create or replace function app.close_patient_account(p_request uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as
$$ declare r record; begin
  if not app.current_role_is('clinic_manager') then raise exception 'not allowed' using errcode = 'insufficient_privilege'; end if;
  select * into r from data_subject_requests where id = p_request and tenant_id = app.current_tenant() and kind = 'deletion' and status = 'pending' for update;
  if not found then raise exception 'not found' using errcode = 'P0002'; end if;
  update clinic_memberships set status = 'revoked' where id = r.membership_id and role = 'patient';
  update patient_profiles set first_name = null, last_name = null, birth_year = null, occupation = null, education = null,
         marital_status = null, gender = null, city = null, address = null, referrer = null
   where membership_id = r.membership_id;
  update appointments set status = 'cancelled', cancelled_by_role = 'clinic_manager'
   where patient_membership_id = r.membership_id and status in ('requested','pending_confirmation','confirmed') and lower(period) > now();
  update care_relationships set status = 'ended' where patient_membership_id = r.membership_id and status in ('requested','pending','active','paused');
  update auth_sessions set revoked_at = now(), revoke_reason = 'account_closed'
   where user_id = r.user_id and active_membership_id = r.membership_id and revoked_at is null;
  update data_subject_requests set status = 'completed', outcome = 'account_closed', decided_by = app.current_user_id(), decided_at = now()
   where id = p_request;
end $$;
