import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LIFF_SDK_URL = 'https://static.line-scdn.net/liff/edge/2/sdk.js';
export const E2E_TOKEN_PREFIX = 'e2e.';
export const E2E_AUTH_SECRET_MIN_LENGTH = 32;
export const E2E_TOKEN_MAX_TTL_SECONDS = 900;
export const E2E_USER_ID_PATTERN = /^Ue2e_[A-Za-z0-9_-]{1,64}(?![\s\S])/;
export const TENANT_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}(?![\s\S])/;
export const E2E_PROTECTED_TENANTS = new Set(['default', 'demo-salon']);

export const DEFAULT_BASE_URL = 'http://127.0.0.1:8080';
export const DEFAULT_TENANT_ID = 'e2e-test-salon';
export const DEFAULT_STAFF_USER_ID = 'Ue2e_staff_1';
export const DEFAULT_ARTIFACT_BASE_DIR = 'e2e-artifacts';

const JST_TIMEZONE = 'Asia/Tokyo';
const DAY_MS = 86_400_000;

/** @type {WeakMap<import('@playwright/test').Page, (route: import('@playwright/test').Route) => Promise<void>>} */
const activeLiffRouteHandlers = new WeakMap();

export function normalizeBaseUrl(rawValue) {
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
  const candidate = trimmed.length > 0 ? trimmed.replace(/\/+$/, '') : DEFAULT_BASE_URL;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Invalid E2E_BASE_URL: must be a valid http:// or https:// URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`E2E_BASE_URL must use http:// or https:// (received protocol "${parsed.protocol}")`);
  }

  return candidate;
}

export function loadE2eConfig(env = process.env) {
  const baseUrl = normalizeBaseUrl(env.E2E_BASE_URL);

  const authSecret = typeof env.E2E_AUTH_SECRET === 'string' ? env.E2E_AUTH_SECRET.trim() : '';
  if (authSecret.length < E2E_AUTH_SECRET_MIN_LENGTH) {
    throw new Error(
      `E2E_AUTH_SECRET is required and must be at least ${E2E_AUTH_SECRET_MIN_LENGTH} non-whitespace characters`,
    );
  }

  const rawTenantId = typeof env.E2E_TENANT_ID === 'string' ? env.E2E_TENANT_ID.trim() : '';
  const tenantId = rawTenantId.length > 0 ? rawTenantId : DEFAULT_TENANT_ID;
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    throw new Error(`Invalid E2E_TENANT_ID format: "${tenantId}"`);
  }
  if (E2E_PROTECTED_TENANTS.has(tenantId.toLowerCase())) {
    throw new Error(`Protected tenant "${tenantId}" is forbidden for E2E_TENANT_ID`);
  }

  const rawStaffUserId = typeof env.E2E_STAFF_USER_ID === 'string' ? env.E2E_STAFF_USER_ID.trim() : '';
  const staffUserId = rawStaffUserId.length > 0 ? rawStaffUserId : DEFAULT_STAFF_USER_ID;
  if (!E2E_USER_ID_PATTERN.test(staffUserId)) {
    throw new Error('Invalid E2E_STAFF_USER_ID: must match /^Ue2e_[A-Za-z0-9_-]{1,64}$/');
  }

  const rawArtifactDir = typeof env.E2E_ARTIFACT_DIR === 'string' ? env.E2E_ARTIFACT_DIR.trim() : '';
  const artifactBaseDir = rawArtifactDir.length > 0 ? rawArtifactDir : DEFAULT_ARTIFACT_BASE_DIR;
  const liffArtifactDir = path.join(artifactBaseDir, 'liff');

  return Object.freeze({
    baseUrl,
    authSecret,
    tenantId,
    staffUserId,
    artifactBaseDir,
    liffArtifactDir,
  });
}

export function signE2ePayload({ secret, payload }) {
  const trimmedSecret = typeof secret === 'string' ? secret.trim() : '';
  if (trimmedSecret.length < E2E_AUTH_SECRET_MIN_LENGTH) {
    throw new RangeError(`E2E auth secret must be at least ${E2E_AUTH_SECRET_MIN_LENGTH} characters`);
  }
  const payloadB64Url = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${E2E_TOKEN_PREFIX}${payloadB64Url}`;
  const sigB64Url = createHmac('sha256', trimmedSecret).update(signingInput, 'utf8').digest('base64url');
  return `${signingInput}.${sigB64Url}`;
}

export function issueE2eToken({
  secret,
  sub,
  tenantId,
  ttlSeconds = 600,
  now = () => new Date(),
  iat,
  exp,
}) {
  const trimmedSecret = typeof secret === 'string' ? secret.trim() : '';
  if (trimmedSecret.length < E2E_AUTH_SECRET_MIN_LENGTH) {
    throw new RangeError(`E2E auth secret must be at least ${E2E_AUTH_SECRET_MIN_LENGTH} characters`);
  }
  if (typeof sub !== 'string' || !E2E_USER_ID_PATTERN.test(sub)) {
    throw new TypeError('Invalid E2E subject userId');
  }
  if (
    typeof tenantId !== 'string'
    || !TENANT_ID_PATTERN.test(tenantId)
    || E2E_PROTECTED_TENANTS.has(tenantId.toLowerCase())
  ) {
    throw new TypeError('Invalid or protected E2E tenantId');
  }

  const effectiveIat = iat ?? Math.floor(now().getTime() / 1000);
  const effectiveExp = exp ?? (effectiveIat + ttlSeconds);
  if (
    !Number.isSafeInteger(effectiveIat)
    || !Number.isSafeInteger(effectiveExp)
    || effectiveIat <= 0
    || effectiveExp <= effectiveIat
    || effectiveExp - effectiveIat > E2E_TOKEN_MAX_TTL_SECONDS
  ) {
    throw new RangeError('Invalid E2E token timestamps or TTL');
  }

  return signE2ePayload({
    secret: trimmedSecret,
    payload: {
      sub,
      tenantId,
      iat: effectiveIat,
      exp: effectiveExp,
    },
  });
}

export function buildMockLiffSdkScript({
  idToken,
  userId,
  displayName = 'E2E Test User',
  isInClient = true,
  loggedIn = true,
}) {
  const configJson = JSON.stringify({
    idToken,
    userId,
    displayName,
    isInClient: Boolean(isInClient),
    loggedIn: Boolean(loggedIn),
  });

  return `(function () {
  var cfg = ${configJson};
  var state = {
    initialized: false,
    liffId: null,
    loggedIn: cfg.loggedIn,
    calls: {
      init: [],
      login: [],
      closeWindow: 0,
      openWindow: [],
    },
  };
  var resolveReady;
  var readyPromise = new Promise(function (resolve) {
    resolveReady = resolve;
  });

  window.__e2eLiffCalls = state.calls;
  window.liff = {
    ready: readyPromise,
    init: function (opts) {
      state.initialized = true;
      state.liffId = opts && typeof opts.liffId === 'string' ? opts.liffId : null;
      state.calls.init.push(state.liffId);
      if (resolveReady) {
        resolveReady();
        resolveReady = null;
      }
      return Promise.resolve();
    },
    isLoggedIn: function () {
      return Boolean(state.loggedIn);
    },
    login: function (opts) {
      state.calls.login.push(opts || null);
      state.loggedIn = true;
    },
    logout: function () {
      state.loggedIn = false;
    },
    getIDToken: function () {
      return state.loggedIn ? cfg.idToken : null;
    },
    getDecodedIDToken: function () {
      return state.loggedIn ? { sub: cfg.userId } : null;
    },
    getProfile: function () {
      return Promise.resolve({
        userId: cfg.userId,
        displayName: cfg.displayName,
        pictureUrl: '',
        statusMessage: '',
      });
    },
    getContext: function () {
      return {
        type: 'utou',
        userId: cfg.userId,
        liffId: state.liffId,
      };
    },
    isInClient: function () {
      return Boolean(cfg.isInClient);
    },
    closeWindow: function () {
      state.calls.closeWindow += 1;
    },
    openWindow: function (params) {
      state.calls.openWindow.push(params || null);
    },
    getOS: function () {
      return 'web';
    },
    getLanguage: function () {
      return 'ja';
    },
    getVersion: function () {
      return '2.24.0';
    },
    getLineVersion: function () {
      return '14.0.0';
    },
    isApiAvailable: function () {
      return true;
    },
  };
})();
`;
}

export function todayJst(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short',
    timeZone: JST_TIMEZONE,
  }).format(now);
}

export function shiftJstDate(dateStr, days) {
  const parsed = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(parsed)) {
    throw new TypeError(`Invalid date string: ${dateStr}`);
  }
  return new Date(parsed + days * DAY_MS).toISOString().slice(0, 10);
}

export function getJstHourMinute(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: JST_TIMEZONE,
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    hour: Number(map.hour),
    minute: Number(map.minute),
  };
}

/**
 * Picks deterministic, lead-time-safe slot dates/times in JST:
 * - Every slot is guaranteed to be > 90 minutes in the future (satisfies 60m lead time).
 * - slot1Date !== slot2Date so Customer A's date waitlist on slot1Date never collides with slot2.
 * - Whenever possible (all days except the last 3 hours of a month in JST), slot1Date is in the
 *   current JST month so the Admin Report UI opens directly to slot1's recovery month.
 */
export function pickSafeE2eSlotPlan(now = new Date()) {
  const today = todayJst(now);
  const currentMonth = today.slice(0, 7);
  const tomorrow = shiftJstDate(today, 1);
  const dayAfter = shiftJstDate(today, 2);

  if (tomorrow.slice(0, 7) === currentMonth) {
    return {
      today,
      currentMonth,
      slot1Date: tomorrow,
      slot1Time: '10:00',
      slot2Date: dayAfter,
      slot2Time: '14:00',
      slot3Date: dayAfter,
      slot3Time: '18:00',
      slot1Month: tomorrow.slice(0, 7),
    };
  }

  const { hour } = getJstHourMinute(now);
  if (hour <= 20) {
    const safeHour = String(hour + 2).padStart(2, '0');
    return {
      today,
      currentMonth,
      slot1Date: today,
      slot1Time: `${safeHour}:30`,
      slot2Date: tomorrow,
      slot2Time: '14:00',
      slot3Date: tomorrow,
      slot3Time: '18:00',
      slot1Month: today.slice(0, 7),
    };
  }

  return {
    today,
    currentMonth,
    slot1Date: tomorrow,
    slot1Time: '10:00',
    slot2Date: dayAfter,
    slot2Time: '14:00',
    slot3Date: dayAfter,
    slot3Time: '18:00',
    slot1Month: tomorrow.slice(0, 7),
  };
}

export function extractUrisFromMessages(messages) {
  const uris = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'uri' && typeof value === 'string') {
        uris.push(value);
      } else if (value && typeof value === 'object') {
        visit(value);
      }
    }
  };
  visit(messages);
  return uris;
}

export function extractTextsFromMessages(messages) {
  const texts = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'text' || key === 'altText' || key === 'label') && typeof value === 'string') {
        texts.push(value);
      } else if (value && typeof value === 'object') {
        visit(value);
      }
    }
  };
  visit(messages);
  return texts;
}

/**
 * Verifies that a captured Push log contains no forbidden PII strings (customer names, userIds)
 * in altText, LIFF URIs, and (when checkFullPayload is true) the entire Flex/text message JSON.
 * Error messages intentionally omit the matched PII value so secrets/PII are never logged.
 */
export function assertNoPiiInPushLog(
  log,
  { forbiddenValues = [], checkFullPayload = true, label = 'push log' } = {},
) {
  const targets = forbiddenValues.filter((val) => typeof val === 'string' && val.length > 0);
  if (targets.length === 0) return;

  const messages = Array.isArray(log?.messages) ? log.messages : [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (typeof msg?.altText === 'string') {
      for (let t = 0; t < targets.length; t += 1) {
        if (msg.altText.includes(targets[t])) {
          throw new Error(`${label}: forbidden PII pattern #${t} found in message[${i}].altText`);
        }
      }
    }
  }

  const uris = extractUrisFromMessages(messages);
  for (let i = 0; i < uris.length; i += 1) {
    for (let t = 0; t < targets.length; t += 1) {
      if (uris[i].includes(targets[t])) {
        throw new Error(`${label}: forbidden PII pattern #${t} found in URI #${i}`);
      }
    }
  }

  if (checkFullPayload) {
    const serialized = JSON.stringify(messages);
    for (let t = 0; t < targets.length; t += 1) {
      if (serialized.includes(targets[t])) {
        throw new Error(`${label}: forbidden PII pattern #${t} found in message payload`);
      }
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createStagingE2eClient(configInput = loadE2eConfig()) {
  const config = configInput;
  /** @type {string | null} */
  let resolvedBaseUrl = null;
  let serverClockOffsetMs = 0;

  async function resolveEffectiveBaseUrl() {
    if (resolvedBaseUrl) {
      return resolvedBaseUrl;
    }

    const probeUrl = `${config.baseUrl}/health`;
    let res;
    try {
      res = await fetch(probeUrl, {
        method: 'GET',
        redirect: 'follow',
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to reach E2E target health endpoint (${probeUrl}): ${reason}`);
    }

    if (!res.ok) {
      throw new Error(`Health endpoint returned HTTP ${res.status} at ${res.url}`);
    }

    const serverDateHeader = res.headers.get('date');
    if (serverDateHeader) {
      const serverMs = Date.parse(serverDateHeader);
      if (Number.isFinite(serverMs)) {
        serverClockOffsetMs = serverMs - Date.now();
      }
    }

    try {
      const finalUrl = new URL(res.url);
      if (finalUrl.protocol === 'http:' || finalUrl.protocol === 'https:') {
        const configured = new URL(config.baseUrl);
        const basePath = configured.pathname.replace(/\/+$/, '');
        resolvedBaseUrl = `${finalUrl.origin}${basePath}`;
        return resolvedBaseUrl;
      }
    } catch {
      // Fall back to configured baseUrl
    }

    resolvedBaseUrl = config.baseUrl;
    return resolvedBaseUrl;
  }

  function sinceNow(bufferMs = 5_000) {
    return new Date(Date.now() + serverClockOffsetMs - bufferMs).toISOString();
  }

  function issueToken(userId, options = {}) {
    return issueE2eToken({
      secret: config.authSecret,
      sub: userId,
      tenantId: options.tenantId ?? config.tenantId,
      ttlSeconds: options.ttlSeconds ?? 600,
    });
  }

  async function apiFetch(subPath, options = {}) {
    const {
      method = 'GET',
      userId,
      token,
      tenantId = config.tenantId,
      body,
      headers = {},
      expectStatus,
    } = options;

    const base = await resolveEffectiveBaseUrl();
    const url = subPath.startsWith('/api/')
      ? `${base}${subPath}`
      : `${base}/api/liff/${encodeURIComponent(tenantId)}${subPath.startsWith('/') ? subPath : `/${subPath}`}`;

    const reqHeaders = {
      Accept: 'application/json',
      ...headers,
    };

    if (typeof token === 'string' && token.length > 0) {
      reqHeaders.Authorization = `Bearer ${token}`;
    } else if (typeof userId === 'string' && userId.length > 0) {
      reqHeaders.Authorization = `Bearer ${issueToken(userId, { tenantId })}`;
    }

    const init = {
      method,
      headers: reqHeaders,
      redirect: 'follow',
    };

    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const response = await fetch(url, init);
    const text = await response.text();
    let json = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    if (expectStatus !== undefined) {
      const allowed = Array.isArray(expectStatus) ? expectStatus : [expectStatus];
      if (!allowed.includes(response.status)) {
        const errCode = typeof json?.error === 'string' ? json.error : 'unknown';
        throw new Error(
          `API ${method} ${subPath} expected status ${allowed.join('/')} but received ${response.status} (error=${errCode})`,
        );
      }
    }

    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      json,
      text,
    };
  }

  async function resetTenant() {
    const res = await apiFetch('/_e2e/reset', {
      method: 'POST',
      userId: config.staffUserId,
      expectStatus: 200,
    });
    if (!res.json || res.json.ok !== true) {
      throw new Error('POST /_e2e/reset did not return { ok: true }');
    }
    return res.json;
  }

  async function getPushLogs({ toUserId, since } = {}) {
    const params = new URLSearchParams();
    if (typeof toUserId === 'string' && toUserId.length > 0) {
      params.set('toUserId', toUserId);
    }
    if (since !== undefined && since !== null) {
      const serialized = since instanceof Date ? since.toISOString() : String(since);
      params.set('since', serialized);
    }
    const qs = params.toString();
    const res = await apiFetch(`/_e2e/push-logs${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      userId: config.staffUserId,
      expectStatus: 200,
    });
    return Array.isArray(res.json?.logs) ? res.json.logs : [];
  }

  async function waitForPushLog({
    toUserId,
    since,
    predicate = () => true,
    timeoutMs = 45_000,
    pollIntervalMs = 500,
    description = 'matching push log',
  } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastCount = 0;

    while (true) {
      const logs = await getPushLogs({ toUserId, since });
      lastCount = logs.length;
      const matched = logs.find((entry) => predicate(entry));
      if (matched) {
        return matched;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${description} (observed ${lastCount} push log(s))`,
        );
      }
      await sleep(pollIntervalMs);
    }
  }

  async function triggerE2eAction(
    payload,
    { retryOnBusy = false, maxBusyRetries = 12, retryDelayMs = 500 } = {},
  ) {
    let attempt = 0;
    while (true) {
      const res = await apiFetch('/_e2e/trigger', {
        method: 'POST',
        userId: config.staffUserId,
        body: payload,
        expectStatus: 200,
      });
      if (
        retryOnBusy
        && res.json?.result?.status === 'busy'
        && attempt < maxBusyRetries
      ) {
        attempt += 1;
        await sleep(retryDelayMs);
        continue;
      }
      return res.json;
    }
  }

  async function buildLiffUrl(query = '') {
    const base = await resolveEffectiveBaseUrl();
    const normalizedQuery = query
      ? (query.startsWith('?') ? query : `?${query}`)
      : '';
    return `${base}/liff/${encodeURIComponent(config.tenantId)}${normalizedQuery}`;
  }

  async function installLiffMock(
    page,
    { userId, displayName = 'E2E Test User', isInClient = true, loggedIn = true } = {},
  ) {
    const previous = activeLiffRouteHandlers.get(page);
    if (previous) {
      await page.unroute(LIFF_SDK_URL, previous);
      activeLiffRouteHandlers.delete(page);
    }

    const handler = async (route) => {
      const idToken = loggedIn ? issueToken(userId) : '';
      const body = buildMockLiffSdkScript({
        idToken,
        userId,
        displayName,
        isInClient,
        loggedIn,
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        headers: {
          'cache-control': 'no-store',
        },
        body,
      });
    };

    await page.route(LIFF_SDK_URL, handler);
    activeLiffRouteHandlers.set(page, handler);

    return async function dispose() {
      if (activeLiffRouteHandlers.get(page) === handler) {
        await page.unroute(LIFF_SDK_URL, handler);
        activeLiffRouteHandlers.delete(page);
      }
    };
  }

  function ensureLiffArtifactDir() {
    fs.mkdirSync(config.liffArtifactDir, { recursive: true });
    return config.liffArtifactDir;
  }

  return {
    config,
    resolveEffectiveBaseUrl,
    sinceNow,
    issueToken,
    apiFetch,
    resetTenant,
    getPushLogs,
    waitForPushLog,
    triggerE2eAction,
    buildLiffUrl,
    installLiffMock,
    ensureLiffArtifactDir,
  };
}
