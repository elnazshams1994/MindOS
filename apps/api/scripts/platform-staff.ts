// First platform owner, and recovery when no owner can sign in any more. Runs on the server with the admin database role;
// everything else is done by an owner in the platform panel.
//   npx tsx --env-file=.env scripts/platform-staff.ts add-owner 09xxxxxxxxx
//   npx tsx --env-file=.env scripts/platform-staff.ts reset-mfa 09xxxxxxxxx
import pg from 'pg';
import { normalizeIranMobile } from '../src/lib/phone.ts';

const [action, rawPhone] = process.argv.slice(2);
const phone = rawPhone ? normalizeIranMobile(rawPhone) : null;
const url = process.env.DATABASE_ADMIN_URL;
if (!url) throw new Error('DATABASE_ADMIN_URL is not set');
if (!phone || !['add-owner', 'reset-mfa'].includes(action ?? '')) {
  console.error('usage: platform-staff.ts add-owner|reset-mfa <mobile>');
  process.exit(2);
}
const c = new pg.Client({ connectionString: url });
await c.connect();
try {
  await c.query('begin');
  let staff: string | undefined;
  if (action === 'add-owner') {
    await c.query(`insert into users (phone_e164) values ($1) on conflict (phone_e164) do nothing`, [phone]);
    const member = await c.query(`select 1 from clinic_memberships m join users u on u.id = m.user_id where u.phone_e164 = $1 and m.status <> 'revoked'`, [phone]);
    if (member.rowCount) throw new Error('This number belongs to a clinic member; platform staff need a separate number');
    staff = (await c.query<{ id: string }>(
      `insert into platform_staff (user_id, role) select id, 'platform_owner' from users where phone_e164 = $1
       on conflict (user_id) do update set role = 'platform_owner', status = 'active' returning id`, [phone])).rows[0]?.id;
  } else {
    staff = (await c.query<{ id: string }>(`select s.id from platform_staff s join users u on u.id = s.user_id where u.phone_e164 = $1 and s.status = 'active'`, [phone])).rows[0]?.id;
    if (!staff) throw new Error('Not an active platform staff member');
    await c.query(`delete from platform_mfa where user_id = (select id from users where phone_e164 = $1)`, [phone]);
    await c.query(`update auth_sessions set revoked_at = now(), revoke_reason = 'platform_staff_change'
                    where user_id = (select id from users where phone_e164 = $1) and revoked_at is null`, [phone]);
  }
  await c.query(`insert into audit_records (actor_role, action, resource_type, resource_id, result, metadata)
                 values ('system', $1, 'platform_staff', $2, 'success', '{"via":"cli"}')`, [`platform.staff.${action!.replace('-', '_')}`, staff]);
  await c.query('commit');
  console.log('done');
} catch (e) {
  await c.query('rollback');
  console.error((e as Error).message);
  process.exitCode = 1;
} finally { await c.end(); }
