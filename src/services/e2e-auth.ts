import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isTenantId } from '../data/types.js';

export const E2E_TOKEN_PREFIX = 'e2e.';
export const E2E_AUTH_SECRET_MIN_LENGTH = 32;
export const E2E_TOKEN_MAX_TTL_SECONDS = 900;
export const E2E_TOKEN_MAX_FUTURE_IAT_SKEW_SECONDS = 60;
export const E2E_USER_ID_PATTERN = /^Ue2e_[A-Za-z0-9_-]{1,64}(?![\s\S])/;
export const E2E_PROTECTED_TENANTS: ReadonlySet<string> = new Set(['default', 'demo-salon']);

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+(?![\s\S])/;
const MAX_PAYLOAD_B64_LENGTH = 2048;
const SHA256_DIGEST_BYTES = 32;

export class E2eConfigError extends Error {
  constructor(
    public readonly kind: 'prod_e2e_forbidden' | 'protected_tenant_forbidden',
    message: string,
  ) {
    super(message);
    this.name = 'E2eConfigError';
  }
}

export type E2eAuthConfig =
  | {
      readonly enabled: true;
      readonly secret: string;
      readonly allowedTenants: ReadonlySet<string>;
    }
  | {
      readonly enabled: false;
      readonly secret: null;
      readonly allowedTenants: ReadonlySet<string>;
    };

export interface E2eTokenPayload {
  readonly sub: string;
  readonly tenantId: string;
  readonly iat: number;
  readonly exp: number;
}

export type E2eTokenVerifyFailureReason =
  | 'e2e_disabled'
  | 'tenant_not_allowed'
  | 'invalid_format'
  | 'invalid_signature'
  | 'invalid_payload'
  | 'invalid_subject'
  | 'tenant_mismatch'
  | 'ttl_exceeded'
  | 'expired';

export type VerifyE2eTokenResult =
  | {
      readonly ok: true;
      readonly userId: string;
      readonly tenantId: string;
      readonly payload: E2eTokenPayload;
    }
  | {
      readonly ok: false;
      readonly reason: E2eTokenVerifyFailureReason;
    };

interface ParsedAllowedTenants {
  readonly allowed: Set<string>;
  readonly hasProtectedTenant: boolean;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

function parseAllowedTenantsRaw(raw: string | undefined): ParsedAllowedTenants {
  const allowed = new Set<string>();
  let hasProtectedTenant = false;
  if (typeof raw !== 'string' || raw.length === 0) {
    return { allowed, hasProtectedTenant };
  }
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (E2E_PROTECTED_TENANTS.has(trimmed.toLowerCase())) {
      hasProtectedTenant = true;
      continue;
    }
    if (isTenantId(trimmed)) {
      allowed.add(trimmed);
    }
  }
  return { allowed, hasProtectedTenant };
}

function isProdEnv(env: NodeJS.ProcessEnv): boolean {
  return typeof env.APP_ENV === 'string' && env.APP_ENV.trim().toLowerCase() === 'prod';
}

function hasNonEmptyEnvValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Fail-fast startup guard called by both createPublicApp() and createLineWorker().
 * - In APP_ENV=prod (case/whitespace normalized), ANY non-empty E2E_AUTH_SECRET or
 *   E2E_ALLOWED_TENANTS (including whitespace-only strings) immediately aborts startup.
 * - Protected tenants (default, demo-salon) in E2E_ALLOWED_TENANTS also abort startup.
 */
export function assertE2eSafetyForStartup(env: NodeJS.ProcessEnv = process.env): void {
  if (isProdEnv(env)) {
    if (hasNonEmptyEnvValue(env.E2E_AUTH_SECRET) || hasNonEmptyEnvValue(env.E2E_ALLOWED_TENANTS)) {
      throw new E2eConfigError(
        'prod_e2e_forbidden',
        'E2E test configuration is forbidden when APP_ENV=prod',
      );
    }
  }

  const parsed = parseAllowedTenantsRaw(env.E2E_ALLOWED_TENANTS);
  if (parsed.hasProtectedTenant) {
    throw new E2eConfigError(
      'protected_tenant_forbidden',
      'Protected tenants (default, demo-salon) are forbidden in E2E_ALLOWED_TENANTS',
    );
  }
}

/**
 * Strict 3-condition AND runtime gate:
 * 1. APP_ENV === 'staging' (exact match)
 * 2. E2E_AUTH_SECRET trimmed length >= 32
 * 3. E2E_ALLOWED_TENANTS contains >= 1 valid non-protected tenant and zero protected tenants
 */
export function resolveE2eAuthConfig(env: NodeJS.ProcessEnv = process.env): E2eAuthConfig {
  if (env.APP_ENV !== 'staging') {
    return { enabled: false, secret: null, allowedTenants: EMPTY_SET };
  }

  const secret = typeof env.E2E_AUTH_SECRET === 'string' ? env.E2E_AUTH_SECRET.trim() : '';
  if (secret.length < E2E_AUTH_SECRET_MIN_LENGTH) {
    return { enabled: false, secret: null, allowedTenants: EMPTY_SET };
  }

  const parsed = parseAllowedTenantsRaw(env.E2E_ALLOWED_TENANTS);
  if (parsed.hasProtectedTenant || parsed.allowed.size === 0) {
    return { enabled: false, secret: null, allowedTenants: EMPTY_SET };
  }

  return {
    enabled: true,
    secret,
    allowedTenants: parsed.allowed,
  };
}

export function isE2eTenantAllowed(
  tenantId: unknown,
  env: NodeJS.ProcessEnv = process.env,
): tenantId is string {
  if (!isTenantId(tenantId) || E2E_PROTECTED_TENANTS.has(tenantId)) {
    return false;
  }
  const config = resolveE2eAuthConfig(env);
  return config.enabled && config.allowedTenants.has(tenantId);
}

export function isE2eTokenFormat(token: unknown): token is string {
  return typeof token === 'string' && token.startsWith(E2E_TOKEN_PREFIX);
}

function signE2eInput(secret: string, signingInput: string): Buffer {
  return createHmac('sha256', secret).update(signingInput, 'utf8').digest();
}

export interface IssueE2eTokenParams {
  secret: string;
  sub: string;
  tenantId: string;
  ttlSeconds?: number;
  now?: () => Date;
  iat?: number;
  exp?: number;
}

export function issueE2eToken({
  secret,
  sub,
  tenantId,
  ttlSeconds = 300,
  now = () => new Date(),
  iat,
  exp,
}: IssueE2eTokenParams): string {
  const trimmedSecret = typeof secret === 'string' ? secret.trim() : '';
  if (trimmedSecret.length < E2E_AUTH_SECRET_MIN_LENGTH) {
    throw new RangeError(`E2E auth secret must be at least ${E2E_AUTH_SECRET_MIN_LENGTH} characters`);
  }
  if (typeof sub !== 'string' || !E2E_USER_ID_PATTERN.test(sub)) {
    throw new TypeError('Invalid E2E subject userId');
  }
  if (!isTenantId(tenantId) || E2E_PROTECTED_TENANTS.has(tenantId)) {
    throw new TypeError('Invalid or protected E2E tenantId');
  }

  const effectiveIat = iat ?? Math.floor(now().getTime() / 1000);
  const effectiveExp = exp ?? (effectiveIat + ttlSeconds);
  if (
    !Number.isSafeInteger(effectiveIat) ||
    !Number.isSafeInteger(effectiveExp) ||
    effectiveIat <= 0 ||
    effectiveExp <= effectiveIat ||
    effectiveExp - effectiveIat > E2E_TOKEN_MAX_TTL_SECONDS
  ) {
    throw new RangeError('Invalid E2E token timestamps or TTL');
  }

  const payload: E2eTokenPayload = {
    sub,
    tenantId,
    iat: effectiveIat,
    exp: effectiveExp,
  };
  const payloadB64Url = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${E2E_TOKEN_PREFIX}${payloadB64Url}`;
  const sigB64Url = signE2eInput(trimmedSecret, signingInput).toString('base64url');
  return `${signingInput}.${sigB64Url}`;
}

export interface VerifyE2eTokenParams {
  token: string;
  expectedTenantId: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export function verifyE2eToken({
  token,
  expectedTenantId,
  env = process.env,
  now = () => new Date(),
}: VerifyE2eTokenParams): VerifyE2eTokenResult {
  const config = resolveE2eAuthConfig(env);
  if (!config.enabled) {
    return { ok: false, reason: 'e2e_disabled' };
  }

  if (
    !isTenantId(expectedTenantId) ||
    E2E_PROTECTED_TENANTS.has(expectedTenantId) ||
    !config.allowedTenants.has(expectedTenantId)
  ) {
    return { ok: false, reason: 'tenant_not_allowed' };
  }

  if (typeof token !== 'string' || !token.startsWith(E2E_TOKEN_PREFIX)) {
    return { ok: false, reason: 'invalid_format' };
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'e2e') {
    return { ok: false, reason: 'invalid_format' };
  }

  const payloadB64Url = parts[1]!;
  const sigB64Url = parts[2]!;
  if (
    payloadB64Url.length === 0 ||
    payloadB64Url.length > MAX_PAYLOAD_B64_LENGTH ||
    sigB64Url.length === 0 ||
    !BASE64URL_PATTERN.test(payloadB64Url) ||
    !BASE64URL_PATTERN.test(sigB64Url)
  ) {
    return { ok: false, reason: 'invalid_format' };
  }

  const actualSigBuf = Buffer.from(sigB64Url, 'base64url');
  if (actualSigBuf.length !== SHA256_DIGEST_BYTES || actualSigBuf.toString('base64url') !== sigB64Url) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const signingInput = `${E2E_TOKEN_PREFIX}${payloadB64Url}`;
  const expectedSigBuf = signE2eInput(config.secret, signingInput);
  if (actualSigBuf.length !== expectedSigBuf.length || !timingSafeEqual(actualSigBuf, expectedSigBuf)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const payloadBuf = Buffer.from(payloadB64Url, 'base64url');
  if (payloadBuf.toString('base64url') !== payloadB64Url) {
    return { ok: false, reason: 'invalid_format' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadBuf.toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_payload' };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_payload' };
  }

  const record = parsed as Record<string, unknown>;
  const { sub, tenantId, iat, exp } = record;

  if (typeof sub !== 'string' || !E2E_USER_ID_PATTERN.test(sub)) {
    return { ok: false, reason: 'invalid_subject' };
  }

  if (
    typeof tenantId !== 'string' ||
    tenantId !== expectedTenantId ||
    E2E_PROTECTED_TENANTS.has(tenantId) ||
    !config.allowedTenants.has(tenantId)
  ) {
    return { ok: false, reason: 'tenant_mismatch' };
  }

  if (
    typeof iat !== 'number' ||
    !Number.isSafeInteger(iat) ||
    iat <= 0 ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp) ||
    exp <= 0 ||
    exp <= iat
  ) {
    return { ok: false, reason: 'invalid_payload' };
  }

  if (exp - iat > E2E_TOKEN_MAX_TTL_SECONDS) {
    return { ok: false, reason: 'ttl_exceeded' };
  }

  const nowDate = now();
  if (!(nowDate instanceof Date) || !Number.isFinite(nowDate.getTime())) {
    return { ok: false, reason: 'invalid_payload' };
  }
  const nowSec = Math.floor(nowDate.getTime() / 1000);

  if (nowSec >= exp) {
    return { ok: false, reason: 'expired' };
  }

  if (iat > nowSec + E2E_TOKEN_MAX_FUTURE_IAT_SKEW_SECONDS) {
    return { ok: false, reason: 'invalid_payload' };
  }

  return {
    ok: true,
    userId: sub,
    tenantId,
    payload: { sub, tenantId, iat, exp },
  };
}

export const E2E_AWARE_VERIFIER_TAG = Symbol('e2eAwareLiffTokenVerifier');

export interface E2eAwareTokenVerifyParams {
  idToken: string;
  clientId: string;
  tenantId?: string;
}

export interface E2eAwareTokenVerifyResult {
  readonly ok: boolean;
  readonly userId?: string;
  readonly authSource?: 'liff' | 'e2e';
  readonly reason?: string;
}

export type TaggedE2eAwareTokenVerifier<
  TResult extends { readonly ok: boolean },
> = ((params: E2eAwareTokenVerifyParams) => Promise<TResult>) & {
  readonly [E2E_AWARE_VERIFIER_TAG]: true;
};

export function isE2eAwareTokenVerifier(fn: unknown): boolean {
  return typeof fn === 'function' && (fn as unknown as Record<symbol, unknown>)[E2E_AWARE_VERIFIER_TAG] === true;
}

export function createE2eAwareTokenVerifier<
  TResult extends
    | { readonly ok: true; readonly userId: string; readonly authSource?: 'liff' | 'e2e' }
    | { readonly ok: false; readonly reason: 'invalid_input' | 'invalid_token' | 'client_id_mismatch' | 'invalid_response' | 'timeout' | 'network_error' },
>({
  baseVerify,
  env = process.env,
  now = () => new Date(),
}: {
  baseVerify: (params: { idToken: string; clientId: string }) => Promise<TResult>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): TaggedE2eAwareTokenVerifier<TResult> {
  const verify = (async ({ idToken, clientId, tenantId }: E2eAwareTokenVerifyParams): Promise<TResult> => {
    if (isE2eTokenFormat(idToken)) {
      if (!tenantId) {
        return { ok: false, reason: 'invalid_token' } as TResult;
      }
      const verified = verifyE2eToken({
        token: idToken,
        expectedTenantId: tenantId,
        env,
        now,
      });
      if (!verified.ok) {
        return { ok: false, reason: 'invalid_token' } as TResult;
      }
      return {
        ok: true,
        userId: verified.userId,
        authSource: 'e2e',
      } as TResult;
    }

    const normalResult = await baseVerify({ idToken, clientId });
    if (!normalResult.ok) {
      return normalResult;
    }
    return {
      ok: true,
      userId: normalResult.userId,
      authSource: 'liff',
    } as TResult;
  }) as TaggedE2eAwareTokenVerifier<TResult>;

  Object.defineProperty(verify, E2E_AWARE_VERIFIER_TAG, {
    value: true,
    enumerable: false,
    writable: false,
  });

  return verify;
}

export interface E2eExecutionScope {
  readonly tenantId: string;
  readonly expectedResetEpoch?: string | null;
  readonly requireMonthlyPushEnabled?: boolean;
}

export class StaleE2eEpochError extends Error {
  readonly code = 'stale_e2e_epoch';

  constructor(message = 'E2E execution aborted due to stale resetEpoch or disabled state') {
    super(message);
    this.name = 'StaleE2eEpochError';
  }
}

export function isStaleE2eEpochError(error: unknown): error is StaleE2eEpochError {
  return error instanceof StaleE2eEpochError;
}

const e2eExecutionScopeStorage = new AsyncLocalStorage<E2eExecutionScope>();

export function runWithE2eExecutionScope<T>(
  scope: E2eExecutionScope,
  fn: () => Promise<T>,
): Promise<T> {
  return e2eExecutionScopeStorage.run(scope, fn);
}

export function getE2eExecutionScope(): E2eExecutionScope | undefined {
  return e2eExecutionScopeStorage.getStore();
}
