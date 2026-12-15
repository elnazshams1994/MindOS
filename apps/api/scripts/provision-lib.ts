import pg from 'pg';

/**
 * Platform Owner action: create a clinic (tenant) and its first Clinic Manager.
 * Runs with the admin DB role. Later this becomes a Platform Owner panel action (Phase 6).
 */
export async function provisionClinic(
  adminUrl: string,
  input: { slug: string; name: string; managerPhoneE164: string; status?: 'trial' | 'active' },
): Promise<{ tenantId: string; managerUserId: string; membershipId: string }> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query('begin');
    const t = await c.query<{ id: string }>(
      `insert into tenants (slug, name, status) values ($1, $2, $3)
       on conflict (slug) do update set name = excluded.name returning id`,
      [input.slug, input.name, input.status ?? 'active'],
    );
    const tenantId = t.rows[0]!.id;
    await c.query(`insert into clinic_settings (tenant_id) values ($1) on conflict do nothing`, [tenantId]);
    await c.query(`insert into users (phone_e164) values ($1) on conflict (phone_e164) do nothing`, [input.managerPhoneE164]);
    const u = await c.query<{ id: string }>(`select id from users where phone_e164 = $1`, [input.managerPhoneE164]);
    const managerUserId = u.rows[0]!.id;
    await c.query(
      `insert into clinic_memberships (tenant_id, user_id, role, status, joined_via)
       values ($1, $2, 'clinic_manager', 'active', 'platform_provisioning')
       on conflict (tenant_id, user_id, role) do nothing`,
      [tenantId, managerUserId],
    );
    const m = await c.query<{ id: string }>(
      `select id from clinic_memberships where tenant_id = $1 and user_id = $2 and role = 'clinic_manager'`,
      [tenantId, managerUserId],
    );
    await c.query(
      `insert into audit_records (tenant_id, actor_role, action, resource_type, resource_id, result, metadata)
       values ($1, 'platform_owner', 'platform.clinic.provision', 'tenant', $1, 'success', '{"via":"cli"}')`,
      [tenantId],
    );
    await c.query('commit');
    return { tenantId, managerUserId, membershipId: m.rows[0]!.id };
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    await c.end();
  }
}
