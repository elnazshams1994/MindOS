// Usage:
//   npx tsx --env-file=.env scripts/backup.ts tenant <clinic-slug> [out-dir]
//   npx tsx --env-file=.env scripts/backup.ts full [out-dir]          (needs pg_dump on PATH)
// Needs DATABASE_ADMIN_URL and BACKUP_KEY. Output files are encrypted; store them off the database host.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { backupFull, backupKey, backupTenant } from './backup-lib.ts';

const [mode, a, b] = process.argv.slice(2);
const url = process.env.DATABASE_ADMIN_URL;
if (!url) throw new Error('DATABASE_ADMIN_URL is not set');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
if (mode === 'tenant' && a) {
  mkdirSync(path.resolve(b ?? '.'), { recursive: true });
  const file = path.resolve(b ?? '.', `mindos-${a}-${stamp}.mbk`);
  const r = await backupTenant(url, a, file, backupKey());
  console.log(JSON.stringify({ file, bytes: r.bytes, sha256: r.sha256, rows: Object.values(r.tables).reduce((x, y) => x + y, 0) }));
} else if (mode === 'full') {
  mkdirSync(path.resolve(a ?? '.'), { recursive: true });
  const file = path.resolve(a ?? '.', `mindos-full-${stamp}.mbk`);
  const r = await backupFull(url, file, backupKey());
  console.log(JSON.stringify({ file, ...r }));
} else {
  console.error('usage: backup.ts tenant <slug> [out-dir] | full [out-dir]');
  process.exit(2);
}
