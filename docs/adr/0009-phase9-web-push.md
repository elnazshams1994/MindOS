# ADR-0009 — Phase 9: Web Push notifications with SMS fallback

Status: accepted · Date: 2026-12-20

## Context
The plan calls for push notifications with an SMS fallback, mainly because iPhones receive web push only from an app added to the home screen. Notification texts must stay neutral (Cross-cutting §5).

## Decisions

### No third-party library
- Message encryption follows RFC 8291 (aes128gcm). It is verified against the RFC's Appendix A test vector and an independent browser-side decryption.
- Sender identification is VAPID (RFC 8292, ES256). The signature is verified with the public key in the tests.
- Only Node's built-in crypto is used. Keys: `npx tsx scripts/vapid-keys.ts` → `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`. Push is optional: without keys it is off, and SMS works as before.

### Privacy
- Push services (Google FCM, Mozilla, Apple, Microsoft) are external. They relay only ciphertext, and what is inside is neutral anyway: «یک پیام تازه دارید», «یادآوری: نوبتی پیش رو دارید». There is no clinic name, time, person or clinical content, because lock screens are visible to others. The payload carries a same-origin path only, and the service worker opens nothing else.
- A patient who revoked the reminders consent gets no push, as with SMS.

### SSRF protection
- The push endpoint comes from the browser, so the server posts only to https endpoints of the vendors' push services.
- `PUSH_ALLOWED_HOSTS` exists for tests and staging; production refuses it.

### Subscriptions
- A subscription belongs to one user and one login session (device).
- Signing out, session expiry or an incident revoke of sessions stops pushes to that device: the worker joins on live sessions and closes the subscription.
- A new login on the same browser takes over its endpoint.
- Answers 404/410 (and 400/403/413) from the push service close the subscription; 10 failures in a row also close it.

### Delivery, as a worker step that runs before SMS
- **In-app notifications** are pushed to the user's live devices, retried up to 3 times.
- **Reminder-type SMS** (appointment reminder or confirmation, voice session ready, waiting-list slot): a delivered push replaces the SMS. If the push fails, or the user has no device, the SMS is sent in the same tick. That is the fallback.
- **Crisis alerts** are pushed with high urgency and always also sent by SMS. A safety duty never depends on one channel.
- **SMS waiting.** SMS waits for push only for users with a live device subscription, and never more than 5 minutes, even if the push step is broken. Users without a device are settled at once, so a backlog never delays users who have one.

### App
- `public/push-sw.js` is imported by the generated service worker.
- On the profile screen (patient and therapist), «اعلان روی این دستگاه» offers enable, test and disable, with clear states: iPhone not added to the home screen, unsupported browser, permission blocked, push not configured. Each state says that important reminders arrive by SMS.
- Signing out also unsubscribes the browser.

## Not done / open
- Not yet tested with real push services and devices, because the embedded browser blocks notifications. On staging: Android Chrome, desktop Chrome/Firefox/Edge, and iPhone with the app on the home screen (manual gate).
- Reachability of push services from Iranian networks (FCM in particular) must be measured in the field. That is why reminder-type notifications fall back to SMS.
- Reception and clinic-manager screens have no push card yet. Their notifications stay in-app.
