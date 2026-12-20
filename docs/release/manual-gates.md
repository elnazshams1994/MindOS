# Release Gate — manual items (Ch12.59)

The release gate script (`node scripts/release-gate.mjs`) fails until every box below is ticked, with the
reference to the evidence (report, opinion, ticket) written after the item. Tick only with the evidence in hand.

## Security
- [ ] Independent penetration test done; no open critical/high finding. Evidence:
- [ ] Production secrets (JWT, OTP pepper, Vault token, S3 keys, BACKUP_KEY) generated for production only and stored in the secret manager. Evidence:

## Privacy and legal
- [ ] Privacy review by legal counsel (data flows, consent texts, retention defaults). Evidence:
- [ ] Consent texts and versions approved by legal and clinical advisers (open decision #5). Evidence:
- [ ] Retention periods per data type approved (open decision #4). Evidence:
- [ ] Crisis escalation policy: who responds, within what time, what action (open decision #6). Evidence:

## Operations
- [ ] RPO/RTO agreed (open decision #7) and a real restore of production-like data met them. Evidence:
- [ ] Incident response drill held with the runbook (docs/runbooks/incident-response.md). Evidence:
- [ ] Monitoring: security alerts and backup alerts reach an on-call person. Evidence:
- [ ] Web Push tested on staging with real devices (Android Chrome, desktop browsers, iPhone with the app on the home screen); SMS fallback observed when push is unavailable. Evidence:
- [ ] ClamAV on staging blocks the EICAR test file through the app, and its signatures update daily. Evidence:

## Pilot (Nik Andishan)
- [ ] Real SMS provider and payment gateway adapters built and tested on staging (open decision #8). Evidence:
- [ ] Staff trained (manager, reception, therapists). Evidence:
- [ ] Recording / STT / AI stay OFF until legal and clinical approvals are recorded in the platform panel. Evidence:
