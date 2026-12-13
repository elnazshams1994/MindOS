import { runMigrations } from './migrate-lib.ts';
const url = process.env.DATABASE_ADMIN_URL;
if (!url) throw new Error('DATABASE_ADMIN_URL is not set');
await runMigrations(url);
console.log('migrations up to date');
