import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LIFF_SDK_URL = 'https://static.line-scdn.net/liff/edge/2/sdk.js';
export const LIFF_BASE_ORIGIN = 'https://liff.line.me';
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
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

const JST_TIMEZONE = 'Asia/Tokyo';
const DAY_MS = 86_400_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);
const RAW_ORIGIN_PATTERN = /^https?:\/\/[^/\\?#@\s]+(?:\/)?(?![\s\S])/i;

// Same-day Slot 1 requires: 60m auto-close lead + 30m escalation delay + 45m setup buffer = 135m.
const MIN_SAME_DAY_SLOT1_HEADROOM_MINUTES = 135;
const SAME_DAY_SLOT1_HOUR = 23;
const SAME_DAY_SLOT1_MINUTE = 30;
const SAME_DAY_SLOT1_TOTAL_MINUTES = SAME_DAY_SLOT1_HOUR * 60 + SAME_DAY_SLOT1_MINUTE;

/** @type {WeakMap<import('@playwright/test').Page, (route: import('@playwright/test').Route) => Promise<void>>} */
const activeLiffRouteHandlers = new WeakMap();
/** @type {WeakMap<import('@playwright/test').Page, string[]>} */
const blockedSdkAttemptsByPage = new WeakMap();

export function isLoopbackHostname(hostname) {
  return typeof hostname === 'string' && LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function normalizeBaseUrl(rawValue) {
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
  const candidate = trimmed.length > 0 ? trimmed : DEFAULT_BASE_URL;

  // Inspect raw string BEFORE new URL(...) so URL normalization cannot silently strip
  // forbidden syntax such as "/a/..", "\a\..", "https://@host", "/?", "/#", or "//".
  if (candidate.includes('\\')) {
    throw new Error('E2E_BASE_URL must not contain backslashes ("\\")');
  }
  if (candidate.includes('@')) {
    throw new Error('E2E_BASE_URL must not contain credentials/userinfo ("@")');
  }
  if (candidate.includes('?')) {
    throw new Error('E2E_BASE_URL must not contain query parameters ("?")');
  }
  if (candidate.includes('#')) {
    throw new Error('E2E_BASE_URL must not contain hash fragments ("#")');
  }
  if (!RAW_ORIGIN_PATTERN.test(candidate)) {
    throw new Error(
      'E2E_BASE_URL must be a bare http:// or https:// origin (optional single trailing "/" only, no path/query/hash/userinfo)',
    );
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Invalid E2E_BASE_URL: must be a valid http:// or https:// origin');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`E2E_BASE_URL must use http:// or https:// (received protocol "${parsed.protocol}")`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('E2E_BASE_URL must not contain credentials/userinfo');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('E2E_BASE_URL must not contain query parameters or hash fragments');
  }
  if (parsed.pathname !== '/') {
    throw new Error('E2E_BASE_URL must be an origin without a path');
  }
  if (parsed.hostname.toLowerCase().includes('prod')) {
    throw new Error('E2E_BASE_URL must not target a production hostname');
  }

  return parsed.origin;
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
 * - Slot 1 always has >= 135 minutes of headroom (60m auto-close lead + 30m escalation delay + 45m setup buffer),
 *   so previewSlotRefillRecipients always counts both date and flex waitlist recipients consistently.
 * - slot1Date !== slot2Date so Customer A's date waitlist on slot1Date never collides with slot2/slot2b.
 * - On the last day of a month, uses today 23:30 JST when >= 135m headroom remains (<= 21:15 JST);
 *   otherwise safely selects tomorrow 14:00 JST (next month).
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
      slot2bDate: dayAfter,
      slot2bTime: '16:00',
      slot3Date: dayAfter,
      slot3Time: '18:00',
      slot1Month: tomorrow.slice(0, 7),
    };
  }

  const { hour, minute } = getJstHourMinute(now);
  const nowMinutes = hour * 60 + minute;
  if (SAME_DAY_SLOT1_TOTAL_MINUTES - nowMinutes >= MIN_SAME_DAY_SLOT1_HEADROOM_MINUTES) {
    const slot1Time = `${String(SAME_DAY_SLOT1_HOUR).padStart(2, '0')}:${String(SAME_DAY_SLOT1_MINUTE).padStart(2, '0')}`;
    return {
      today,
      currentMonth,
      slot1Date: today,
      slot1Time,
      slot2Date: tomorrow,
      slot2Time: '14:00',
      slot2bDate: tomorrow,
      slot2bTime: '16:00',
      slot3Date: tomorrow,
      slot3Time: '18:00',
      slot1Month: today.slice(0, 7),
    };
  }

  return {
    today,
    currentMonth,
    slot1Date: tomorrow,
    slot1Time: '14:00',
    slot2Date: dayAfter,
    slot2Time: '14:00',
    slot2bDate: dayAfter,
    slot2bTime: '16:00',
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

export function extractUriActionsFromMessages(messages) {
  const actions = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node.type === 'uri' && typeof node.uri === 'string') {
      actions.push({
        type: node.type,
        label: typeof node.label === 'string' ? node.label : '',
        uri: node.uri,
      });
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        visit(value);
      }
    }
  };
  visit(messages);
  return actions;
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
 * Strictly parses a Flex URI button action with `new URL(...)` and validates:
 * - action type === 'uri' and label matches expectedLabel
 * - origin === 'https://liff.line.me'
 * - pathname === `/${expectedLiffId}`
 * - decoded query parameters match expectedParams exactly (no extra/missing keys)
 */
export function assertLiffActionUri(
  messages,
  { expectedLiffId, expectedLabel, expectedParams = {}, label = 'LIFF URI action' },
) {
  const actions = extractUriActionsFromMessages(messages);
  const matching = actions.filter((action) => action.label === expectedLabel);
  if (matching.length === 0) {
    throw new Error(`${label}: missing URI action with label "${expectedLabel}"`);
  }

  const expectedEntries = Object.entries(expectedParams);
  let lastMismatch = 'unknown';

  for (const action of matching) {
    let parsed;
    try {
      parsed = new URL(action.uri);
    } catch {
      lastMismatch = 'unparseable URL';
      continue;
    }
    if (parsed.origin !== LIFF_BASE_ORIGIN) {
      lastMismatch = `unexpected origin "${parsed.origin}"`;
      continue;
    }
    if (parsed.pathname !== `/${expectedLiffId}`) {
      lastMismatch = `unexpected pathname "${parsed.pathname}"`;
      continue;
    }
    if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
      lastMismatch = 'unexpected userinfo or hash';
      continue;
    }
    const actualKeys = Array.from(parsed.searchParams.keys());
    if (actualKeys.length !== expectedEntries.length) {
      lastMismatch = `unexpected query key count (${actualKeys.length} vs ${expectedEntries.length})`;
      continue;
    }
    let paramsOk = true;
    for (const [key, expectedVal] of expectedEntries) {
      const actualVal = parsed.searchParams.get(key);
      if (actualVal !== expectedVal) {
        lastMismatch = `query param "${key}" mismatch`;
        paramsOk = false;
        break;
      }
    }
    if (paramsOk) {
      return parsed;
    }
  }

  throw new Error(`${label}: no matching LIFF URI for "${expectedLabel}" (${lastMismatch})`);
}

function decodeUriIteratively(raw, maxRounds = 3) {
  const variants = [raw];
  let current = raw;
  for (let i = 0; i < maxRounds; i += 1) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      variants.push(decoded);
      current = decoded;
    } catch {
      break;
    }
  }
  return variants;
}

function collectUriInspectableStrings(uri) {
  const strings = [...decodeUriIteratively(uri)];
  try {
    const parsed = new URL(uri);
    strings.push(...decodeUriIteratively(parsed.pathname));
    strings.push(...decodeUriIteratively(parsed.search));
    strings.push(...decodeUriIteratively(parsed.hash));
    for (const [k, v] of parsed.searchParams.entries()) {
      strings.push(...decodeUriIteratively(k));
      strings.push(...decodeUriIteratively(v));
    }
  } catch {
    // Keep raw + decoded variants
  }
  return strings;
}

function buildEncodedNeedles(target) {
  const needles = [target];
  try {
    const encoded = encodeURIComponent(target);
    if (encoded !== target) {
      needles.push(encoded);
      needles.push(encoded.toLowerCase());
    }
  } catch {
    // Ignore encoding edge cases
  }
  return needles;
}

function containsAnyNeedle(haystack, needles) {
  const lowerHaystack = haystack.toLowerCase();
  for (const needle of needles) {
    if (haystack.includes(needle) || lowerHaystack.includes(needle.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies that a captured Push log contains no forbidden PII strings (customer names, phone numbers,
 * userIds) in altText, LIFF URIs (both raw and percent-decoded), and (when checkFullPayload is true)
 * the entire Flex/text message JSON. Error messages never print the matched PII value.
 */
export function assertNoPiiInPushLog(
  log,
  { forbiddenValues = [], checkFullPayload = true, label = 'push log' } = {},
) {
  const targets = forbiddenValues
    .filter((val) => typeof val === 'string' && val.length > 0)
    .map((val) => buildEncodedNeedles(val));
  if (targets.length === 0) return;

  const messages = Array.isArray(log?.messages) ? log.messages : [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (typeof msg?.altText === 'string') {
      const variants = decodeUriIteratively(msg.altText);
      for (let t = 0; t < targets.length; t += 1) {
        if (variants.some((v) => containsAnyNeedle(v, targets[t]))) {
          throw new Error(`${label}: forbidden PII pattern #${t} found in message[${i}].altText`);
        }
      }
    }
  }

  const uris = extractUrisFromMessages(messages);
  for (let i = 0; i < uris.length; i += 1) {
    const inspectables = collectUriInspectableStrings(uris[i]);
    for (let t = 0; t < targets.length; t += 1) {
      if (inspectables.some((str) => containsAnyNeedle(str, targets[t]))) {
        throw new Error(`${label}: forbidden PII pattern #${t} found in URI #${i}`);
      }
    }
  }

  if (checkFullPayload) {
    const serialized = JSON.stringify(messages);
    const decodedVariants = decodeUriIteratively(serialized);
    for (let t = 0; t < targets.length; t += 1) {
      if (decodedVariants.some((v) => containsAnyNeedle(v, targets[t]))) {
        throw new Error(`${label}: forbidden PII pattern #${t} found in message payload`);
      }
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientFetchError(error) {
  if (!error) return false;
  if (error.transient === true) return true;
  if (error.name === 'TimeoutError' || error.name === 'AbortError' || error.name === 'TypeError') {
    return true;
  }
  return false;
}

function createTransientError(message, status) {
  const err = new Error(message);
  err.transient = true;
  if (status !== undefined) err.status = status;
  return err;
}

function validateSameHostHttpsUpgrade(configuredUrl, locationHeader) {
  if (typeof locationHeader !== 'string' || locationHeader.trim().length === 0) {
    throw new Error('Redirect response from /health is missing Location header');
  }
  let target;
  try {
    target = new URL(locationHeader, configuredUrl.origin);
  } catch {
    throw new Error('Redirect response from /health contains an invalid Location URL');
  }
  if (target.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS redirect from /health (protocol=${target.protocol})`);
  }
  if (target.username !== '' || target.password !== '') {
    throw new Error('Refusing redirect with credentials/userinfo');
  }
  if (target.hostname.toLowerCase() !== configuredUrl.hostname.toLowerCase()) {
    throw new Error('Refusing cross-host redirect from /health');
  }
  if (target.hostname.toLowerCase().includes('prod')) {
    throw new Error('Refusing redirect to a production hostname');
  }
  if (target.pathname !== '/health' || target.search !== '' || target.hash !== '') {
    throw new Error('Refusing redirect from /health to unexpected path/query/hash');
  }
  return target.origin;
}

const HTTP_DATE_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HTTP_DATE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IMF_FIXDATE_RE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

/**
 * Strictly parses an RFC 9110 §5.6.7 / RFC 5322 §3.3 IMF-fixdate HTTP Date header value.
 * Rejects years < 1900, ISO 8601, leading/trailing whitespace, out-of-range times,
 * non-23:59 leap seconds, nonexistent calendar dates, and mismatched weekdays by returning null.
 * Allows positive leap second 23:59:60 GMT (mapped to 23:59:59 UTC epoch ms for JS Date).
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseHttpDateHeader(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = IMF_FIXDATE_RE.exec(raw);
  if (!match) {
    return null;
  }
  const [, weekdayStr, dayStr, monthStr, yearStr, hourStr, minuteStr, secondStr] = match;
  const day = Number(dayStr);
  const monthIndex = HTTP_DATE_MONTHS.indexOf(monthStr);
  const year = Number(yearStr);
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const second = Number(secondStr);

  const isValidLeapSecond = second === 60 && hour === 23 && minute === 59;
  if (
    year < 1900
    || monthIndex < 0
    || day < 1
    || day > 31
    || hour > 23
    || minute > 59
    || (second > 59 && !isValidLeapSecond)
  ) {
    return null;
  }

  const effectiveSecond = second === 60 ? 59 : second;
  const utcMs = Date.UTC(year, monthIndex, day, hour, minute, effectiveSecond);
  if (!Number.isFinite(utcMs)) {
    return null;
  }
  const dt = new Date(utcMs);
  if (
    dt.getUTCFullYear() !== year
    || dt.getUTCMonth() !== monthIndex
    || dt.getUTCDate() !== day
    || dt.getUTCHours() !== hour
    || dt.getUTCMinutes() !== minute
    || dt.getUTCSeconds() !== effectiveSecond
  ) {
    return null;
  }
  if (HTTP_DATE_WEEKDAYS[dt.getUTCDay()] !== weekdayStr) {
    return null;
  }
  return utcMs;
}

export function createStagingE2eClient(
  configInput = loadE2eConfig(),
  { fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {},
) {
  const config = configInput;
  /** @type {string | null} */
  let resolvedBaseUrl = null;
  let serverClockOffsetMs = 0;
  let serverClockSynced = false;
  const MAX_BACKWARD_CLOCK_STEP_MS = 60_000;

  function updateServerClockOffset(headers, { force = false } = {}) {
    const serverDateHeader = headers?.get?.('date');
    const serverMs = parseHttpDateHeader(serverDateHeader);
    // Only sync client clock offset for positive Unix timestamps (>= 1970-01-01T00:00:01Z)
    // so historical 1900-1969 IMF-fixdates can never produce non-positive E2E token iat values.
    if (serverMs === null || serverMs < 1000) {
      return false;
    }
    const nowMs = Date.now();
    if (!force && serverClockSynced) {
      const expectedServerNowMs = nowMs + serverClockOffsetMs;
      // Guard initialized auth clock against anomalous backward jumps (>60s) from stale/past
      // Date headers (e.g. historical leap-second dates) so subsequent requests and afterAll
      // cleanup never fail with HTTP 401.
      if (serverMs < expectedServerNowMs - MAX_BACKWARD_CLOCK_STEP_MS) {
        return false;
      }
    }
    serverClockOffsetMs = serverMs - nowMs;
    serverClockSynced = true;
    return true;
  }

  function serverNow() {
    return new Date(Date.now() + serverClockOffsetMs);
  }

  function getServerClockOffsetMs() {
    return serverClockOffsetMs;
  }

  function sinceNow(bufferMs = 5_000) {
    return new Date(Date.now() + serverClockOffsetMs - bufferMs).toISOString();
  }

  async function resolveEffectiveBaseUrl() {
    if (resolvedBaseUrl) {
      return resolvedBaseUrl;
    }

    const configured = new URL(config.baseUrl);
    const loopback = isLoopbackHostname(configured.hostname);
    const probeUrl = `${configured.origin}/health`;

    let res;
    try {
      res = await fetch(probeUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to reach E2E target health endpoint (${probeUrl}): ${reason}`);
    }

    if (REDIRECT_STATUSES.has(res.status)) {
      if (configured.protocol !== 'http:') {
        throw new Error(`Refusing unexpected ${res.status} redirect on HTTPS E2E_BASE_URL /health`);
      }
      const upgradedOrigin = validateSameHostHttpsUpgrade(configured, res.headers.get('location'));
      let upgradedRes;
      try {
        upgradedRes = await fetch(`${upgradedOrigin}/health`, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(fetchTimeoutMs),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to reach upgraded HTTPS health endpoint (${upgradedOrigin}/health): ${reason}`);
      }
      if (!upgradedRes.ok) {
        throw new Error(`Upgraded HTTPS health endpoint returned HTTP ${upgradedRes.status}`);
      }
      updateServerClockOffset(upgradedRes.headers, { force: true });
      resolvedBaseUrl = upgradedOrigin;
      return resolvedBaseUrl;
    }

    if (configured.protocol === 'http:' && !loopback) {
      throw new Error(
        'Refusing plaintext HTTP for non-loopback E2E_BASE_URL (must use https:// or redirect to same-host https://)',
      );
    }

    if (!res.ok) {
      throw new Error(`Health endpoint returned HTTP ${res.status} at ${probeUrl}`);
    }

    updateServerClockOffset(res.headers, { force: true });
    resolvedBaseUrl = configured.origin;
    return resolvedBaseUrl;
  }

  async function resyncClockFromHealth() {
    try {
      const base = await resolveEffectiveBaseUrl();
      const res = await fetch(`${base}/health`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
      if (!res.ok) {
        return false;
      }
      return updateServerClockOffset(res.headers, { force: true });
    } catch {
      return false;
    }
  }

  function issueToken(userId, options = {}) {
    return issueE2eToken({
      secret: config.authSecret,
      sub: userId,
      tenantId: options.tenantId ?? config.tenantId,
      ttlSeconds: options.ttlSeconds ?? 600,
      now: options.now ?? serverNow,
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
      timeoutMs = fetchTimeoutMs,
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
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    };

    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const response = await fetch(url, init);
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`API ${method} ${subPath} received unexpected redirect HTTP ${response.status}`);
    }
    if (response.ok) {
      updateServerClockOffset(response.headers);
    }

    const rawDateHeader = response.headers.get('date');
    const responseDateHeader = typeof rawDateHeader === 'string' && rawDateHeader.length > 0
      ? rawDateHeader
      : null;
    const responseDateMs = parseHttpDateHeader(rawDateHeader);

    const text = await response.text();
    let json = null;
    let jsonParseError = false;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
        jsonParseError = true;
      }
    }

    if (expectStatus !== undefined) {
      const allowed = Array.isArray(expectStatus) ? expectStatus : [expectStatus];
      if (!allowed.includes(response.status)) {
        const errCode = typeof json?.error === 'string' ? json.error : 'unknown';
        const message = `API ${method} ${subPath} expected status ${allowed.join('/')} but received ${response.status} (error=${errCode})`;
        if (response.status >= 500) {
          throw createTransientError(message, response.status);
        }
        throw new Error(message);
      }
    }

    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      responseDateHeader,
      responseDateMs,
      json,
      jsonParseError,
      text,
    };
  }

  async function resetTenant({ maxAttempts = 4, baseDelayMs = 500 } = {}) {
    let lastError;
    let resyncedAfter401 = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await apiFetch('/_e2e/reset', {
          method: 'POST',
          userId: config.staffUserId,
          expectStatus: [200, 401],
        });
        if (res.status === 401) {
          const errCode = typeof res.json?.error === 'string' ? res.json.error : 'unknown';
          if (!resyncedAfter401 && attempt < maxAttempts) {
            let synced = false;
            let healthAttempt = 0;
            while (attempt < maxAttempts) {
              healthAttempt += 1;
              if (await resyncClockFromHealth()) {
                synced = true;
                break;
              }
              attempt += 1;
              if (attempt < maxAttempts) {
                await sleep(baseDelayMs * healthAttempt);
              }
            }
            if (synced) {
              resyncedAfter401 = true;
              continue;
            }
            throw new Error(
              `API POST /_e2e/reset expected status 200 but received 401 (error=${errCode}; clock resync via /health failed)`,
            );
          }
          throw new Error(`API POST /_e2e/reset expected status 200 but received 401 (error=${errCode})`);
        }
        if (res.jsonParseError || !res.json || res.json.ok !== true) {
          throw new Error('POST /_e2e/reset returned invalid JSON or ok !== true');
        }
        return res.json;
      } catch (error) {
        lastError = error;
        if (!isTransientFetchError(error) || attempt >= maxAttempts) {
          throw error;
        }
        await sleep(baseDelayMs * attempt);
      }
    }
    throw lastError;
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
    if (res.jsonParseError || !res.json || !Array.isArray(res.json.logs)) {
      throw new Error('GET /_e2e/push-logs returned malformed JSON or non-array logs');
    }
    return res.json.logs;
  }

  async function waitForPushLog({
    toUserId,
    since,
    predicate = () => true,
    timeoutMs = 75_000,
    pollIntervalMs = 500,
    description = 'matching push log',
  } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastCount = 0;
    let transientErrors = 0;

    while (true) {
      try {
        const logs = await getPushLogs({ toUserId, since });
        lastCount = logs.length;
        const matched = logs.find((entry) => predicate(entry));
        if (matched) {
          return matched;
        }
      } catch (error) {
        if (!isTransientFetchError(error)) {
          throw error;
        }
        transientErrors += 1;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for ${description} (observed ${lastCount} push log(s), transientErrors=${transientErrors})`,
        );
      }
      await sleep(pollIntervalMs);
    }
  }

  async function triggerE2eAction(
    payload,
    {
      retryOnBusy = false,
      retryOnNotFound = false,
      maxRetries = 80,
      retryDelayMs = 500,
    } = {},
  ) {
    let attempt = 0;
    while (true) {
      try {
        const res = await apiFetch('/_e2e/trigger', {
          method: 'POST',
          userId: config.staffUserId,
          body: payload,
          expectStatus: 200,
        });
        if (res.jsonParseError || !res.json || res.json.ok !== true) {
          throw new Error(`POST /_e2e/trigger (${payload?.action}) returned invalid JSON or ok !== true`);
        }
        const status = res.json?.result?.status;
        const reason = res.json?.result?.reason;
        const shouldRetryBusy = retryOnBusy && (status === 'busy' || status === 'not_due');
        const shouldRetryNotFound = retryOnNotFound && status === 'skipped' && reason === 'dispatch_not_found';
        if ((shouldRetryBusy || shouldRetryNotFound) && attempt < maxRetries) {
          attempt += 1;
          await sleep(retryDelayMs);
          continue;
        }
        return {
          ...res.json,
          responseDateHeader: res.responseDateHeader,
          responseDateMs: res.responseDateMs,
        };
      } catch (error) {
        if (isTransientFetchError(error) && attempt < maxRetries) {
          attempt += 1;
          await sleep(retryDelayMs);
          continue;
        }
        throw error;
      }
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
    const expectedOrigin = new URL(await resolveEffectiveBaseUrl()).origin;
    const previous = activeLiffRouteHandlers.get(page);
    if (previous) {
      await page.unroute(LIFF_SDK_URL, previous);
      activeLiffRouteHandlers.delete(page);
    }

    const blockedAttempts = [];
    blockedSdkAttemptsByPage.set(page, blockedAttempts);

    const handler = async (route) => {
      const req = route.request();
      let frameOrigin = null;
      try {
        frameOrigin = new URL(req.frame().url()).origin;
      } catch {
        frameOrigin = null;
      }
      if (frameOrigin !== expectedOrigin) {
        blockedAttempts.push(`frame_origin_mismatch:${frameOrigin ?? 'invalid'}`);
        await route.abort('blockedbyclient');
        return;
      }

      const referer = req.headers().referer;
      if (typeof referer === 'string' && referer.length > 0) {
        let refererOrigin = null;
        try {
          refererOrigin = new URL(referer).origin;
        } catch {
          refererOrigin = null;
        }
        if (refererOrigin !== expectedOrigin) {
          blockedAttempts.push(`referer_origin_mismatch:${refererOrigin ?? 'invalid'}`);
          await route.abort('blockedbyclient');
          return;
        }
      }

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

  function getBlockedSdkAttempts(page) {
    return [...(blockedSdkAttemptsByPage.get(page) ?? [])];
  }

  async function assertPageOrigin(page, label = 'LIFF navigation') {
    const expectedOrigin = new URL(await resolveEffectiveBaseUrl()).origin;
    let actualOrigin = null;
    try {
      actualOrigin = new URL(page.url()).origin;
    } catch {
      actualOrigin = null;
    }
    if (actualOrigin !== expectedOrigin) {
      throw new Error(
        `${label}: page navigated to unexpected origin "${actualOrigin ?? 'invalid'}" (expected "${expectedOrigin}")`,
      );
    }
    const blocked = getBlockedSdkAttempts(page);
    if (blocked.length > 0) {
      throw new Error(`${label}: blocked cross-origin LIFF SDK request(s): ${blocked.join(', ')}`);
    }
  }

  function ensureLiffArtifactDir() {
    fs.mkdirSync(config.liffArtifactDir, { recursive: true });
    return config.liffArtifactDir;
  }

  return {
    config,
    resolveEffectiveBaseUrl,
    serverNow,
    getServerClockOffsetMs,
    sinceNow,
    issueToken,
    apiFetch,
    resetTenant,
    getPushLogs,
    waitForPushLog,
    triggerE2eAction,
    buildLiffUrl,
    installLiffMock,
    getBlockedSdkAttempts,
    assertPageOrigin,
    ensureLiffArtifactDir,
  };
}
