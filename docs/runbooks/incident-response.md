# Incident response runbook (draft — to be approved and drilled before the pilot)

Owner: platform owner on call. Clinical escalation (crisis) is a separate policy (open decision #6).

## 1. Detect
- Platform panel → **Security alerts** (rules run every minute):
  - auth abuse;
  - token reuse;
  - repeated authorization failures;
  - cross-tenant probe;
  - unusual clinical access;
  - STT/AI and SMS failures;
  - backup failed or missing.
- API logs: the line `security alert rules matched` (warn) is the hook for paging. Monitoring must forward it to the on-call phone (manual gate).
- Reports from a clinic manager or a patient.

## 2. Classify (first 15 minutes)
| Severity | Examples | Response |
|---|---|---|
| Critical | refresh-token reuse, cross-tenant probe from a staff account, suspected data leak, backup missing | Contain now, inform the clinic manager within 1 hour |
| High | auth abuse from one address, clinical access spike | Investigate within 1 hour |
| Medium | SMS / AI failures, repeated denials | Same working day |

## 3. Contain (platform panel → Security alerts → Emergency action)
- **One account compromised:** sign out every session of that phone number. The account owner must log in again with OTP.
- **A clinic compromised:** sign out every session of the clinic. If needed, **suspend** the clinic (Clinics tab); suspension blocks every request of its users.
- **Recording / STT / AI misbehaving:** switch the feature off for the clinic (Clinics → Recording and AI). The clinic manager can do the same from the Privacy tab. Switching on again needs a new legal and clinical approval.
- **Support access misuse:** the clinic manager revokes the grant (Privacy tab → revoke now). Every read by support is in the clinic's audit log.
- **Key compromise:** rotate the Vault transit key (`vault write -f transit/keys/mindos-kek/rotate`). Data keys are re-wrapped on use; plan a re-wrap job before retiring the old version.

## 4. Investigate (database, read-only, through the JIT access path)
- `security_events`: what happened, by whom, from where (no content).
- `audit_records`: every read and write of clinical data, by actor and patient.
- `ai_audit_records`: model, version and sizes only.
- Correlation ID: in every API response header (`x-correlation-id`) and in the log lines of that request.

## 5. Recover
- Restore from the last good backup if data was altered (see `backup-and-restore.md`).
- Re-enable a suspended clinic only after the root cause is fixed.

## 6. Notify and record
- Inform the clinic manager; the clinic informs affected patients as required by law (legal adviser).
- Write the incident record: timeline, impact, actions, follow-ups. Keep it with the audit evidence.

## Drill (each quarter, and before the pilot)
1. On staging, raise a synthetic alert: six OTP rate-limit events from one IP, or a cross-tenant request by a test therapist.
2. Time to see the alert, decide, contain (revoke sessions), and acknowledge it.
3. Restore test of yesterday's backup (`scripts/restore-test.ts`).
4. Record the timings in the manual gate evidence.
