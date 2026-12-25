// Creates the synthetic demo clinics (docs/runbooks/demo-data.md). Development and the private test server only.
import { loadConfig } from '../src/lib/config.ts';
import { seedDemo } from './demo-lib.ts';

const adminUrl = process.env.DATABASE_ADMIN_URL;
if (!adminUrl) throw new Error('DATABASE_ADMIN_URL is not set');
const r = await seedDemo(loadConfig(), adminUrl);
console.log(`demo clinics created: ${r.created.join(', ') || 'none'}; already there: ${r.skipped.join(', ') || 'none'}`);
