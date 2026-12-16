# ADR-0007 — Phase 7: hardening and pilot readiness

Status: accepted (engineering part) · Date: 2026-12-16

## Context
The plan's Phase 7 covers:
- an independent pen-test and a privacy review;
- a load test (case < 2 s, search < 1 s);
- a real restore test and RPO/RTO;
- an incident response drill;
- the Ch12.59 release gate;
- Nik Andishan onboarding;
- recording/STT/AI only after legal and clinical approval.

Several of these are done by people (pen-testers, counsel, clinic staff). This phase builds what software can provide and makes the human items explicit and blocking.

## Decisions

### Production cannot start on development components
- Production refuses to start without:
  - Vault Transit for field-encryption keys;
  - an S3-compatible store (MinIO) for recordings;
  - TURN;
  - a real SMS provider;
  - a real payment gateway.
- Vault and MinIO must be on internal hosts.
- Vault provider: wraps and unwraps data keys through `transit/encrypt` and `transit/decrypt`; the KEK never leaves Vault. Errors never echo Vault's response.
- S3 store: SigV4 implemented in-house, verified against AWS's published test vector. PUT uses `If-None-Match: *` (chunks are immutable); DELETE is idempotent.
- The SMS and payment adapters are still missing: they depend on open decision #8 and the provider choice. Production therefore deliberately cannot start yet.

### Feature gate
- Recording, STT and AI can be switched on only with an active `feature_approvals` row (legal reference and approver, clinical reference and approver). A database trigger enforces this for every role, including admin.
- The platform owner records the approval and switches the feature on.
- The clinic manager can only switch features off. Switching off revokes the approval, so switching on again needs a new one.
- Flags that were on without an approval (development only) were switched off by the migration.

### Security alerts (Ch12.62)
- Rules run every worker tick:
  - auth abuse per IP;
  - refresh-token reuse;
  - repeated authorization failures;
  - cross-tenant probe;
  - unusual clinical access (≥ 40 different patients in an hour);
  - AI and SMS failures;
  - backup failed or missing.
- There is one open alert per rule and subject. Alerts hold ids and counts only, and platform staff acknowledge them.
- A case id that exists in another clinic is now logged as a `cross_tenant_attempt` security event. The prober still gets a plain 404.

### Incident actions
- The platform owner can:
  - revoke every session of a clinic, or of one account;
  - suspend a clinic;
  - switch features off.
- Every action is audited and written as a security event.

### Logging
- Request logs carry method, path and id only. Query strings could carry patient names or phone numbers from searches. Bodies are never logged.

### Backups
- **Tenant backup:** logical and per clinic, read in one consistent snapshot, gzip + AES-256-GCM with an offline `BACKUP_KEY`, with a manifest of row counts. It is tamper-evident (GCM): a wrong key or any flipped byte fails.
- **Full backup:** pg_dump through the same encryption, plus WAL archiving in the platform.
- **Restore test:**
  1. creates a throwaway cluster and runs the migrations;
  2. restores the clinic;
  3. checks the count of every table;
  4. decrypts an encrypted field with the configured key provider;
  5. measures the time;
  6. records the result.
- `backup_runs` feeds the alerts and the platform's technical status.

### Load test (`scripts/load-test.ts`)
- Synthetic data only, in a throwaway cluster, over real HTTP.
- First run (development laptop): 3,000 patients, 45,085 appointments, and one long case with 100 weeks of notes, summaries, scores and messages.

| Request | p95 |
|---|---|
| Open the long case, 1 at a time | 70 ms |
| Open the long case, 10 at once | 934 ms (target 2,000 ms) |
| Patient search, 1 at a time | 15 ms |
| Patient search, 10 at once | 119 ms (target 1,000 ms) |
| Manager dashboard | ~840 ms (no target; optimise later) |

- pg_trgm indexes were added for name search.

### Release gate (`scripts/release-gate.mjs`)
- Automated gates:
  - type checks and the web build;
  - the full test suite (security matrix, tenant isolation, consent);
  - secret scan of tracked files;
  - dependency audit;
  - production config refusals;
  - backup + restore test;
  - load test.
- Human gates: `docs/release/manual-gates.md` (pen-test, privacy and legal review, consent texts, retention, crisis escalation, RPO/RTO, drill, monitoring, SMS/payment adapters, training). The gate fails until each is ticked with evidence.

## Not done here (needs people or decisions)
- Independent penetration test and privacy/legal review.
- RPO/RTO agreement; the proposal is in `docs/runbooks/backup-and-restore.md`.
- Real SMS and payment adapters (decision #8).
- Full-database pg_dump path, WAL replay and MinIO replication, all tested on staging.
- Incident response drill.
- Staff training.
- The real pilot.
- Platform staff login still uses OTP only (open decision #3); add a second factor before production.
