# ADR-0008 — Phase 8: attachments, recording playback, patient reschedule, CI

Status: accepted · Date: 2026-12-20

## Context
Items deferred from earlier phases that need no outside decision:
- message and homework attachments (ADR-0003);
- playback of recordings for the therapist (ADR-0004);
- a patient-facing reschedule button (ADR-0001);
- a CI pipeline (ADR-0001).

## Decisions

### Attachments (messages and homework)
- **Allowlist by content.** The file type is decided from the file's own bytes: PDF, PNG, JPEG, WebP, or UTF-8 plain text. The name and the client's Content-Type are not trusted. HTML, SVG, Office documents, archives and executables are refused, and so is text that looks like markup. Maximum 10 MB; at most 10 files per homework.
- **Malware scan before storage.** In production the scanner is ClamAV (`clamd` INSTREAM over TCP on an internal host), and the API refuses to start without it. In development a scanner recognises only the EICAR test file.
  - If the scanner is unreachable, the upload is refused with 503. The system fails closed.
  - A detected file is refused with 422 and nothing is stored. A high-severity security event and a `malware_upload` alert are written.
- **Storage.** The file is encrypted (envelope AES-GCM, AAD bound to the attachment id) and stored in the object store (MinIO in production). The display name is encrypted in the database. The SHA-256 and the scanner name are kept.
- **Access.** Only the two parties of the case can read (RLS plus API). Each party can upload only as themselves. Reception, the manager and platform staff get 403.
- **Download.** Always served as a download (`attachment`), with `Content-Security-Policy: sandbox`, `nosniff` and `no-store`. In the app, files are fetched with the session token and kept in memory, never in the service-worker cache. Every download is audited.
- **Captions.** A message with a file is a normal message whose text is the caption (or the file name). A patient's caption goes through the crisis rules like any message.
- **Homework.**
  - The patient can add files while the homework is assigned or in progress. Adding a file moves it to in progress.
  - The therapist can add material at any time, unless the homework was cancelled.
- **Voice explanations** (added 2026-12-25). The therapist can record up to 5 minutes of audio next to the written instructions (MP4/AAC, or WebM/Ogg Opus in older browsers). It is stored like any attachment. Audio is refused in messages and from patients: it could not go through the crisis rules.
- **Retention.** Attachments follow the clinic's `message` retention policy. The object is deleted first (idempotent), then the row's name is emptied and `purged_at` is set.

### Recording playback
- Endpoint: `GET /recordings/:id/audio`. Only the therapist of the case, only complete recordings that have not been purged; limit 300 MB.
- Chunks are decrypted in memory and concatenated. Responses carry `no-store`. Every play is audited as `voice.recording.play`.
- Patients do not get recordings through this endpoint. They can request their data through the privacy flow.
- The player has no download button (`controlsList=nodownload`). This is a deterrent, not a control.

### Patient reschedule
- The appointments screen offers «تغییر زمان». The reschedule is atomic: the old appointment is cancelled with reason `rescheduled` only if the new slot is booked in the same transaction, and a settled payment moves to the new appointment.
- Inside the clinic's cancellation window the API refuses, and the app tells the patient to contact reception.

### CI
- `.github/workflows/ci.yml` runs `node scripts/release-gate.mjs --automated-only`: type checks, the test suite, the web build, the secret scan, the dependency audit and the production-config refusals.
- It never deploys. A release still needs the full gate (restore + load) and the manual gates. Not yet run, because the repository has no remote.

### Crisis rule fix
- The rule «نمی‌خوام زنده بمونم» now also matches the formal «نمی‌خواهم زنده بمانم / دیگر». The crisis rules still need review by the clinic's clinical lead before the pilot.

## Not done
- Recording playback for very long recordings is not streamed (memory use is up to the 300 MB limit).
- Web push notifications (iOS SMS fallback) are still not built.
- The web CSP must allow `blob:` for `img-src` and `media-src` when the production web server adds its CSP (deployment checklist).
