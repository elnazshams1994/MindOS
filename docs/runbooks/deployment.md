# Deployment checklist (staging and production)

The API refuses to start in `staging` / `production` unless all of these are set (fail closed):

| Setting | Requirement |
|---|---|
| `KEY_PROVIDER=vault`, `VAULT_ADDR`, `VAULT_TOKEN`, `VAULT_TRANSIT_KEY` | Vault on the internal network. The token's policy allows only `transit/encrypt` and `transit/decrypt` on that key |
| `OBJECT_STORE=s3`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | MinIO on the internal network, versioning on, server-side encryption on |
| `TURN_URLS`, `TURN_SECRET` | coturn on 443/TLS (plan §10, Iranian network conditions) |
| `AI_ENGINE` | `none` or `selfhosted` with internal `STT_URL` / `LLM_URL` |
| `MALWARE_SCANNER=clamd`, `CLAMD_HOST`, `CLAMD_PORT` | ClamAV daemon on the internal network, signatures updated daily (freshclam). Uploads are refused while it is down |
| `RUN_JOBS` | `inline` (default): the API process also runs background jobs. With more than one API instance set `off` and run one or more `npm run worker` processes (same environment); singleton jobs are locked in the database. Watch the jobs list in platform health: a stale job means reminders, AI or retention have stopped |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (optional) | Web Push. Generate with `npx tsx scripts/vapid-keys.ts`; keep the private key in the secret manager. Changing keys invalidates every device subscription. Outbound HTTPS to the push services (fcm.googleapis.com, updates.push.services.mozilla.com, web.push.apple.com, *.notify.windows.com) must be allowed |
| SMS provider | **Missing.** An adapter for the chosen Iranian SMS provider must be written (pilot blocker) |
| `PAYMENT_PROVIDER=zarinpal` | Each clinic enters its own merchant id in the manager panel (Settings). `ZARINPAL_SANDBOX=on` is for staging and refused in production. If the clinic chooses another gateway (open decision #8), another adapter is needed. Outbound HTTPS to `payment.zarinpal.com` (`sandbox.zarinpal.com` on staging) must be allowed |
| `HOST`, `TRUST_PROXY` | `0.0.0.0` in a container, and the address of the reverse proxy. Without `TRUST_PROXY` every visitor shares one rate limit and the audit log shows the proxy's address |
| `JWT_SECRET`, `OTP_PEPPER`, `BACKUP_KEY` | Generated for this environment only, stored in the secret manager |

Web server headers: CSP with `img-src 'self' blob:` and `media-src 'self' blob:` (attachment previews and recording playback use in-memory blob URLs), HSTS, `frame-ancestors 'none'`.

Vault, MinIO and ClamAV must be internal hosts (private IP, `*.internal`, or listed in `INTERNAL_HOSTS`); a public host is refused at start-up.

## Single server with containers (`deploy/`)
These files have not been built or started yet: try them on staging first. They need Docker Compose 2.24 or newer.

**The API will not start in staging or production until the SMS adapter exists.** Everything else below can be prepared before that.

1. Copy `deploy/env.example` to `deploy/.env` and fill it in. Leave `VAULT_TOKEN` empty for now. Put `fullchain.pem` and `privkey.pem` in `deploy/tls/`.
   All commands below start with `docker compose -f deploy/docker-compose.yml --env-file deploy/.env`, written as `dc`.
2. Start the infrastructure: `dc up -d postgres vault minio clamav`.
3. Set up Vault once, inside its container (`dc exec -e VAULT_ADDR=http://127.0.0.1:8200 vault sh`):
   ```
   vault operator init          # store the unseal keys and root token offline, with different people
   vault operator unseal        # repeat until unsealed
   vault login                  # root token
   vault secrets enable transit
   vault write -f transit/keys/mindos-kek
   vault policy write mindos /vault/mindos-policy.hcl
   vault token create -policy=mindos -orphan -period=768h
   ```
   Put that last token in `VAULT_TOKEN`. It must be renewed within every period (`vault token renew`), otherwise nothing can be decrypted: schedule it. After a restart Vault is sealed and must be unsealed again.
4. Create the bucket named in `S3_BUCKET` with the MinIO client, with versioning on and, if the image has a KMS key, server-side encryption on.
5. `dc up -d --build`. Migrations run first; the API starts only when they succeed.
6. Add the first platform owner: `dc run --rm --build ops scripts/platform-staff.ts add-owner 09…`. They sign in with an SMS code and set up an authenticator app. Lost device: `reset-mfa 09…` in the same way, after confirming who is asking.
7. Schedule a daily backup: `dc run --rm ops scripts/backup.ts full /backups`, and copy it to another host. `deploy/backups` must be writable by uid 999.

coturn is not part of the compose file. Run it on its own host, or on the host network, listening on 443/TLS with `use-auth-secret` and the same secret as `TURN_SECRET`.

Run one `api` container: voice signalling connects the two parties inside one process. The number of workers can be raised (`--scale worker=2`).

## Before every release
```
node scripts/release-gate.mjs --with-restore --with-load
```
It must print `RELEASE GATE PASSED`, which also requires every item in `docs/release/manual-gates.md` to be ticked with evidence.

## Pipeline order (plan §7)
Build → type check → tests (security matrix, tenant isolation, consent) → secret scan → dependency audit → staging → restore test → manual approval → production. Keep the previous version ready for rollback; migrations are forward-only, so a rollback of code must stay compatible with the newer schema.
