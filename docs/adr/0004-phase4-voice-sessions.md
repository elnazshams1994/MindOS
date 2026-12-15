# ADR-0004 — Phase 4: online voice sessions and consented recording

Status: accepted (MVP) · Date: 2026-12-15

## Context
Sessions between a therapist and a client may take place online, voice only. The documents require:
- **Signaling authorization chain:** authentication → tenant → care relationship → appointment eligibility → allowed time.
- **Session lifecycle:** waiting room → connecting → active → ended → post-session, with reconnection, an *interrupted* state and a connection-quality indicator.
- **Recording:** off by default; needs consent from both sides; a visible indicator; stored encrypted; an incomplete file is never valid.
- **SMS fallback** where web push is unreliable (iOS).

## Decisions
1. **Peer-to-peer WebRTC (1:1), no SFU in the MVP.** A session always has exactly two parties, so the media goes browser to browser.
   - In production all media is relayed through **TURN**: `iceTransportPolicy: 'relay'`, with short-lived coturn REST credentials (HMAC). This hides the two parties' IP addresses from each other.
   - The server refuses to start without TURN outside development and test (fail closed).
   - In development there are no ICE servers at all; we do not fall back to a public STUN service.
2. **Signaling over a WebSocket at `/api/v1/voice/ws`.**
   - The access token arrives in the **first message**, never in the URL, because URLs end up in logs.
   - The Origin header is checked.
   - Messages are capped at 32 KB and 120 per 10 s. Content is relayed only to the other party of the same session and is never stored.
   - The authorization chain (`voice/authorize.ts`) runs on every join; denials are audited.
   - Every 60 s the socket re-checks session revocation, membership suspension and clinic status, and closes on failure.
   - A second connection by the same person replaces the first.
   - The room closes at the appointment end + 15 min. The worker sweep (`app.end_overdue_voice_sessions`) ends any session left open.
3. **Room registry in process memory.** This assumes one API instance. Scaling to several instances needs a shared pub/sub (Redis) and sticky WebSockets; that work is deferred to the infrastructure phase.
4. **Lifecycle tied to the appointment.**
   - The first reported media connection moves the appointment to `in_progress`.
   - Only the therapist can end the session, which moves the appointment to `completed`. The therapist's screen then offers the case's notes and summary (post-session).
   - The client may leave temporarily and rejoin within the window.
   - All transitions are appended to `voice_session_events` (append-only).
5. **Recording gates, all server-enforced:**
   - The clinic setting `recording_enabled` (default false; not exposed through the API yet).
   - The client's account-level `recording` consent (current policy version).
   - An explicit in-session acceptance by the client; the therapist cannot accept on their behalf.
   - Either party can stop the recording at any time.
   - The policy version accepted is stored on the session and on the recording.
6. **Recording pipeline.**
   - The therapist's browser mixes both voices (Web Audio → MediaRecorder, Opus/WebM, 5 s chunks).
   - Chunks are uploaded in order with a SHA-256 header. The server checks the hash, encrypts each chunk with the tenant's envelope key (AES-256-GCM, AAD bound to recording and sequence) and writes it to an `ObjectStore`. Chunks are immutable.
   - `finalize` sets `available` only when chunks 0..n-1 are all present.
   - A recording still open when the session ends becomes `incomplete` and can never be finalized.
   - Recordings are visible only to the therapist of the case (RLS through `app.case_party`).
   - Development stores files locally (`.data/objects`). The MinIO adapter is part of the production infrastructure work.
7. **Notification.** When the therapist first joins, the client gets an in-app notification and an SMS (`voice_session_ready`) saying their therapist is waiting. The SMS still respects the reminders consent and carries no clinical content.

## Consequences / open items
- **Not verifiable on the CI machine:** real audio quality and NAT traversal through TURN. They need a staging test with coturn on real mobile networks.
  - The browser test here used a synthetic audio source, because the embedded browser blocks the microphone.
  - Even so, the real WebRTC connection between two tabs, the recording consent, the encrypted chunks and finalize were verified end to end.
- **Not done yet:**
  - Playback and download of recordings for the therapist.
  - A retention policy for recordings.
  - A clinic-manager UI for the recording switch.
  - Multi-instance signaling.
- The connection-quality indicator is a heuristic based on `getStats` (RTT, loss, jitter) and is shown to both parties.
