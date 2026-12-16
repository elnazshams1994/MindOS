# Backup and restore

## What is backed up
| Data | How | Where |
|---|---|---|
| Whole database | `scripts/backup.ts full`: pg_dump custom format, AES-256-GCM with `BACKUP_KEY`. Plus continuous WAL archiving in the database platform for point-in-time recovery | Off the database host (second site) |
| One clinic | `scripts/backup.ts tenant <slug>`: logical, consistent snapshot of every row of the clinic, same encryption | Same |
| Recordings (encrypted chunks) | MinIO bucket versioning and replication to the second site | MinIO |
| Keys | Vault: its own snapshots (`vault operator raft snapshot save`), stored separately from data backups | Vault operators |

Sessions, refresh tokens, OTPs and idempotency keys are not backed up. A restore signs everyone out.

Encrypted fields stay encrypted inside the backup; their keys are wrapped by Vault. Restoring data therefore also needs the Vault key, which is kept apart from the backups. `BACKUP_KEY` is kept offline (two people, sealed), never on the database host.

Every run is recorded in `backup_runs`. A failed run, or no successful full backup in 26 hours, raises a critical alert.

## Restore test (monthly and before each release)
```
npx tsx --env-file=.env scripts/restore-test.ts <file.mbk>
```
The test:
1. creates a throwaway PostgreSQL cluster and runs the migrations;
2. restores the clinic;
3. compares every table's row count with the manifest;
4. decrypts one encrypted field with the configured key provider;
5. records the time and result.

The release gate runs it with `--with-restore`.

Measured in development (2026-12-16): a clinic of 221 rows restored and verified in 36.6 s, most of it creating the cluster and running migrations. A restore of production-size data must be measured on staging.

## RPO / RTO — proposal (open decision #7, to be agreed)
| | Proposal | Basis |
|---|---|---|
| RPO (data loss) | ≤ 15 minutes | WAL archiving every 5 min (`archive_timeout = 300`) + nightly full backup |
| RTO (time to service) | ≤ 4 hours for the whole platform; ≤ 1 hour for one clinic's data | full restore + WAL replay on standby hardware; tenant restore script |

Priority of services during recovery (plan §7): login → appointments → sessions → therapist access to records → voice → AI.

## Full restore (disaster)
1. Provision PostgreSQL 17 and Vault on the standby site; unseal Vault from its snapshot.
2. Decrypt the latest full backup with `BACKUP_KEY` and `pg_restore --clean --no-owner` into the new cluster. Then replay WAL to the target time.
3. Point MinIO to the replica bucket.
4. Start the API with the same `VAULT_TRANSIT_KEY`. Check `/api/v1/health` and the platform panel's technical status.
5. Run the restore test on the restored database; record the timings.

Not yet tested: the full-database path (pg_dump is not installed on the development machine), WAL replay, MinIO replication. All are on staging before the pilot.
