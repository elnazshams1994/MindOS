# Test server (synthetic data only)

`deploy/docker-compose.test.yml` runs MindOS in development mode on one server, so that screens and flows can be tried
before the SMS adapter exists. It is **not** staging and must never hold a real patient's data:

- every login code is `000000` (`DEV_FIXED_OTP`, refused in staging and production), so anyone who reaches the app can
  sign in as anyone; messages are written to a file instead of being sent;
- the payment gateway is a mock and AI output is synthetic;
- the field-encryption key is a local one (no Vault), and there are no backups.

By default the web port listens on `127.0.0.1` only and is opened through an SSH tunnel; browsers treat
`http://localhost` as a secure origin, so the microphone, the installable app and notifications can be tried too.

The `public` profile also serves it at `https://SERVER_IP` so that it can be tried on a phone. The owner chose this on
2026-12-23 for testing alone. Everyone who finds the address can sign in as anyone, including the clinic manager, so close
it when it is not needed and before any real data exists.

## Layout on the server
| Path | Content |
|---|---|
| `/opt/mindos/app` | the code (from `git archive`) |
| `/opt/mindos/test.env` | generated secrets, readable by root only |
| `/opt/mindos/data` | SMS outbox and encrypted files, owned by uid 1000 |

`dc` below is `docker compose -f /opt/mindos/app/deploy/docker-compose.test.yml --env-file /opt/mindos/test.env`.

## Everyday commands
```
dc up -d --build     # start or update; migrations and the synthetic clinic run first
dc ps                # status
dc logs --tail 50 api
dc stop public       # close public access (the tunnel keeps working)
mindos-code          # last messages, e.g. invitation links (deploy/test/last-codes.sh)
```

## Public access
In `/opt/mindos/test.env` set `PUBLIC_IP=SERVER_IP`, `WEB_ORIGIN=https://SERVER_IP` and `COMPOSE_PROFILES=public`, then
`dc up -d --build`. Voice calls then work only from that address: for voice through the tunnel, remove `WEB_ORIGIN` again.
The certificate, and so the address, is listed in public certificate logs. It lasts about six days and Caddy renews it; ports 80 and 443 must stay reachable from abroad.

## Addresses
`/` is the public landing page and the app starts at `/app` (also `/login`, `/appointments`, ...). A bare IP address cannot
have subdomains; nginx already serves the app at the root of any `app.` host name. Once the domain is active: point
`mind-os.ir` and `app.mind-os.ir` at the server, add both to `deploy/test/Caddyfile`, and set `WEB_ORIGIN` to the `app.` address.

## Opening it through the tunnel
```
ssh -i ~/.ssh/mindos_ed25519 -N -L 8080:127.0.0.1:8080 root@SERVER
```
Keep that window open and go to http://localhost:8080. Synthetic clinic manager: `09120000001`.

## Moving to staging
Use `deploy/docker-compose.yml` with a fresh database and fresh secrets (`docs/runbooks/deployment.md`). Nothing from the
test instance is carried over.
