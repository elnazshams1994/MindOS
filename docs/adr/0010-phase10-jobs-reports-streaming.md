# ADR-0010 — Phase 10: job worker, Jalali-month reports, streamed playback

Status: accepted · Date: 2026-12-21

## Context
Several items deferred in earlier phases:
- Retention and the other background jobs ran inside the API process (ADR-0006).
- Monthly reports used Gregorian months (ADR-0006).
- Recording playback held the whole recording in server memory (ADR-0008).

## Decisions

### Background jobs in their own process
- **Entry point:** `src/worker.ts` (`npm run worker`) runs the jobs without the HTTP API. `RUN_JOBS=off` stops the API process from running them; `inline`, the default, keeps the single-process setup for the pilot.
- **Safe with several copies running:**
  - `notifications` (holds, security alerts, voice timeouts, push, SMS) and `retention` are singletons, serialized with a Postgres advisory lock (`withJobLock`). A second process skips the tick instead of doing the work twice.
  - `ai` claims jobs with `skip locked`, so several workers share the queue.
- **Heartbeats:**
  - Each run records start, success or error type in `job_heartbeats`, which only definer functions can touch. Error messages are never stored, because they can carry identifiers.
  - A job is stale when it has not succeeded for 3 intervals, and at least 5 minutes. `GET /platform/health` lists jobs with their stale flag, so a stopped worker (no reminders, no retention) is visible.
- **Wiring:** `src/lib/build-deps.ts` is shared by the API and the worker, so both refuse the same unsafe production settings.
- **Shutdown:** SIGTERM is handled; running ticks finish before exit.

### Reports by Jalali month
- The payments and intake reports group by clinic-local day in SQL (Asia/Tehran); months are built in code with ICU's Persian calendar.
- `calendar=jalali|gregorian`, Jalali by default. Every month in the range is listed, empty ones as zero.
- The screen has a calendar choice, Persian month names, and «این ماه» / «ماه گذشته» shortcuts for Jalali months. The Excel export labels the month column by calendar.

### Streamed playback
- `GET /recordings/:id/audio` checks access and writes the audit entry first, then streams chunks: each is fetched and decrypted in its own short transaction. Server memory stays at one chunk, and no database connection is held while the client downloads. The 300 MB limit is gone.
- A failure mid-stream ends the response. Only the error type is logged.

### Tests
- The test database now starts on a free port each run (`MINDOS_TEST_PG_PORT` to pin one). The fixed port collided when two checkouts ran tests at once.

## Not done / open
- The browser still downloads the whole recording before playing; HTTP Range or MediaSource streaming would let long recordings start sooner.
- The report cache is still per process (60 s); with several API instances a report can be up to a minute stale per instance.
- Second factor for platform staff (open decision #3), together with the login-screen redesign.
