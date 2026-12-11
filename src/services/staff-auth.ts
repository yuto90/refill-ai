import { assertTenantId } from '../data/types.js';

export function staffUserIdsEnvKey(tenantId: string): string {
  assertTenantId(tenantId);
  return tenantId === 'default'
    ? 'LINE_STAFF_USER_IDS'
    : 'LINE_TENANT_STAFF_USER_IDS_' + tenantId.toUpperCase().replaceAll('-', '_');
}

export function getStaffUserIds(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  const raw = env[staffUserIdsEnvKey(tenantId)];
  if (typeof raw !== 'string' || !raw.trim()) return new Set();
  return new Set(
    raw
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
}

export function isStaffUser(
  tenantId: string,
  userId: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof userId !== 'string' || userId.length === 0) return false;
  try {
    return getStaffUserIds(tenantId, env).has(userId);
  } catch {
    return false;
  }
}
