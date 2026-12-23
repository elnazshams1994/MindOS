# ADR-0011 — Phase 11: payment gateway, refunds, platform second factor, deployment files

Status: accepted · Date: 2026-12-23

## Context
Open since earlier phases: no real payment gateway, no handling of lost callbacks or refunds, no second factor for platform staff (ADR-0010), and several API features without a screen. The SMS adapter was explicitly left out of this phase.

## Decisions

### Payment gateway
- **Zarinpal** is the first real adapter (`PAYMENT_PROVIDER=zarinpal`). Which gateway the clinic uses is still open (decision #8); the `PaymentGateway` interface allows another one without touching the booking code.
- Money goes straight to the clinic: each clinic enters its own merchant id. It is stored encrypted and is write-only; the panel shows only whether it is set.
- The callback is never trusted. A payment is confirmed only by the server's own verify call, made outside the database transaction.
- `ZARINPAL_SANDBOX=on` is refused in production.

### Lost callbacks
- If the patient pays and the browser never returns, the job worker asks the gateway about unsettled payments and settles them, before expired holds are released.
- A payment that arrives after its hold expired, or a second payment for the same appointment, is recorded and listed for a refund decision. It never revives an appointment.

### Refunds
- MindOS moves no money. The clinic returns the amount itself (gateway panel or in person), and the manager records the outcome: returned (with an optional reference) or not returnable. The decision is final and audited.

### Second factor for platform staff (decision #3)
- TOTP (RFC 6238, no extra library) on top of the SMS code. Every platform route except `/platform/me` needs it.
- A code works once. Five wrong codes lock for 15 minutes. A verified session lasts 12 hours. The secret is encrypted.
- Owners add and revoke colleagues and reset a lost authenticator in the panel. The first owner is added on the server with `scripts/platform-staff.ts`, which also resets an owner who lost their device.
- Clinic staff and patients keep SMS codes only.

### Screens for existing features
Week calendar with rescheduling for the desk, therapist days off, waitlist, clinical-note versions, in-app notifications, refunds, platform staff.

### Playback while downloading
- The therapist hears a recording as soon as its first part arrives (Media Source Extensions, WebM/Opus). The request still carries the session token and every play is still audited.
- When the browser's audio buffer is full, the player moves to the complete file at the same position once it has arrived. Until then playback can pause.
- Browsers or formats without support (Safari's MP4 recordings) wait for the complete file, as before.

### Deployment
- `deploy/`: container images, nginx (TLS, CSP, WebSocket proxy) and a single-server compose file. Only nginx publishes ports; the data network has no route outside.
- `tsx` is now a runtime dependency: the server runs the TypeScript sources directly, with no separate build step to drift from the tests.
- The API trusts `X-Forwarded-For` only from the addresses in `TRUST_PROXY`.

## Not done / open
- **SMS provider adapter.** Staging and production refuse to start without one.
- The Zarinpal adapter was tested against a local stand-in, not against Zarinpal itself.
- The container files have not been built or started: Docker was not available. The production dependency set was run directly.
- The report cache is per process; voice signalling needs a single API instance (all from earlier ADRs).
