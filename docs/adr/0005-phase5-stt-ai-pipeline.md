# ADR-0005 — Phase 5: speech-to-text and AI drafts (self-hosted, therapist-reviewed)

Status: accepted (MVP) · Date: 2026-12-15

## Context
The plan requires all of the following:
- **Consent chain:** Voice → Recording → STT → AI, plus a separate model-training consent that is off by default.
- **STT:** self-hosted Whisper produces an encrypted transcript, which the therapist reviews.
- **Crisis first:** crisis detection runs on the transcript *before* any AI summary. A failure of the detector means "unknown", never "no crisis".
- **AI jobs:**
  - authorization checked before each run;
  - a minimal input builder;
  - model and version tracking;
  - structured output with validation;
  - an AI audit trail with metadata only.
- **Review page:** explicit accept / edit / reject. The AI never approves anything.
- **Progress analysis:** built from approved data only.
- **No external fallback:** when an engine fails, the job stays queued or failed.
- **Feature flags per clinic** until legal approval.

## Decisions
1. **Engines behind interfaces** (`ai/engines.ts`), all self-hosted:
   - **STT:** faster-whisper behind an OpenAI-compatible `/v1/audio/transcriptions` endpoint.
   - **LLM:** an open-weight model on vLLM (`/v1/chat/completions`) with JSON-schema guided output. The model is chosen after the Persian benchmark.
   - **Host guard:** engine URLs must point to localhost, private IP ranges, or `*.internal`/`*.local` (or `AI_ALLOWED_HOSTS`). Known external AI providers are refused even if allow-listed.
   - **`AI_ENGINE=dev`:** gives deterministic synthetic output, clearly labelled in the UI. It is refused in production.
2. **Queue in PostgreSQL** (`ai_jobs` plus `app.claim_ai_jobs`, `for update skip locked`, a 15-minute lease, retry with backoff, max 3 attempts):
   - It is simpler than adding Redis/BullMQ now and keeps jobs transactional with the data.
   - BullMQ can replace it in the infrastructure phase.
   - AI jobs run on their own loop, so reminders and SMS are never held up behind them.
3. **Jobs run with the requesting therapist's authority** (RLS through `app.case_party`), not as a superuser:
   - The tenant flag and the patient's consent chain are checked when the job is queued, again right before it runs, and again before the result is saved. A consent withdrawn mid-run means nothing is stored.
   - The therapist can see the patient's consent only as a yes/no for the current policy version (`app.patient_consent`).
   - If the requester has lost access to the case, the job is cancelled without revealing anything (`app.cancel_ai_job`).
4. **Pipeline:**
   1. The recording is finalized. STT is queued automatically if the clinic and the patient allow it.
   2. A transcript draft is saved (encrypted, versioned). The crisis rules run on every version; a flagged version raises a crisis alert linked to the transcript.
   3. The therapist corrects and approves the transcript. The AI summary is queued only from an approved transcript.
   4. The AI draft is saved (encrypted, `pending_review`).
   5. The therapist accepts it (optionally edited) or rejects it. Acceptance turns it into a session summary **draft** (`source = 'ai'`). Final approval stays the existing, separate therapist step.
5. **Minimal input:**
   - **Summary:** the approved transcript text only, with the patient's name, phone numbers and e-mail addresses replaced.
   - **Progress analysis:** only *approved* summaries (latest 8), scores (latest 60) and active goal titles. Patient notes and private notes are never included.
6. **Structured output:**
   - The output is validated with strict zod schemas: no extra keys, length limits, no empty fields.
   - If the output does not match, nothing is stored, and the attempt is audited as `validation_failed`.
7. **AI audit (`ai_audit_records`):**
   - It records event, model, version, prompt version, input and output size, duration, error code and correlation ID. It is append-only.
   - It has no column for prompts or outputs.
   - Job error codes are restricted to `^[a-z_]+$`, so no content can leak through them.
8. **Clinic flags:** `stt_enabled` and `ai_enabled` default to off. Like the recording flag, they can't be changed through the API yet (they await legal sign-off).
9. **Model training:** the consent is recorded on each job (`training_eligible`). Nothing trains on clinic data, and no export exists.
10. **Patient visibility:** transcripts, drafts, jobs and AI audit are therapist-only under RLS. The patient sees only what the therapist approves and chooses to share, through the existing summary and memory flow.

## Consequences / open items
- **Persian quality is unknown** until Whisper large-v3 and the candidate LLMs are benchmarked on synthetic or consented audio. The prompts (`summary-fa-1`, `progress-fa-1`) are first drafts.
- **No GPU or engine has been tested yet.** The HTTP adapters follow the OpenAI-compatible contract of faster-whisper-server and vLLM, but have only been exercised through the dev engine.
- **Speaker separation:** the transcript mixes both voices, so the crisis rules may flag what the therapist said (for example, a risk-assessment question). Alerts are worded "possible" and need clinical review.
- **Not done yet:**
  - a retention policy for transcripts and drafts (Phase 6);
  - an admin UI for the flags;
  - multi-instance workers beyond the lease mechanism;
  - streaming of long audio files (whole recordings are currently decrypted in memory).
