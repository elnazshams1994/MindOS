# ADR-0006 — Phase 6: clinic administration, platform owner, support access, retention

Status: accepted (MVP) · Date: 2026-12-15

## Context
The plan asks for:
- an 8-widget clinic manager dashboard with aggregates only (L1/L2);
- reports with PDF/XLSX export under the same RBAC, with a cache;
- a Platform Owner panel (provisioning, clinic manager creation, technical status) with no clinical access;
- a Support Access Grant flow: ticket → request → clinic manager approval → time-boxed, scoped grant → audit → automatic expiry;
- a Retention & Deletion Engine with separate policies for audio, transcript, AI draft, message, audit and backup;
- export and deletion of data at the patient's request.

## Decisions

### Clinic manager
- New permission `clinic.admin` (clinic_manager only) covers the dashboard, reports, support decisions, data requests and retention.
- The dashboard returns counts only. Clinical tables the manager cannot read row by row (AI jobs, crisis alerts, voice sessions) are counted by the definer function `app.clinic_ops_counts()`, which checks the caller's role.
- Crisis alerts appear only as a count of alerts still open after 24 hours. Details stay with the therapist.
- Reports: three fixed aggregate queries (appointments by therapist, payments by month, intake by month). There is no free-form query.
  - The range is at most one year.
  - The in-process cache holds results for 60 s per tenant and parameters. Permission is checked before the cache.
  - Every view and download is audited.
- XLSX is generated with exceljs (RTL sheet), on request, and never stored.
- PDF is the browser's print-to-PDF with a print stylesheet, which keeps Persian shaping correct without shipping fonts on the server. Server-side PDF can come later if needed.

### Platform staff
- Platform staff (`platform_staff`: platform_owner / platform_support) have no clinic membership, so RLS gives them nothing.
- Every cross-tenant action is a security-definer function that checks the caller first: `platform_tenants`, `platform_provision`, `platform_set_tenant_status`, `platform_health`.
- Only the owner can provision a clinic or change its status. Support staff can list clinics and request access.
- Technical status is counts and versions only.

### Support access
- Scopes are operational only: `settings`, `members` (staff only, phones masked, patients as a count) and `schedule` (times and states, no patient identity, no fees). There is no clinical scope.
- A grant belongs to the requester only and is read-only.
- Duration is 15 to 240 minutes; it starts when the manager approves and can be revoked at once.
- Every read, allowed or denied, is written to the clinic's own audit log, which the manager sees under "support access history".

### Retention
- Policies are stored per clinic and data type, with defaults created for every clinic by a trigger:
  - audio 90 days, transcript 730, AI draft 180, audit 2190, backup 35;
  - messages are kept.
- These defaults are proposals pending legal review (open decision #4).
- Database bounds: audit between 5 and 10 years; backup between 7 and 365 days, set by infrastructure and not editable in the UI.
- The engine runs hourly, plus once shortly after start.
  - **Audio:** encrypted objects are deleted from the store first (idempotent), then chunk rows are removed and the recording is marked `purged`.
  - **Transcript:** all versions are deleted; the transcript row remains as a tombstone (`purged_at`).
  - **AI draft and message:** the encrypted content is emptied; the row remains so threads and audit references stay consistent.
  - **Audit:** rows older than the policy are deleted.
- Append-only tables can lose rows only inside the retention definer functions. `app.forbid_mutation` allows DELETE only when `app.retention` is set **and** the current user is not the application role, so the app cannot unlock it by setting the variable itself (tested).
- The UI and API show purged items as "removed under the clinic's retention policy" and never try to decrypt them.

### Data-subject rights
- **Export:** generated on request as JSON with everything the patient can already see (account, profile, consents, appointments, payments, messages, homework, scores, shared goals and takeaways, private notes). It runs as the patient, so RLS limits it. The export is logged and never stored.
- **Deletion:** the patient submits a request (one pending at a time). The clinic manager approves or rejects it with a reason.
  - Approval closes the account in that clinic: membership revoked, profile names cleared, future appointments cancelled, care relationships ended, sessions revoked.
  - Clinical records stay under their own legal retention and are no longer reachable by the patient.

## Open
- Legal review of the retention defaults and of what "deletion" must cover for clinical records (Phase 7).
- Backup rotation must actually follow the `backup` policy in the infrastructure (Phase 7 restore test).
- Retention runs inside the API process; move it to the job runner with multiple instances.
- Adding platform staff and managing their 2FA is done in the database for now; it needs a hardened flow before production.
- Report cache is per process.
- Monthly reports use Gregorian months; a Jalali-month option is a follow-up.
