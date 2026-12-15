import { assertTenantId, isTenantId } from '../data/types.js';

export const LIFF_BASE_URL = 'https://liff.line.me';

const LIFF_ID_PATTERN = /^([0-9]{1,32})-([A-Za-z0-9_-]{1,64})(?![\s\S])/;
const LOGIN_CHANNEL_ID_PATTERN = /^[0-9]{1,32}(?![\s\S])/;

const errorMessages = {
  invalid_tenant: 'Invalid tenant ID',
  missing_liff_id: 'LIFF ID is not configured for the tenant',
  invalid_liff_id: 'LIFF ID format is invalid',
  invalid_login_channel_id: 'LINE Login channel ID format is invalid',
  invalid_url_param: 'Invalid LIFF URL parameter',
} as const;

export type LiffConfigErrorKind = keyof typeof errorMessages;

export class LiffConfigError extends Error {
  constructor(public readonly kind: LiffConfigErrorKind) {
    super(errorMessages[kind]);
    this.name = 'LiffConfigError';
  }
}

export interface LiffConfig {
  readonly tenantId: string;
  readonly liffId: string;
  readonly loginChannelId: string;
}

export type LiffConfigFailureKind = Exclude<LiffConfigErrorKind, 'invalid_url_param'>;

export type LiffConfigResolution =
  | { readonly ok: true; readonly config: LiffConfig }
  | { readonly ok: false; readonly kind: LiffConfigFailureKind; readonly message: string };

export type LiffAdminSection = 'report';

export type LiffUrlTarget =
  | { readonly view: 'register' }
  | { readonly view: 'manage' }
  | { readonly view: 'apply'; readonly slotId: string }
  | { readonly view: 'admin'; readonly section?: LiffAdminSection }
  | { readonly view: 'admin-review'; readonly slotId: string; readonly applicationId: string };

function tenantEnvSuffix(tenantId: string): string {
  assertTenantId(tenantId);
  return tenantId.toUpperCase().replaceAll('-', '_');
}

export function liffIdEnvKey(tenantId: string): string {
  assertTenantId(tenantId);
  return tenantId === 'default'
    ? 'LINE_LIFF_ID'
    : 'LINE_TENANT_LIFF_ID_' + tenantEnvSuffix(tenantId);
}

export function loginChannelIdEnvKey(tenantId: string): string {
  assertTenantId(tenantId);
  return tenantId === 'default'
    ? 'LINE_LOGIN_CHANNEL_ID'
    : 'LINE_TENANT_LOGIN_CHANNEL_ID_' + tenantEnvSuffix(tenantId);
}

export function isValidLiffId(value: unknown): value is string {
  return typeof value === 'string' && LIFF_ID_PATTERN.test(value);
}

export function isValidLoginChannelId(value: unknown): value is string {
  return typeof value === 'string' && LOGIN_CHANNEL_ID_PATTERN.test(value);
}

export function extractLoginChannelIdFromLiffId(liffId: string): string | null {
  if (typeof liffId !== 'string') return null;
  const match = LIFF_ID_PATTERN.exec(liffId);
  return match ? match[1] : null;
}

export function tryResolveLiffConfig(
  tenantId: unknown,
  env: NodeJS.ProcessEnv = process.env,
): LiffConfigResolution {
  if (!isTenantId(tenantId)) {
    return { ok: false, kind: 'invalid_tenant', message: errorMessages.invalid_tenant };
  }

  const rawLiffId = env[liffIdEnvKey(tenantId)];
  const liffId = typeof rawLiffId === 'string' ? rawLiffId.trim() : '';
  if (!liffId) {
    return { ok: false, kind: 'missing_liff_id', message: errorMessages.missing_liff_id };
  }

  const extractedChannelId = extractLoginChannelIdFromLiffId(liffId);
  if (!extractedChannelId) {
    return { ok: false, kind: 'invalid_liff_id', message: errorMessages.invalid_liff_id };
  }

  const rawOverrideChannelId = env[loginChannelIdEnvKey(tenantId)];
  const overrideChannelId = typeof rawOverrideChannelId === 'string' ? rawOverrideChannelId.trim() : '';

  let loginChannelId: string;
  if (overrideChannelId) {
    if (!isValidLoginChannelId(overrideChannelId)) {
      return {
        ok: false,
        kind: 'invalid_login_channel_id',
        message: errorMessages.invalid_login_channel_id,
      };
    }
    loginChannelId = overrideChannelId;
  } else {
    loginChannelId = extractedChannelId;
  }

  return {
    ok: true,
    config: {
      tenantId,
      liffId,
      loginChannelId,
    },
  };
}

export function resolveLiffConfig(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): LiffConfig {
  const result = tryResolveLiffConfig(tenantId, env);
  if (!result.ok) {
    throw new LiffConfigError(result.kind);
  }
  return result.config;
}

export function getLiffId(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveLiffConfig(tenantId, env).liffId;
}

export function getLoginChannelId(
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveLiffConfig(tenantId, env).loginChannelId;
}

function assertNonEmptyParam(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LiffConfigError('invalid_url_param');
  }
  return value;
}

function buildLiffUrlWithParams(liffId: string, entries: ReadonlyArray<readonly [string, string]>): string {
  if (!isValidLiffId(liffId)) {
    throw new LiffConfigError('invalid_liff_id');
  }
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    params.set(key, value);
  }
  return `${LIFF_BASE_URL}/${liffId}?${params.toString()}`;
}

export function buildLiffCustomerRegisterUrl(liffId: string): string {
  return buildLiffUrlWithParams(liffId, [['tab', 'register']]);
}

export function buildLiffCustomerManageUrl(liffId: string): string {
  return buildLiffUrlWithParams(liffId, [['tab', 'manage']]);
}

export function buildLiffApplyUrl(liffId: string, slotId: string): string {
  return buildLiffUrlWithParams(liffId, [
    ['view', 'apply'],
    ['slotId', assertNonEmptyParam(slotId)],
  ]);
}

export function buildLiffAdminUrl(liffId: string, section?: LiffAdminSection): string {
  if (section !== undefined) {
    if (section !== 'report') {
      throw new LiffConfigError('invalid_url_param');
    }
    return buildLiffUrlWithParams(liffId, [
      ['view', 'admin'],
      ['section', section],
    ]);
  }
  return buildLiffUrlWithParams(liffId, [['view', 'admin']]);
}

export function buildLiffAdminReviewUrl(
  liffId: string,
  slotId: string,
  applicationId: string,
): string {
  return buildLiffUrlWithParams(liffId, [
    ['view', 'admin-review'],
    ['slotId', assertNonEmptyParam(slotId)],
    ['applicationId', assertNonEmptyParam(applicationId)],
  ]);
}

export function buildLiffUrl(liffId: string, target: LiffUrlTarget): string {
  switch (target.view) {
    case 'register':
      return buildLiffCustomerRegisterUrl(liffId);
    case 'manage':
      return buildLiffCustomerManageUrl(liffId);
    case 'apply':
      return buildLiffApplyUrl(liffId, target.slotId);
    case 'admin':
      return buildLiffAdminUrl(liffId, target.section);
    case 'admin-review':
      return buildLiffAdminReviewUrl(liffId, target.slotId, target.applicationId);
  }
}

export function buildTenantLiffUrl(
  tenantId: string,
  target: LiffUrlTarget,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const { liffId } = resolveLiffConfig(tenantId, env);
  return buildLiffUrl(liffId, target);
}
