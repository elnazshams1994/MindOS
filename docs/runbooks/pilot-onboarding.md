# Pilot onboarding — Nik Andishan (draft)

## Before day one
1. All manual release gates ticked, including the real SMS and payment adapters on staging.
2. Platform owner creates the clinic in the platform panel (status **trial**) with the manager's mobile number.
3. Manager logs in, fills in the clinic settings (cancellation window, payment mode, the clinic's merchant id) and the retention periods agreed with legal counsel.
4. Manager invites reception and therapists. Each therapist completes their profile and working hours, and becomes visible.
5. Recording / STT / AI stay **off**. They are switched on per clinic only after legal and clinical approval, recorded with references in the platform panel (plan §5, Phase 7).

## Training (one session per role, with synthetic data on staging)
- **Manager:** dashboard, reports, staff, refunds, privacy tab (support requests, patient data requests, retention, feature kill switch).
- **Reception:** schedule (list and calendar), booking, rescheduling, patient search, check-in.
- **Therapists:** working hours and days off, cases, notes, summaries, homework, messages, crisis alerts, voice sessions.
- **Patients:** a one-page guide covering login, consents, booking, messages, the emergency notice, and downloading their data.

## Limited pilot
- Start with a small number of therapists and patients. Grow weekly if there are no critical alerts.
- Watch daily: security alerts, backup status, SMS failures, error rate (platform technical status).
- Weekly review with the clinic manager. A list of issues feeds the next release (through the release gate).
- Data migration from an existing system: only if one exists. It must be planned separately (mapping, consent of patients, dry run on staging).
