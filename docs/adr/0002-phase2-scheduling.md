# ADR-0002 — Phase 2: scheduling, care relationships, payment

Status: Accepted (Phase 2) · Date: 2026-12-15

## Decisions
1. **No double booking is enforced by PostgreSQL** (`EXCLUDE USING gist` on therapist and on patient over
   `tstzrange`, for active statuses). Application checks exist too, but a race always ends in a clean 409.
2. **Slots are computed, not stored**: weekly availability rules (clinic local time) − time off − active
   appointments (± buffer), within lead time and booking horizon. A booking must match a computed slot exactly.
3. **Care relationship gates everything**: selecting a therapist opens a `pending` relationship plus an
   initial appointment; the therapist accepts (→ `active`, therapy case opened) or declines. Follow-ups,
   desk bookings and (later) all clinical access require an `active` relationship.
4. **Confirmation rule**: an appointment is confirmed when the care relationship is active and payment is
   `not_required` or `paid`. Unpaid holds expire after `payment_hold_minutes` and free the slot.
5. **Therapy request stores structured answers only** (support areas, mode). Free-text reasons are L3 and wait
   for field-level encryption (Phase 3). Reception and the clinic manager never see support areas.
6. **Matching is rule-based** (support-area overlap, mode, visibility, availability). The ranked list is a
   suggestion; any eligible therapist can be chosen.
7. **Payment**: adapter interface to the clinic's own gateway; only a mock gateway exists (open decision #8).
   Callbacks are untrusted — results come only from server-to-server verification of the stored amount;
   callbacks are idempotent. Desk bookings are paid at the clinic (no online hold).
8. **Notifications**: queued with ids only; texts rendered at send time, never with clinical content. SMS
   requires the `reminders_notifications` consent. Reminders at 24h and 2h before; dropped on cancellation.
9. **Background work runs in-process** (15 s tick, `FOR UPDATE SKIP LOCKED`). Moves to a real queue with
   STT/AI jobs in Phase 5.

## Known gaps
- Real payment gateway adapter and refunds (manual by the clinic for now).
- Week/day calendar views are lists; drag-and-drop rescheduling is not built.
- No patient-facing reschedule button in the UI yet (API exists).
