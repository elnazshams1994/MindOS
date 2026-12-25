-- Reception and cash desk: walk-in patients, cash / card-terminal receipts, and one cash register per person per day.
-- (014 is used by the patient registration profile branch.)

-- ---------------------------------------------------------------------------
-- 1. Walk-in patients: the desk creates the membership; the patient still gives the consents at their own first sign-in.
-- ---------------------------------------------------------------------------
alter table clinic_memberships drop constraint clinic_memberships_joined_via_check;
alter table clinic_memberships add constraint clinic_memberships_joined_via_check
  check (joined_via in ('self_registration','invitation','platform_provisioning','reception'));

-- ---------------------------------------------------------------------------
-- 2. Cash registers. The totals are frozen at closing; a closed register never changes.
-- ---------------------------------------------------------------------------
create table cash_registers (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             uuid not null references tenants(id),
  owner_membership_id   uuid not null references clinic_memberships(id),
  business_date         date not null,
  opening_float_rials   bigint not null default 0 check (opening_float_rials >= 0),
  opened_at             timestamptz not null default now(),
  closed_at             timestamptz,
  closed_by             uuid references users(id),
  expected_cash_rials   bigint,
  expected_card_rials   bigint,
  counted_cash_rials    bigint check (counted_cash_rials >= 0),
  counted_card_rials    bigint check (counted_card_rials >= 0),
  note                  text check (note is null or length(note) <= 300),
  version               integer not null default 1,
  updated_at            timestamptz not null default now(),
  sensitivity_level     smallint not null default 2 check (sensitivity_level = 2),
  check ((closed_at is null) = (closed_by is null) and (closed_at is null) = (expected_cash_rials is null)
     and (closed_at is null) = (expected_card_rials is null) and (closed_at is null) = (counted_cash_rials is null)
     and (closed_at is null) = (counted_card_rials is null))
);
create unique index cash_registers_one_open on cash_registers (owner_membership_id) where closed_at is null;
create index cash_registers_day_idx on cash_registers (tenant_id, business_date);
create trigger cash_registers_touch before update on cash_registers for each row execute function app.touch_updated();

create or replace function app.forbid_closed_register_change() returns trigger language plpgsql as
$$ begin
  if old.closed_at is not null then
    raise exception 'a closed cash register cannot be changed' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger cash_registers_closed before update on cash_registers for each row execute function app.forbid_closed_register_change();

alter table cash_registers enable row level security;
alter table cash_registers force row level security;
create policy cash_registers_tenant on cash_registers for all
  using (tenant_id = app.current_tenant()) with check (tenant_id = app.current_tenant());
grant select, insert, update on cash_registers to mindos_app;

-- ---------------------------------------------------------------------------
-- 3. Desk receipts live in `payments`, next to online ones, so reports and refunds cover both.
-- ---------------------------------------------------------------------------
alter table payments drop constraint payments_status_check;
alter table payments add constraint payments_status_check check (status in ('initiated','paid','failed','cancelled','refunded','voided'));
alter table payments
  add column register_id        uuid references cash_registers(id),
  -- Set when the money was handed back in cash out of a register.
  add column refund_register_id uuid references cash_registers(id),
  -- A wrong entry is voided, never deleted.
  add column voided_at          timestamptz,
  add column voided_by          uuid references users(id),
  add column void_reason        text check (void_reason is null or length(void_reason) between 1 and 200),
  add constraint payments_desk_register check ((provider in ('cash','card_terminal')) = (register_id is not null)),
  add constraint payments_void_consistent check (
    (status = 'voided') = (voided_at is not null) and (voided_at is null) = (voided_by is null) and (voided_at is null) = (void_reason is null)),
  add constraint payments_refund_register check (refund_register_id is null or status = 'refunded');
-- One settled online payment per appointment; at the desk an amount may be split (part cash, part card).
drop index payments_one_paid_per_appointment;
create unique index payments_one_paid_per_appointment on payments (appointment_id)
  where status = 'paid' and not duplicate and register_id is null;
create index payments_register_idx on payments (register_id) where register_id is not null;
create index payments_refund_register_idx on payments (refund_register_id) where refund_register_id is not null;
create index payments_appointment_idx on payments (appointment_id);

grant execute on all functions in schema app to mindos_app;
