// Development seed — SYNTHETIC data only (SDS Ch12: no real patient data outside production).
import { provisionClinic } from './provision-lib.ts';

if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') {
  throw new Error('Seed must never run outside development');
}
const url = process.env.DATABASE_ADMIN_URL;
if (!url) throw new Error('DATABASE_ADMIN_URL is not set');

const r = await provisionClinic(url, {
  slug: 'nik-andishan',
  name: 'مرکز روان‌شناسی نیک‌اندیشان (داده آزمایشی)',
  managerPhoneE164: '+989120000001',
});
console.log('seeded clinic nik-andishan; synthetic clinic manager phone: 09120000001', r.tenantId);
