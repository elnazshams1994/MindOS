import pg from 'pg';
// Starts a throwaway PostgreSQL cluster for the test run (real RLS, real roles — no mocks).
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import type { TestProject } from 'vitest/node';
import { runMigrations } from '../scripts/migrate-lib.ts';
import { bootstrapRolesAndDatabase, startCluster } from '../scripts/pg-cluster.ts';
import { provisionClinic } from '../scripts/provision-lib.ts';

export default async function setup(project: TestProject) {
  // A free port each run: test runs from other checkouts or worktrees must not collide on a fixed port.
  const port = Number(process.env.MINDOS_TEST_PG_PORT) || await freePort();
  const opts = {
    dataDir: path.join(os.homedir(), '.mindos', `pgdata-test-${randomBytes(4).toString('hex')}`),
    port,
    persistent: true, // removed below with retries (Windows may hold file handles briefly after stop)
    database: 'mindos_test',
    adminPassword: 'test_admin_pw',
    appPassword: 'test_app_pw',
  };
  const cluster = await startCluster(opts, true);
  await bootstrapRolesAndDatabase(opts);
  const adminUrl = `postgres://mindos_admin:test_admin_pw@127.0.0.1:${port}/mindos_test`;
  const appUrl = `postgres://mindos_app:test_app_pw@127.0.0.1:${port}/mindos_test`;
  await runMigrations(adminUrl, () => {});

  const a = await provisionClinic(adminUrl, { slug: 'clinic-a', name: 'Clinic A', managerPhoneE164: '+989120000101' });
  const b = await provisionClinic(adminUrl, { slug: 'clinic-b', name: 'Clinic B', managerPhoneE164: '+989120000201' });

  // Synthetic approvals so tests may switch recording/STT/AI on for the two test clinics (Phase 7 gate).
  const pgc = new pg.Client({ connectionString: adminUrl });
  await pgc.connect();
  for (const t of [a.tenantId, b.tenantId]) for (const f of ['recording', 'stt', 'ai']) {
    await pgc.query(`insert into feature_approvals (tenant_id, feature, legal_ref, legal_approver, clinical_ref, clinical_approver)
                     values ($1, $2, 'TEST-LEGAL', 'synthetic', 'TEST-CLINICAL', 'synthetic')`, [t, f]);
  }
  await pgc.end();

  project.provide('adminUrl', adminUrl);
  project.provide('appUrl', appUrl);
  project.provide('tenants', { a: a.tenantId, b: b.tenantId });

  return async () => {
    await cluster.stop();
    await rm(opts.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    adminUrl: string;
    appUrl: string;
    tenants: { a: string; b: string };
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}
