# ADR-0003 — Phase 3: clinical core

Status: Accepted (Phase 3) · Date: 2026-12-15

## Decisions
1. **Field-level envelope encryption for all L3 free text** (`src/lib/field-crypto.ts`): AES-256-GCM with a
   per-tenant data key (DEK). DEKs are stored only wrapped by a key-encryption key (KEK) that is never in the
   database. AAD = tenant + table.column + row id, so ciphertext cannot be moved between rows or tenants.
   Rotation retires the active key; old ciphertext stays readable. Dev/test use `MINDOS_KEK` from the
   environment; **staging/production refuse to start** until a Vault/KMS key provider exists (Phase 7).
2. **Clinical access is enforced twice.** The API checks that the caller is a party of the therapy case
   (`loadCase`; non-parties get an audited 404). The database enforces it again: every request binds its
   membership (`app.membership_id`), and RLS on every clinical table calls `app.case_party()`. Reception,
   managers and other therapists get zero rows even if route code is wrong. Writes need an active care
   relationship; reads remain after it ends (paused/ended).
3. **What the patient can see is decided by the database too**: clinical notes and summaries never;
   goals and therapy-memory items only when `visible_to_patient`; the clinical part of the memory can never be
   made visible (check constraint). Private notes are visible to the patient's own membership only — not to
   the therapist.
4. **Versioning**: notes and summaries keep append-only version tables (update/delete forbidden by trigger);
   note edits use optimistic concurrency (`expectedVersion`).
5. **Summary flow** Draft → Under review → Approved/Rejected, always by a person; an approved summary is
   locked. Therapy memory is created only on approval (clinical summary, therapist-only + optional patient
   takeaway, shared only if the therapist chooses).
6. **Progress scores (0–10) are stored as plain numbers** for charting; notes attached to them are encrypted.
   The rows are still L3 and protected by the same case-party RLS.
7. **Messaging**: one thread per case, no delete (trigger), no forwarding or groups. Text only for now.
8. **Crisis path (rule-based)**: Persian/English patterns after normalisation (Arabic letters, ZWNJ,
   diacritics). Deliberately sensitive. On a match: the patient immediately sees emergency numbers
   (123, 1480, 115, 110), a separate `crisis_alerts` row (categories only, never text) is raised through a
   narrow security-definer function, and the therapist gets an in-app alert plus an SMS without content.
   The crisis SMS does not depend on the reminders consent (safety duty to staff, no patient data).
9. **Every clinical read and write is audited** with the patient id and no content.

## Known gaps
- Message attachments (need ClamAV scanning + file-type allowlist + MinIO) — not built.
- Homework file submissions — same reason.
- Crisis rules need review by the clinic's clinical lead before the pilot; they are a safety net, not triage.
- Real-time delivery uses polling (15 s); push notifications later.
- Vault/KMS key provider and key-rotation runbook (Phase 7).
