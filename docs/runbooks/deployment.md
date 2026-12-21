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
| Payment gateway | **Missing.** An adapter for the clinic's gateway (open decision #8) must be written (pilot blocker) |
| `JWT_SECRET`, `OTP_PEPPER`, `BACKUP_KEY` | Generated for this environment only, stored in the secret manager |

Web server headers: CSP with `img-src 'self' blob:` and `media-src 'self' blob:` (attachment previews and recording playback use in-memory blob URLs), HSTS, `frame-ancestors 'none'`.

Vault, MinIO and ClamAV must be internal hosts (private IP, `*.internal`, or listed in `INTERNAL_HOSTS`); a public host is refused at start-up.

## Before every release
```
node scripts/release-gate.mjs --with-restore --with-load
```
It must print `RELEASE GATE PASSED`, which also requires every item in `docs/release/manual-gates.md` to be ticked with evidence.

## Pipeline order (plan §7)
Build → type check → tests (security matrix, tenant isolation, consent) → secret scan → dependency audit → staging → restore test → manual approval → production. Keep the previous version ready for rollback; migrations are forward-only, so a rollback of code must stay compatible with the newer schema.
