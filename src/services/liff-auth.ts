import type { Context, MiddlewareHandler } from 'hono';
import {
  isE2eAwareTokenVerifier,
  isE2eTenantAllowed,
  isE2eTokenFormat,
  verifyE2eToken,
} from './e2e-auth.js';
import { tryResolveLiffConfig } from './liff-config.js';
import { isStaffUser } from './staff-auth.js';

export const LINE_OAUTH_VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify';
export const DEFAULT_LINE_VERIFY_TIMEOUT_MS = 10_000;

const BEARER_HEADER_PATTERN = /^Bearer[ \t]+([\x21-\x7e]{1,16384})(?![\s\S])/i;
const MAX_TIMEOUT_MS = 2_147_483_647;

export type VerifyLiffIdTokenFailureReason =
  | 'invalid_input'
  | 'invalid_token'
  | 'client_id_mismatch'
  | 'invalid_response'
  | 'timeout'
  | 'network_error';

export type LiffAuthSource = 'liff' | 'e2e';

export type VerifyLiffIdTokenResult =
  | { readonly ok: true; readonly userId: string; readonly authSource?: LiffAuthSource }
  | { readonly ok: false; readonly reason: VerifyLiffIdTokenFailureReason };

export interface LiffVerifierOptions {
  fetch?: typeof fetch;
  verifyUrl?: string;
  timeoutMs?: number;
}

export interface VerifyLiffIdTokenParams extends LiffVerifierOptions {
  idToken: string;
  clientId: string;
}

export interface LiffAuthContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly liffId: string;
  readonly loginChannelId: string;
  readonly isStaff: boolean;
  readonly isE2eAuth: boolean;
  readonly authSource: LiffAuthSource;
}

export interface LiffAuthVariables {
  liffAuth: LiffAuthContext;
  liffUserId: string;
  tenantId: string;
}

export type LiffAuthEnv = {
  Variables: LiffAuthVariables;
};

export interface LiffAuthMiddlewareOptions extends LiffVerifierOptions {
  env?: NodeJS.ProcessEnv;
  tenantParam?: string;
  resolveTenantId?: (c: Context) => string | undefined;
  verifyToken?: (params: { idToken: string; clientId: string; tenantId?: string }) => Promise<VerifyLiffIdTokenResult>;
  now?: () => Date;
}

export interface StaffAuthMiddlewareOptions {
  env?: NodeJS.ProcessEnv;
  tenantParam?: string;
  resolveTenantId?: (c: Context) => string | undefined;
}

function assertTimeoutMs(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError('Invalid LINE verify timeout');
  }
}

export function parseBearerToken(authorizationHeader: string | undefined): string | null {
  if (typeof authorizationHeader !== 'string') return null;
  const match = BEARER_HEADER_PATTERN.exec(authorizationHeader);
  return match ? match[1] : null;
}

export function createLiffIdTokenVerifier({
  fetch: fetchRequest = globalThis.fetch,
  verifyUrl = LINE_OAUTH_VERIFY_URL,
  timeoutMs = DEFAULT_LINE_VERIFY_TIMEOUT_MS,
}: LiffVerifierOptions = {}) {
  assertTimeoutMs(timeoutMs);
  const endpoint = new URL(verifyUrl);

  return async function verify({
    idToken,
    clientId,
  }: {
    idToken: string;
    clientId: string;
  }): Promise<VerifyLiffIdTokenResult> {
    if (
      typeof idToken !== 'string' ||
      idToken.trim().length === 0 ||
      typeof clientId !== 'string' ||
      clientId.trim().length === 0
    ) {
      return { ok: false, reason: 'invalid_input' };
    }

    const body = new URLSearchParams({
      id_token: idToken,
      client_id: clientId,
    }).toString();

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    const timeout = new Promise<VerifyLiffIdTokenResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);
    });

    const request = (async (): Promise<VerifyLiffIdTokenResult> => {
      let response: Response;
      try {
        response = await fetchRequest(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
          redirect: 'error',
          signal: controller.signal,
        });
      } catch {
        return { ok: false, reason: timedOut || controller.signal.aborted ? 'timeout' : 'network_error' };
      }

      if (response.status !== 200) {
        // Never read, log, or surface LINE verify error response bodies.
        void response.body?.cancel().catch(() => {});
        return { ok: false, reason: 'invalid_token' };
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return { ok: false, reason: timedOut || controller.signal.aborted ? 'timeout' : 'invalid_response' };
      }

      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return { ok: false, reason: 'invalid_response' };
      }

      const record = payload as Record<string, unknown>;
      if (record.aud !== undefined && record.aud !== clientId) {
        return { ok: false, reason: 'client_id_mismatch' };
      }

      const sub = record.sub;
      if (typeof sub !== 'string' || sub.trim().length === 0) {
        return { ok: false, reason: 'invalid_response' };
      }

      return { ok: true, userId: sub };
    })();

    // Prevent unhandled rejections if the timeout wins while fetch/json rejects later.
    request.catch(() => {});

    try {
      return await Promise.race([timeout, request]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function verifyLiffIdToken({
  idToken,
  clientId,
  fetch: fetchRequest,
  verifyUrl,
  timeoutMs,
}: VerifyLiffIdTokenParams): Promise<VerifyLiffIdTokenResult> {
  const verify = createLiffIdTokenVerifier({
    fetch: fetchRequest,
    verifyUrl,
    timeoutMs,
  });
  return verify({ idToken, clientId });
}

export function isAuthorizedStaff(
  tenantId: string,
  userId: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isStaffUser(tenantId, userId, env);
}

export function getLiffAuth(c: Context<LiffAuthEnv>): LiffAuthContext | undefined {
  return c.get('liffAuth');
}

function authErrorResponse(
  c: Context,
  status: 400 | 401 | 403 | 404 | 503,
  error: string,
): Response {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  return c.json({ error }, status);
}

export function requireLiffAuth(
  options: LiffAuthMiddlewareOptions = {},
): MiddlewareHandler<LiffAuthEnv> {
  const {
    env = process.env,
    tenantParam = 'tenantId',
    resolveTenantId,
    verifyToken,
    fetch: fetchRequest,
    verifyUrl,
    timeoutMs,
    now = () => new Date(),
  } = options;

  const verify = verifyToken ?? createLiffIdTokenVerifier({
    fetch: fetchRequest,
    verifyUrl,
    timeoutMs,
  });

  return async (c, next) => {
    const rawTenantId = resolveTenantId ? resolveTenantId(c) : c.req.param(tenantParam);
    const idToken = parseBearerToken(c.req.header('authorization'));
    if (isE2eTokenFormat(idToken) && !isE2eTenantAllowed(rawTenantId, env)) {
      return authErrorResponse(c, 401, 'unauthorized');
    }

    const configResult = tryResolveLiffConfig(rawTenantId, env);
    if (!configResult.ok) {
      if (configResult.kind === 'invalid_tenant') {
        return authErrorResponse(c, 400, 'invalid_tenant');
      }
      if (configResult.kind === 'missing_liff_id') {
        return authErrorResponse(c, 404, 'liff_not_configured');
      }
      return authErrorResponse(c, 503, 'liff_misconfigured');
    }

    if (!idToken) {
      return authErrorResponse(c, 401, 'unauthorized');
    }

    const tenantId = configResult.config.tenantId;
    let verified: VerifyLiffIdTokenResult;
    let authSource: LiffAuthSource = 'liff';

    if (isE2eTokenFormat(idToken)) {
      if (isE2eAwareTokenVerifier(verify)) {
        verified = await verify({
          idToken,
          clientId: configResult.config.loginChannelId,
          tenantId,
        });
      } else {
        const e2eVerified = verifyE2eToken({
          token: idToken,
          expectedTenantId: tenantId,
          env,
          now,
        });
        verified = e2eVerified.ok
          ? { ok: true, userId: e2eVerified.userId, authSource: 'e2e' }
          : { ok: false, reason: 'invalid_token' };
      }

      if (!verified.ok || verified.authSource !== 'e2e' || !isE2eTenantAllowed(tenantId, env)) {
        return authErrorResponse(c, 401, 'unauthorized');
      }
      authSource = 'e2e';
    } else {
      verified = await verify({
        idToken,
        clientId: configResult.config.loginChannelId,
        tenantId,
      });
      if (!verified.ok) {
        return authErrorResponse(c, 401, 'unauthorized');
      }
      authSource = 'liff';
    }

    const isStaff = isAuthorizedStaff(tenantId, verified.userId, env);
    const authContext: LiffAuthContext = {
      tenantId,
      userId: verified.userId,
      liffId: configResult.config.liffId,
      loginChannelId: configResult.config.loginChannelId,
      isStaff,
      isE2eAuth: authSource === 'e2e',
      authSource,
    };

    c.set('liffAuth', authContext);
    c.set('liffUserId', verified.userId);
    c.set('tenantId', tenantId);

    await next();
  };
}

export function requireStaffAuth(
  options: StaffAuthMiddlewareOptions = {},
): MiddlewareHandler<LiffAuthEnv> {
  const {
    env = process.env,
    tenantParam = 'tenantId',
    resolveTenantId,
  } = options;

  return async (c, next) => {
    const auth = c.get('liffAuth');
    if (!auth) {
      return authErrorResponse(c, 401, 'unauthorized');
    }

    const routeTenantId = resolveTenantId ? resolveTenantId(c) : c.req.param(tenantParam);
    if (routeTenantId !== undefined && routeTenantId !== auth.tenantId) {
      return authErrorResponse(c, 403, 'forbidden');
    }

    if (!isAuthorizedStaff(auth.tenantId, auth.userId, env)) {
      return authErrorResponse(c, 403, 'forbidden');
    }

    await next();
  };
}
