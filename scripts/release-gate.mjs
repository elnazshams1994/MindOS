// Release Gate (Ch12.59): Functional + Security + Privacy + Authorization + Tenant Isolation + Consent +
// Regression + Backup/Recovery. Automated gates run here; human gates are read from
// docs/release/manual-gates.md and must all be ticked.
//   node scripts/release-gate.mjs [--with-restore] [--with-load] [--skip-audit] [--automated-only]
// --automated-only (CI): runs only the gates that need no database secrets or people; it never means "ready to release".
// Writes release-gate-report.md (not committed). Exit code 0 only when every gate passes.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const api = path.join(root, 'apps', 'api');
const web = path.join(root, 'apps', 'web');
const flags = new Set(process.argv.slice(2));
const results = [];
const automatedOnly = flags.has('--automated-only');

function run(name, cwd, cmd, args, opts = {}) {
  const t = Date.now();
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32', timeout: opts.timeout ?? 15 * 60_000, env: { ...process.env, ...opts.env } });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '');
  const ok = opts.check ? opts.check(r.status, out) : r.status === 0;
  results.push({ gate: name, ok, seconds: Math.round((Date.now() - t) / 1000), detail: opts.detail ? opts.detail(out) : out.trim().split('\n').slice(-3).join(' | ').slice(0, 300) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  return { ok, out };
}

// 1. Type safety and build
run('API type check', api, 'npx', ['tsc', '--noEmit', '-p', '.']);
run('Web type check', web, 'npx', ['tsc', '--noEmit', '-p', '.']);
run('Web production build', web, 'npx', ['vite', 'build'], { detail: (o) => (o.match(/built in [^\n]+/) ?? ['built'])[0] });

// 2. Functional, regression, authorization, tenant isolation, consent (security matrix Ch12.58 is part of the suite)
run('API test suite (incl. security matrix, tenant isolation, consent chain)', api, 'npx', ['vitest', 'run'], {
  detail: (o) => [(o.match(/Tests\s+[^\n]+/) ?? ['no summary'])[0].trim(), ...[...o.matchAll(/ FAIL +(test\/[^\n]+)/g)].map((m) => m[1].trim()).slice(0, 5)].join(' · '),
});

// 3. Secret scan over tracked files
{
  const files = spawnSync('git', ['-c', `safe.directory=${root.replace(/\\/g, '/')}`, 'ls-files'], { cwd: root, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const patterns = [
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
    [/\bAKIA(?!IOSFODNN7EXAMPLE)[0-9A-Z]{16}\b/, 'AWS access key'], // AWS's published documentation key is allowed
    [/\b(hvs|s)\.[A-Za-z0-9]{24,}\b/, 'Vault token'],
    [/^(JWT_SECRET|OTP_PEPPER|MINDOS_KEK|BACKUP_KEY|VAULT_TOKEN|S3_SECRET_KEY|TURN_SECRET|VAPID_PRIVATE_KEY)=\S{8,}/m, 'secret assignment'],
  ];
  const hits = [];
  for (const f of files) {
    if (/\.(png|jpg|ico|woff2?|pdf)$/i.test(f) || f.includes('package-lock')) continue;
    if (/(^|\/)\.env($|\.)/.test(f) && !f.endsWith('.env.example')) { hits.push(`${f}: environment file is tracked`); continue; }
    let text; try { text = readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    // Placeholders in the example file (change-me…, empty) are not secrets.
    const scanned = f.endsWith('.env.example') ? text.split('\n').filter((l) => !/=(change-me|$)/.test(l)).join('\n') : text;
    for (const [re, label] of patterns) if (re.test(scanned)) hits.push(`${f}: ${label}`);
  }
  results.push({ gate: 'Secret scan (tracked files)', ok: hits.length === 0, seconds: 0, detail: hits.length ? hits.slice(0, 10).join('; ') : `${files.length} files clean` });
  console.log(`${hits.length ? 'FAIL' : 'PASS'}  Secret scan`);
}

// 4. Dependency audit (production dependencies, high and critical)
if (!flags.has('--skip-audit')) {
  for (const [label, dir] of [['API', api], ['Web', web]]) {
    run(`Dependency audit — ${label} (high/critical)`, dir, 'npm', ['audit', '--omit=dev', '--audit-level=high'], {
      detail: (o) => (o.match(/found \d+ vulnerabilit[^\n]*|\d+ (high|critical)[^\n]*/i) ?? ['no high/critical'])[0],
      check: (code, o) => code === 0 || (!/\b(high|critical)\b/i.test(o) && /vulnerabilit/i.test(o)),
    });
  }
}

// 5. Production configuration fails closed (no dev SMS / dev AI / local keys / local storage / mock payments)
run('Production config refuses unsafe settings', api, 'npx', ['vitest', 'run', 'test/infra.test.ts', '-t', 'production config'], {
  detail: (o) => (o.match(/Tests\s+[^\n]+/) ?? [''])[0].trim(),
});

// 6. Backup / recovery
if (flags.has('--with-restore')) {
  const dir = path.join(api, '.data', 'gate-backups');
  run('Tenant backup', api, 'npx', ['tsx', '--env-file=.env', 'scripts/backup.ts', 'tenant', process.env.GATE_CLINIC ?? 'nik-andishan', dir]);
  const file = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.mbk')).sort().pop() : null;
  if (file) run('Restore test (throwaway cluster, counts + decryption)', api, 'npx', ['tsx', '--env-file=.env', 'scripts/restore-test.ts', path.join(dir, file)], {
    detail: (o) => (o.match(/\{"status".*\}/) ?? ['no result'])[0],
  });
} else if (!automatedOnly) {
  results.push({ gate: 'Backup / restore test', ok: false, seconds: 0, detail: 'not run: use --with-restore (needs the database and BACKUP_KEY)' });
}

// 7. Performance targets (case < 2 s, search < 1 s, p95)
if (flags.has('--with-load')) {
  run('Load test (synthetic volume)', api, 'npx', ['tsx', 'scripts/load-test.ts'], { detail: (o) => (o.match(/\{"pass".*\}/) ?? ['no result'])[0], timeout: 30 * 60_000 });
} else if (!automatedOnly) {
  results.push({ gate: 'Load test', ok: false, seconds: 0, detail: 'not run: use --with-load' });
}

// 8. Human gates
if (!automatedOnly) {
  const md = readFileSync(path.join(root, 'docs', 'release', 'manual-gates.md'), 'utf8');
  const items = [...md.matchAll(/^- \[( |x)\] (.+)$/gm)];
  const open = items.filter((m) => m[1] === ' ').map((m) => m[2].replace(/ Evidence:.*$/, ''));
  results.push({ gate: 'Manual gates (pen-test, privacy, legal, operations, pilot)', ok: open.length === 0, seconds: 0,
    detail: open.length ? `${open.length} of ${items.length} open: ${open.slice(0, 3).join('; ')}${open.length > 3 ? '; …' : ''}` : `${items.length} ticked` });
  console.log(`${open.length ? 'FAIL' : 'PASS'}  Manual gates`);
}

const pass = results.every((r) => r.ok);
const report = [`# Release gate — ${new Date().toISOString()}`, '', `Result: **${automatedOnly ? (pass ? 'AUTOMATED GATES PASS (not a release decision)' : 'FAIL') : pass ? 'PASS' : 'NOT READY'}**`, '',
  '| Gate | Result | Time | Detail |', '|---|---|---|---|',
  ...results.map((r) => `| ${r.gate} | ${r.ok ? 'pass' : 'FAIL'} | ${r.seconds}s | ${String(r.detail).replace(/\|/g, '/')} |`)].join('\n');
writeFileSync(path.join(root, 'release-gate-report.md'), report + '\n');
console.log(`\n${pass ? 'RELEASE GATE PASSED' : 'RELEASE GATE: NOT READY'} — see release-gate-report.md`);
process.exit(pass ? 0 : 1);
