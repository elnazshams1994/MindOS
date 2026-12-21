import { hostname } from 'node:os';
import type { Deps } from '../lib/types.ts';
import { runAiTick } from '../modules/ai/pipeline.ts';
import { runWorkerTick } from '../modules/notifications/worker.ts';
import { runRetentionTick } from '../modules/retention/engine.ts';
import { withJobLock } from './lock.ts';

const INSTANCE = `${hostname()}:${process.pid}`.slice(0, 80);

interface Job { name: string; everyMs: number; firstAfterMs: number; singleton: boolean; run: (deps: Deps) => Promise<unknown> }

/**
 * Background jobs. Safe to run in several processes at once:
 *  - "notifications" (holds, alerts, voice timeouts, push, SMS) and "retention" are singletons (advisory lock);
 *  - "ai" claims jobs with skip-locked, so several workers share the queue.
 * Each run writes a heartbeat; the platform health view flags a job that has stopped succeeding.
 */
export function jobs(intervalMs: number): Job[] {
  return [
    { name: 'notifications', everyMs: intervalMs, firstAfterMs: intervalMs, singleton: true, run: runWorkerTick },
    // STT/AI can take minutes: its own loop, so reminders and SMS are never held up behind it.
    { name: 'ai', everyMs: intervalMs, firstAfterMs: intervalMs, singleton: false, run: (d) => runAiTick(d) },
    { name: 'retention', everyMs: 60 * 60_000, firstAfterMs: 60_000, singleton: true, run: runRetentionTick },
  ];
}

async function beat(deps: Deps, job: Job, phase: 'start' | 'ok' | 'error', err?: unknown) {
  await deps.pool.query(`select app.job_heartbeat($1, $2, $3, $4, $5)`,
    [job.name, INSTANCE, phase, Math.round(job.everyMs / 1000), err ? ((err as Error).name || 'Error') : null]).catch(() => {});
}

export async function runJobOnce(deps: Deps, job: Job): Promise<'ran' | 'skipped' | 'failed'> {
  const exec = async () => {
    await beat(deps, job, 'start');
    await job.run(deps);
    await beat(deps, job, 'ok');
    return 'ran' as const;
  };
  try {
    return (job.singleton ? await withJobLock(deps.pool, job.name, exec) : await exec()) ?? 'skipped';
  } catch (e) {
    await beat(deps, job, 'error', e);
    throw e;
  }
}

/** Starts all job loops; returns a stop function that waits for running ticks to finish. */
export function startJobs(deps: Deps, intervalMs = 15_000, log: (job: string, e: unknown) => void = (_j, e) => console.error(e)) {
  const timers: NodeJS.Timeout[] = [];
  const running = new Set<Promise<unknown>>();
  let stopped = false;
  for (const job of jobs(intervalMs)) {
    let busy = false;
    const tick = () => {
      if (busy || stopped) return;
      busy = true;
      const p = runJobOnce(deps, job).catch((e) => log(job.name, e)).finally(() => { busy = false; running.delete(p); });
      running.add(p);
    };
    timers.push(setTimeout(() => { tick(); timers.push(setInterval(tick, job.everyMs)); }, job.firstAfterMs));
  }
  return async () => {
    stopped = true;
    for (const t of timers) { clearTimeout(t); clearInterval(t); }
    await Promise.allSettled([...running]);
  };
}
