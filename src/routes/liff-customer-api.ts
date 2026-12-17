import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { getRuntimeFirestoreAdapter, type FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  FLEX_WAITLIST_BANDS,
  isBookableMenu,
  isCustomerVisitType,
  isFlexWaitlistBand,
  isScheduleDate,
  isScheduleDocumentId,
  jstDateString,
  normalizeFlexWaitlistBands,
  refillTargetDate,
  type ApplicationStatus,
  type CustomerVisitType,
  type FlexWaitlist,
  type FlexWaitlistBand,
  type Slot,
  type StoredApplication,
  type StoredMenu,
  type StoredWaitlist,
  type WaitlistProfile,
  type WaitlistProfileInput,
} from '../data/types.js';
import {
  enqueueApplicationTimeout,
  resolveApplicationTimeoutMinutes,
} from '../refill-task.js';
import {
  createApplicationFlow,
  type ApplicationFlow,
  type ApplicationFlowOptions,
} from '../services/application-flow.js';
import {
  getLiffAuth,
  requireLiffAuth,
  type LiffAuthEnv,
  type LiffAuthMiddlewareOptions,
} from '../services/liff-auth.js';
import { tryResolveLiffConfig } from '../services/liff-config.js';
import {
  LineMessagingError,
  pushMessage as defaultPushMessage,
} from '../services/line-messaging.js';
import {
  findOpenSlotsForDate,
  findOpenSlotsForFlexWaitlist,
  findOpenSlotsForWaitlists,
  type OpenSlotSummary,
} from '../services/open-slot-finder.js';
import { FLEX_WAITLIST_BAND_LABELS } from '../services/flex-waitlist-band.js';
import { isStaffUser } from '../services/staff-auth.js';
import type { StaffNotifier } from '../services/staff-notifier.js';

export const MAX_CUSTOMER_NAME_LENGTH = 100;
export const MAX_FREE_TEXT_MENU_LENGTH = 200;
export const MAX_WAITLIST_DATE_OFFSET_DAYS = 30;

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export type LiffCustomerApiRepository = Pick<
  FirestoreAdapter,
  | 'listMenus'
  | 'getMenu'
  | 'getWaitlistProfile'
  | 'upsertWaitlistProfile'
  | 'registerWaitlist'
  | 'listWaitlistsByUser'
  | 'cancelWaitlist'
  | 'getFlexWaitlist'
  | 'saveFlexWaitlist'
  | 'saveFlexWaitlistWithCondition'
  | 'saveProfileAndFlexWaitlist'
  | 'extendFlexWaitlist'
  | 'deleteFlexWaitlist'
  | 'getSlot'
  | 'submitApplication'
  | 'approveApplication'
  | 'rejectApplication'
  | 'timeoutApplication'
  | 'getApplication'
  | 'listApplicationsBySlot'
  | 'closeSlot'
> & Partial<
  Pick<
    FirestoreAdapter,
    | 'listSlotsByDate'
    | 'listOpenSlots'
    | 'listApplicationsByUser'
  >
>;

export interface SerializedPublicMenu {
  id: string;
  name: string;
  durationMinutes: number;
}

export interface SerializedWaitlistProfile {
  customerName: string;
  visitType: CustomerVisitType;
  menuId?: string;
  menuName?: string;
  freeTextMenu?: string;
  updatedAt: string;
  revisionToken?: string;
}

export interface SerializedWaitlist {
  id: string;
  targetDate?: string;
  slotId?: string;
  menuId?: string;
  menuName?: string;
  freeTextMenu?: string;
  status: 'waiting' | 'converted' | 'cancelled';
  createdAt?: string;
  openSlots?: OpenSlotSummary[];
}

export interface SerializedFlexWaitlist {
  bands: FlexWaitlistBand[];
  bandLabels: string[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  expiresAtDate: string;
  expiresAtLabel: string;
  version: number;
  revisionToken?: string;
}

export interface SerializedCustomerSlot {
  id: string;
  status: Slot['status'];
  startAt?: string;
  label?: string;
  durationMinutes: number;
  timeRange: string;
}

export interface SerializedCustomerApplication {
  id: string;
  slotId: string;
  status: ApplicationStatus;
  customerName: string;
  visitType: CustomerVisitType;
  menuId?: string;
  menuName?: string;
  freeTextMenu?: string;
  createdAt: string;
}

export interface LiffCustomerApiOptions {
  getStore?: () => LiffCustomerApiRepository;
  applicationFlow?: Pick<ApplicationFlow, 'getApplyContext' | 'submitApplication'>;
  pushMessage?: typeof defaultPushMessage;
  staffNotifier?: StaffNotifier;
  scheduleApplicationTimeout?: ApplicationFlowOptions['scheduleApplicationTimeout'];
  enqueueTimeout?: typeof enqueueApplicationTimeout;
  enqueueNextRefillBatch?: ApplicationFlowOptions['enqueueNextRefillBatch'];
  reviewTimeoutMinutes?: number;
  leadMinutes?: number;
  authOptions?: LiffAuthMiddlewareOptions;
  verifyToken?: LiffAuthMiddlewareOptions['verifyToken'];
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  logError?: (message: string) => void;
}

function describeError(error: unknown): { kind: string; status?: number | null } {
  if (error instanceof LineMessagingError) {
    return { kind: error.kind, status: error.status };
  }
  if (error instanceof Error) {
    return { kind: error.name || 'Error' };
  }
  return { kind: 'unknown' };
}

function applySecurityHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
}

function jsonResponse(c: Context, body: unknown, status: ContentfulStatusCode = 200): Response {
  applySecurityHeaders(c);
  return c.json(body, status);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeInlineText(value: unknown): { ok: true; value: string } | { ok: false } {
  if (typeof value !== 'string') return { ok: false };
  const normalized = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (CONTROL_CHAR_PATTERN.test(normalized)) return { ok: false };
  return { ok: true, value: normalized };
}

function shiftScheduleDate(date: string, days: number): string {
  return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
}

function isWithinWaitlistDateRange(targetDate: unknown, currentTime: Date): targetDate is string {
  if (!isScheduleDate(targetDate)) return false;
  const minDate = refillTargetDate(currentTime);
  const maxDate = shiftScheduleDate(minDate, MAX_WAITLIST_DATE_OFFSET_DAYS);
  return targetDate >= minDate && targetDate <= maxDate;
}

function serializePublicMenu(menu: StoredMenu): SerializedPublicMenu {
  return {
    id: menu.id,
    name: menu.name,
    durationMinutes: menu.durationMinutes,
  };
}

function serializeProfile(
  profile: WaitlistProfile,
  menuName?: string,
): SerializedWaitlistProfile {
  const resolvedMenuName = menuName?.trim() || undefined;
  return {
    customerName: profile.customerName,
    visitType: profile.visitType,
    ...(profile.menuId !== undefined && { menuId: profile.menuId }),
    ...(resolvedMenuName !== undefined && { menuName: resolvedMenuName }),
    ...(profile.freeTextMenu !== undefined && { freeTextMenu: profile.freeTextMenu }),
    updatedAt: profile.updatedAt.toISOString(),
    ...(typeof profile.revisionToken === 'string' && profile.revisionToken.length > 0 && {
      revisionToken: profile.revisionToken,
    }),
  };
}

function serializeWaitlist(
  waitlist: StoredWaitlist,
  menuNameById: ReadonlyMap<string, string>,
): SerializedWaitlist {
  const menuName = waitlist.menuId !== undefined ? menuNameById.get(waitlist.menuId) : undefined;
  return {
    id: waitlist.id,
    ...(waitlist.targetDate !== undefined && { targetDate: waitlist.targetDate }),
    ...(waitlist.slotId !== undefined && { slotId: waitlist.slotId }),
    ...(waitlist.menuId !== undefined && { menuId: waitlist.menuId }),
    ...(menuName !== undefined && { menuName }),
    ...(waitlist.freeTextMenu !== undefined && { freeTextMenu: waitlist.freeTextMenu }),
    status: waitlist.status ?? 'waiting',
    ...(waitlist.createdAt !== undefined && { createdAt: waitlist.createdAt.toISOString() }),
  };
}

function formatJstMonthDay(date: Date): string {
  const jstDate = jstDateString(date);
  const [, month, day] = jstDate.split('-');
  return `${Number(month)}/${Number(day)}`;
}

function serializeFlexWaitlist(flex: FlexWaitlist): SerializedFlexWaitlist {
  const expiresAtDate = jstDateString(flex.expiresAt);
  return {
    bands: [...flex.bands],
    bandLabels: flex.bands.map((band) => FLEX_WAITLIST_BAND_LABELS[band]),
    createdAt: flex.createdAt,
    updatedAt: flex.updatedAt,
    expiresAt: flex.expiresAt.toISOString(),
    expiresAtDate,
    expiresAtLabel: formatJstMonthDay(flex.expiresAt),
    version: typeof flex.version === 'number' && Number.isInteger(flex.version) && flex.version >= 1
      ? flex.version
      : 1,
    ...(typeof flex.revisionToken === 'string' && flex.revisionToken.length > 0 && {
      revisionToken: flex.revisionToken,
    }),
  };
}

function parseFlexWaitlistBands(
  value: unknown,
): { ok: true; bands: FlexWaitlistBand[] } | { ok: false } {
  if (!Array.isArray(value) || value.length === 0 || value.length > FLEX_WAITLIST_BANDS.length) {
    return { ok: false };
  }
  for (const item of value) {
    if (!isFlexWaitlistBand(item)) {
      return { ok: false };
    }
  }
  try {
    return { ok: true, bands: normalizeFlexWaitlistBands(value) };
  } catch {
    return { ok: false };
  }
}

function resolveFlexMenuTarget(
  profile: WaitlistProfile | undefined,
  allMenus: readonly StoredMenu[],
  { requireActiveMenu }: { requireActiveMenu: boolean },
):
  | { ok: true; target: { menuId?: string; freeTextMenu?: string }; menuName?: string }
  | { ok: false; error: 'profile_required' | 'invalid_menu' | 'free_text_required' } {
  if (!profile) {
    return { ok: false, error: 'profile_required' };
  }
  const activeMenus = allMenus.filter((menu) => isBookableMenu(menu));
  if (activeMenus.length > 0) {
    const candidateMenus = requireActiveMenu ? activeMenus : allMenus;
    const matchedMenu = profile.menuId !== undefined
      ? candidateMenus.find((menu) => menu.id === profile.menuId)
      : undefined;
    if (!matchedMenu) {
      return { ok: false, error: 'invalid_menu' };
    }
    const trimmedMenuName = matchedMenu.name.trim() || undefined;
    return {
      ok: true,
      target: { menuId: matchedMenu.id },
      ...(trimmedMenuName !== undefined && { menuName: trimmedMenuName }),
    };
  }
  const normalizedFree = normalizeInlineText(profile.freeTextMenu);
  if (
    !normalizedFree.ok ||
    normalizedFree.value.length < 1 ||
    normalizedFree.value.length > MAX_FREE_TEXT_MENU_LENGTH
  ) {
    return { ok: false, error: 'free_text_required' };
  }
  return {
    ok: true,
    target: { freeTextMenu: normalizedFree.value },
  };
}

function serializeCustomerSlot(
  slotId: string,
  slot: Slot,
  durationMinutes: number,
  timeRange: string,
): SerializedCustomerSlot {
  return {
    id: slotId,
    status: slot.status,
    ...(slot.startAt !== undefined && { startAt: slot.startAt.toISOString() }),
    ...(slot.label !== undefined && { label: slot.label }),
    durationMinutes,
    timeRange,
  };
}

function serializeCustomerApplication(app: StoredApplication): SerializedCustomerApplication {
  return {
    id: app.id,
    slotId: app.slotId,
    status: app.status,
    customerName: app.customerName,
    visitType: app.visitType,
    ...(app.menuId !== undefined && { menuId: app.menuId }),
    ...(app.menuName !== undefined && { menuName: app.menuName }),
    ...(app.freeTextMenu !== undefined && { freeTextMenu: app.freeTextMenu }),
    createdAt: app.createdAt.toISOString(),
  };
}

async function readJsonObject(
  c: Context,
  options: { allowEmpty?: boolean } = {},
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false }> {
  let rawText: string;
  try {
    rawText = await c.req.text();
  } catch {
    return { ok: false };
  }
  if (rawText.trim().length === 0) {
    return options.allowEmpty ? { ok: true, data: {} } : { ok: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false };
  }
  return { ok: true, data: parsed };
}

type ProfileValidationResult =
  | { ok: true; input: WaitlistProfileInput; menuName?: string }
  | {
      ok: false;
      error:
        | 'invalid_customer_name'
        | 'invalid_visit_type'
        | 'menu_or_free_text_conflict'
        | 'menu_required'
        | 'invalid_menu'
        | 'free_text_required'
        | 'invalid_free_text_menu';
    };

function validateProfilePayload(
  body: Record<string, unknown>,
  activeMenus: readonly StoredMenu[],
): ProfileValidationResult {
  const normalizedName = normalizeInlineText(body.customerName);
  if (
    !normalizedName.ok ||
    normalizedName.value.length < 1 ||
    normalizedName.value.length > MAX_CUSTOMER_NAME_LENGTH
  ) {
    return { ok: false, error: 'invalid_customer_name' };
  }

  if (!isCustomerVisitType(body.visitType)) {
    return { ok: false, error: 'invalid_visit_type' };
  }

  if (body.menuId !== undefined && body.menuId !== null && typeof body.menuId !== 'string') {
    return { ok: false, error: 'invalid_menu' };
  }
  if (
    body.freeTextMenu !== undefined &&
    body.freeTextMenu !== null &&
    typeof body.freeTextMenu !== 'string'
  ) {
    return { ok: false, error: 'invalid_free_text_menu' };
  }

  const rawMenuId = typeof body.menuId === 'string' ? body.menuId.trim() : undefined;
  const hasMenuId = rawMenuId !== undefined && rawMenuId.length > 0;

  const hasRawFreeText = typeof body.freeTextMenu === 'string';
  const normalizedFreeTextResult = hasRawFreeText
    ? normalizeInlineText(body.freeTextMenu)
    : undefined;
  if (normalizedFreeTextResult && !normalizedFreeTextResult.ok) {
    return { ok: false, error: 'invalid_free_text_menu' };
  }
  const normalizedFreeText = normalizedFreeTextResult?.value ?? '';
  const hasFreeText = normalizedFreeText.length > 0;

  if (hasMenuId && hasFreeText) {
    return { ok: false, error: 'menu_or_free_text_conflict' };
  }

  if (activeMenus.length > 0) {
    if (!hasMenuId) {
      return { ok: false, error: 'menu_required' };
    }
    if (!isScheduleDocumentId(rawMenuId)) {
      return { ok: false, error: 'invalid_menu' };
    }
    const matchedMenu = activeMenus.find((menu) => menu.id === rawMenuId);
    if (!matchedMenu) {
      return { ok: false, error: 'invalid_menu' };
    }
    const trimmedMenuName = matchedMenu.name.trim() || undefined;
    return {
      ok: true,
      input: {
        customerName: normalizedName.value,
        visitType: body.visitType,
        menuId: matchedMenu.id,
      },
      ...(trimmedMenuName !== undefined && { menuName: trimmedMenuName }),
    };
  }

  if (hasMenuId) {
    return { ok: false, error: 'invalid_menu' };
  }
  if (!hasRawFreeText) {
    return { ok: false, error: 'free_text_required' };
  }
  if (normalizedFreeText.length < 1 || normalizedFreeText.length > MAX_FREE_TEXT_MENU_LENGTH) {
    return { ok: false, error: 'invalid_free_text_menu' };
  }

  return {
    ok: true,
    input: {
      customerName: normalizedName.value,
      visitType: body.visitType,
      freeTextMenu: normalizedFreeText,
    },
  };
}

function parseOptionalIdempotencyKey(
  headerValue: string | undefined,
  bodyValue: unknown,
): { ok: true; key?: string } | { ok: false } {
  const raw = headerValue ?? bodyValue;
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true };
  }
  if (typeof raw !== 'string') {
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < 1 ||
    trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    return { ok: false };
  }
  return { ok: true, key: trimmed };
}

function parseApplyProfileOverride(
  rawProfile: unknown,
): { ok: true; profile: WaitlistProfileInput } | { ok: false; error: string } {
  if (!isPlainObject(rawProfile)) {
    return { ok: false, error: 'invalid_profile' };
  }

  const normalizedName = normalizeInlineText(rawProfile.customerName);
  if (
    !normalizedName.ok ||
    normalizedName.value.length < 1 ||
    normalizedName.value.length > MAX_CUSTOMER_NAME_LENGTH
  ) {
    return { ok: false, error: 'invalid_customer_name' };
  }

  if (!isCustomerVisitType(rawProfile.visitType)) {
    return { ok: false, error: 'invalid_visit_type' };
  }

  if (
    rawProfile.menuId !== undefined &&
    rawProfile.menuId !== null &&
    typeof rawProfile.menuId !== 'string'
  ) {
    return { ok: false, error: 'invalid_menu' };
  }
  if (
    rawProfile.freeTextMenu !== undefined &&
    rawProfile.freeTextMenu !== null &&
    typeof rawProfile.freeTextMenu !== 'string'
  ) {
    return { ok: false, error: 'invalid_free_text_menu' };
  }

  const menuId = typeof rawProfile.menuId === 'string' && rawProfile.menuId.trim().length > 0
    ? rawProfile.menuId.trim()
    : undefined;

  let freeTextMenu: string | undefined;
  if (typeof rawProfile.freeTextMenu === 'string') {
    const normalizedFree = normalizeInlineText(rawProfile.freeTextMenu);
    if (!normalizedFree.ok) {
      return { ok: false, error: 'invalid_free_text_menu' };
    }
    freeTextMenu = normalizedFree.value;
  }

  return {
    ok: true,
    profile: {
      customerName: normalizedName.value,
      visitType: rawProfile.visitType,
      ...(menuId !== undefined && { menuId }),
      ...(freeTextMenu !== undefined && { freeTextMenu }),
    },
  };
}

export function createLiffCustomerApi({
  getStore = getRuntimeFirestoreAdapter,
  applicationFlow: providedApplicationFlow,
  pushMessage = defaultPushMessage,
  staffNotifier,
  scheduleApplicationTimeout,
  enqueueTimeout = enqueueApplicationTimeout,
  enqueueNextRefillBatch,
  reviewTimeoutMinutes,
  leadMinutes,
  authOptions,
  verifyToken,
  env = process.env,
  now = () => new Date(),
  logError = console.error,
}: LiffCustomerApiOptions = {}) {
  const effectiveReviewTimeoutMinutes = reviewTimeoutMinutes !== undefined
    ? reviewTimeoutMinutes
    : env.APPLICATION_REVIEW_TIMEOUT_MINUTES?.trim()
      ? undefined
      : env.APPLICATION_TIMEOUT_MINUTES?.trim()
        ? resolveApplicationTimeoutMinutes(undefined, env)
        : undefined;

  const applicationFlow = providedApplicationFlow ?? createApplicationFlow({
    getStore,
    pushMessage,
    ...(staffNotifier !== undefined && { staffNotifier }),
    scheduleApplicationTimeout: scheduleApplicationTimeout ?? (async ({
      tenantId,
      slotId,
      applicationId,
      reviewDeadlineAt,
    }) => {
      await enqueueTimeout({
        tenantId,
        slotId,
        applicationId,
        scheduleTime: reviewDeadlineAt,
      });
    }),
    ...(enqueueNextRefillBatch !== undefined && { enqueueNextRefillBatch }),
    ...(effectiveReviewTimeoutMinutes !== undefined && {
      reviewTimeoutMinutes: effectiveReviewTimeoutMinutes,
    }),
    ...(leadMinutes !== undefined && { leadMinutes }),
    now,
    env,
    logError,
  });

  const liffAuth = requireLiffAuth({
    env,
    ...authOptions,
    ...(verifyToken !== undefined && { verifyToken }),
  });

  const jsonBodyLimit = bodyLimit({
    maxSize: MAX_JSON_BODY_BYTES,
    onError: (c) => jsonResponse(c, { error: 'payload_too_large' }, 413),
  });

  function logSafeError(endpoint: string, tenantId: string | undefined, error: unknown): void {
    logError(JSON.stringify({
      event: 'liff_customer_api_error',
      endpoint,
      ...(tenantId !== undefined && { tenantId }),
      ...describeError(error),
    }));
  }

  function requireAuthenticatedContext(c: Context<LiffAuthEnv>) {
    const auth = getLiffAuth(c);
    const paramTenantId = c.req.param('tenantId');
    if (
      !auth ||
      auth.tenantId !== paramTenantId ||
      !isScheduleDocumentId(auth.userId)
    ) {
      return undefined;
    }
    return auth;
  }

  const app = new Hono<LiffAuthEnv>();

  app.use('/api/liff/*', async (c, next) => {
    applySecurityHeaders(c);
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
  });

  app.onError((error, c) => {
    logSafeError('unhandled', undefined, error);
    return jsonResponse(c, { error: 'internal_error' }, 500);
  });

  // 1. GET /api/liff/:tenantId/config (public, minimal info only)
  app.get('/api/liff/:tenantId/config', async (c) => {
    const rawTenantId = c.req.param('tenantId');
    const configResult = tryResolveLiffConfig(rawTenantId, env);
    if (!configResult.ok) {
      if (configResult.kind === 'invalid_tenant' || configResult.kind === 'missing_liff_id') {
        return jsonResponse(c, { error: 'not_found' }, 404);
      }
      return jsonResponse(c, { error: 'liff_misconfigured' }, 503);
    }

    const { tenantId, liffId } = configResult.config;
    try {
      const menus = await getStore().listMenus(tenantId);
      const activeMenus = menus.filter((menu) => isBookableMenu(menu)).map(serializePublicMenu);
      return jsonResponse(c, {
        tenantId,
        liffId,
        menus: activeMenus,
        hasMenus: activeMenus.length > 0,
      });
    } catch (error) {
      logSafeError('get_config', tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 2. GET /api/liff/:tenantId/me
  app.get('/api/liff/:tenantId/me', liffAuth, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    try {
      const store = getStore();
      const currentTime = now();
      const [profile, waitlists, menus, flexWaitlist] = await Promise.all([
        store.getWaitlistProfile(auth.tenantId, auth.userId),
        store.listWaitlistsByUser(auth.tenantId, auth.userId, { status: 'waiting' }),
        store.listMenus(auth.tenantId),
        store.getFlexWaitlist(auth.tenantId, auth.userId, currentTime),
      ]);

      const menuNameById = new Map<string, string>();
      for (const menu of menus) {
        const trimmedName = menu.name.trim();
        if (trimmedName.length > 0) {
          menuNameById.set(menu.id, trimmedName);
        }
      }

      const serializedProfile = profile
        ? serializeProfile(
            profile,
            profile.menuId !== undefined ? menuNameById.get(profile.menuId) : undefined,
          )
        : null;

      const flexTargetResult = flexWaitlist
        ? resolveFlexMenuTarget(profile, menus, { requireActiveMenu: false })
        : undefined;

      const [openSlotsPerWaitlist, flexOpenSlots] = await Promise.all([
        findOpenSlotsForWaitlists({
          store,
          tenantId: auth.tenantId,
          userId: auth.userId,
          targets: waitlists.map((waitlist) => ({
            ...(waitlist.targetDate !== undefined && { targetDate: waitlist.targetDate }),
            ...(waitlist.menuId !== undefined && { menuId: waitlist.menuId }),
            ...(waitlist.freeTextMenu !== undefined && { freeTextMenu: waitlist.freeTextMenu }),
          })),
          menus,
          now: currentTime,
          ...(leadMinutes !== undefined && { leadMinutes }),
          logError,
        }),
        flexWaitlist && flexTargetResult?.ok
          ? findOpenSlotsForFlexWaitlist({
              store,
              tenantId: auth.tenantId,
              userId: auth.userId,
              bands: flexWaitlist.bands,
              ...flexTargetResult.target,
              menus,
              now: currentTime,
              ...(leadMinutes !== undefined && { leadMinutes }),
              logError,
            })
          : Promise.resolve<OpenSlotSummary[]>([]),
      ]);

      return jsonResponse(c, {
        tenantId: auth.tenantId,
        userId: auth.userId,
        isStaff: isStaffUser(auth.tenantId, auth.userId, env),
        profile: serializedProfile,
        waitlists: waitlists.map((waitlist, index) => ({
          ...serializeWaitlist(waitlist, menuNameById),
          openSlots: openSlotsPerWaitlist[index] ?? [],
        })),
        flexWaitlist: flexWaitlist ? serializeFlexWaitlist(flexWaitlist) : null,
        flexOpenSlots,
      });
    } catch (error) {
      logSafeError('get_me', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 3. PUT /api/liff/:tenantId/profile
  app.put('/api/liff/:tenantId/profile', liffAuth, jsonBodyLimit, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    const parsedBody = await readJsonObject(c);
    if (!parsedBody.ok) {
      return jsonResponse(c, { error: 'invalid_json' }, 400);
    }

    try {
      const store = getStore();
      const activeMenus = (await store.listMenus(auth.tenantId)).filter((menu) => isBookableMenu(menu));
      const validated = validateProfilePayload(parsedBody.data, activeMenus);
      if (!validated.ok) {
        return jsonResponse(c, { error: validated.error }, 400);
      }

      const saved = await store.upsertWaitlistProfile(auth.tenantId, auth.userId, validated.input);
      return jsonResponse(c, {
        profile: serializeProfile(saved, validated.menuName),
      });
    } catch (error) {
      logSafeError('put_profile', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 4. POST /api/liff/:tenantId/waitlists
  app.post('/api/liff/:tenantId/waitlists', liffAuth, jsonBodyLimit, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    const parsedBody = await readJsonObject(c);
    if (!parsedBody.ok) {
      return jsonResponse(c, { error: 'invalid_json' }, 400);
    }

    const currentTime = now();
    const { targetDate } = parsedBody.data;
    if (!isWithinWaitlistDateRange(targetDate, currentTime)) {
      return jsonResponse(c, { error: 'invalid_date' }, 400);
    }

    try {
      const store = getStore();
      const [profile, allMenus, existingWaitlists] = await Promise.all([
        store.getWaitlistProfile(auth.tenantId, auth.userId),
        store.listMenus(auth.tenantId),
        store.listWaitlistsByUser(auth.tenantId, auth.userId, { status: 'waiting' }),
      ]);

      if (!profile) {
        return jsonResponse(c, { error: 'profile_required' }, 400);
      }

      const activeMenus = allMenus.filter((menu) => isBookableMenu(menu));
      let matchedMenu: StoredMenu | undefined;
      let registerPayload: { menuId?: string; freeTextMenu?: string };

      if (activeMenus.length > 0) {
        matchedMenu = profile.menuId !== undefined
          ? activeMenus.find((menu) => menu.id === profile.menuId)
          : undefined;
        if (!matchedMenu) {
          return jsonResponse(c, { error: 'invalid_menu' }, 400);
        }
        registerPayload = { menuId: matchedMenu.id };
      } else {
        const normalizedFree = normalizeInlineText(profile.freeTextMenu);
        if (
          !normalizedFree.ok ||
          normalizedFree.value.length < 1 ||
          normalizedFree.value.length > MAX_FREE_TEXT_MENU_LENGTH
        ) {
          return jsonResponse(c, { error: 'free_text_required' }, 400);
        }
        registerPayload = { freeTextMenu: normalizedFree.value };
      }

      if (existingWaitlists.some((entry) => entry.targetDate === targetDate)) {
        return jsonResponse(c, { error: 'already_waiting', targetDate }, 409);
      }

      const waitlistId = 'waitlist-' + randomUUID().replaceAll('-', '').slice(0, 24);
      const result = await store.registerWaitlist(auth.tenantId, {
        waitlistId,
        targetDate,
        userId: auth.userId,
        ...registerPayload,
      });

      if (result.status === 'already_waiting') {
        return jsonResponse(c, { error: 'already_waiting', targetDate }, 409);
      }
      if (result.status === 'invalid_date') {
        return jsonResponse(c, { error: 'invalid_date' }, 400);
      }
      if (result.status === 'not_found') {
        return jsonResponse(c, { error: 'unavailable' }, 400);
      }

      const menuName = matchedMenu?.name.trim() || undefined;
      const waitlist: SerializedWaitlist = {
        id: waitlistId,
        targetDate,
        ...(matchedMenu !== undefined
          ? { menuId: matchedMenu.id, ...(menuName !== undefined && { menuName }) }
          : { freeTextMenu: registerPayload.freeTextMenu }),
        status: 'waiting',
        createdAt: currentTime.toISOString(),
      };
      const openSlots = await findOpenSlotsForDate({
        store,
        tenantId: auth.tenantId,
        targetDate,
        userId: auth.userId,
        ...registerPayload,
        menus: allMenus,
        now: currentTime,
        ...(leadMinutes !== undefined && { leadMinutes }),
        logError,
      });
      return jsonResponse(c, { waitlist, openSlots }, 201);
    } catch (error) {
      logSafeError('post_waitlist', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 5. DELETE /api/liff/:tenantId/waitlists/:waitlistId
  app.delete('/api/liff/:tenantId/waitlists/:waitlistId', liffAuth, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    const waitlistId = c.req.param('waitlistId');
    if (!isScheduleDocumentId(waitlistId)) {
      return jsonResponse(c, { error: 'not_found' }, 404);
    }

    try {
      const result = await getStore().cancelWaitlist(auth.tenantId, {
        waitlistId,
        userId: auth.userId,
      });

      if (result.status === 'not_found') {
        return jsonResponse(c, { error: 'not_found' }, 404);
      }

      return jsonResponse(c, {
        id: waitlistId,
        status: result.status,
      });
    } catch (error) {
      logSafeError('delete_waitlist', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 5b. PUT /api/liff/:tenantId/flex-waitlist
  app.put('/api/liff/:tenantId/flex-waitlist', liffAuth, jsonBodyLimit, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    const parsedBody = await readJsonObject(c);
    if (!parsedBody.ok) {
      return jsonResponse(c, { error: 'invalid_json' }, 400);
    }

    const parsedBands = parseFlexWaitlistBands(parsedBody.data.bands);
    if (!parsedBands.ok) {
      return jsonResponse(
        c,
        { error: 'invalid_bands', message: '曜日・時間帯を 1 つ以上選択してください。' },
        400,
      );
    }

    const rawRequireAbsent = parsedBody.data.requireAbsent;
    if (rawRequireAbsent !== undefined && typeof rawRequireAbsent !== 'boolean') {
      return jsonResponse(c, { error: 'invalid_request' }, 400);
    }
    const requireAbsent = rawRequireAbsent === true;

    const rawRequireExisting = parsedBody.data.requireExisting;
    if (rawRequireExisting !== undefined && typeof rawRequireExisting !== 'boolean') {
      return jsonResponse(c, { error: 'invalid_request' }, 400);
    }
    const requireExisting = rawRequireExisting === true;

    const rawExpectedUpdatedAt = parsedBody.data.expectedUpdatedAt;
    let expectedUpdatedAt: string | undefined;
    if (rawExpectedUpdatedAt !== undefined) {
      if (
        typeof rawExpectedUpdatedAt !== 'string' ||
        rawExpectedUpdatedAt.trim().length === 0 ||
        rawExpectedUpdatedAt.length > 64 ||
        CONTROL_CHAR_PATTERN.test(rawExpectedUpdatedAt)
      ) {
        return jsonResponse(c, { error: 'invalid_request' }, 400);
      }
      expectedUpdatedAt = rawExpectedUpdatedAt.trim();
    }

    const rawExpectedVersion = parsedBody.data.expectedVersion;
    let expectedVersion: number | undefined;
    if (rawExpectedVersion !== undefined) {
      if (
        typeof rawExpectedVersion !== 'number' ||
        !Number.isInteger(rawExpectedVersion) ||
        rawExpectedVersion < 1
      ) {
        return jsonResponse(c, { error: 'invalid_request' }, 400);
      }
      expectedVersion = rawExpectedVersion;
    }

    const rawExpectedRevisionToken = parsedBody.data.expectedRevisionToken;
    let expectedRevisionToken: string | undefined;
    if (rawExpectedRevisionToken !== undefined) {
      if (
        typeof rawExpectedRevisionToken !== 'string' ||
        rawExpectedRevisionToken.trim().length === 0 ||
        rawExpectedRevisionToken.length > 128 ||
        CONTROL_CHAR_PATTERN.test(rawExpectedRevisionToken)
      ) {
        return jsonResponse(c, { error: 'invalid_request' }, 400);
      }
      expectedRevisionToken = rawExpectedRevisionToken.trim();
    }

    if (
      requireAbsent &&
      (requireExisting ||
        expectedUpdatedAt !== undefined ||
        expectedVersion !== undefined ||
        expectedRevisionToken !== undefined)
    ) {
      return jsonResponse(c, { error: 'invalid_request' }, 400);
    }

    const rawRequireProfileAbsent = parsedBody.data.requireProfileAbsent;
    if (rawRequireProfileAbsent !== undefined && typeof rawRequireProfileAbsent !== 'boolean') {
      return jsonResponse(c, { error: 'invalid_request' }, 400);
    }
    const requireProfileAbsent = rawRequireProfileAbsent === true;

    const rawExpectedProfileRevisionToken = parsedBody.data.expectedProfileRevisionToken;
    let expectedProfileRevisionToken: string | null | undefined;
    if (rawExpectedProfileRevisionToken !== undefined) {
      if (rawExpectedProfileRevisionToken === null) {
        expectedProfileRevisionToken = null;
      } else if (
        typeof rawExpectedProfileRevisionToken !== 'string' ||
        rawExpectedProfileRevisionToken.trim().length === 0 ||
        rawExpectedProfileRevisionToken.length > 128 ||
        CONTROL_CHAR_PATTERN.test(rawExpectedProfileRevisionToken)
      ) {
        return jsonResponse(c, { error: 'invalid_request' }, 400);
      } else {
        expectedProfileRevisionToken = rawExpectedProfileRevisionToken.trim();
      }
    }

    const rawExpectedProfileUpdatedAt = parsedBody.data.expectedProfileUpdatedAt;
    let expectedProfileUpdatedAt: string | undefined;
    if (rawExpectedProfileUpdatedAt !== undefined) {
      if (
        typeof rawExpectedProfileUpdatedAt !== 'string' ||
        rawExpectedProfileUpdatedAt.trim().length === 0 ||
        rawExpectedProfileUpdatedAt.length > 64 ||
        CONTROL_CHAR_PATTERN.test(rawExpectedProfileUpdatedAt)
      ) {
        return jsonResponse(c, { error: 'invalid_request' }, 400);
      }
      expectedProfileUpdatedAt = rawExpectedProfileUpdatedAt.trim();
    }

    if (
      (requireProfileAbsent || expectedProfileRevisionToken === null) &&
      (typeof expectedProfileRevisionToken === 'string' || expectedProfileUpdatedAt !== undefined)
    ) {
      return jsonResponse(c, { error: 'invalid_request' }, 400);
    }

    const currentTime = now();

    try {
      const store = getStore();
      const [existingProfile, allMenus] = await Promise.all([
        store.getWaitlistProfile(auth.tenantId, auth.userId),
        store.listMenus(auth.tenantId),
      ]);
      const activeMenus = allMenus.filter((menu) => isBookableMenu(menu));

      let effectiveProfile: WaitlistProfile;
      let effectiveMenuName: string | undefined;
      let matchTarget: { menuId?: string; freeTextMenu?: string };
      let savedFlex: FlexWaitlist;

      if (parsedBody.data.profile !== undefined) {
        if (!isPlainObject(parsedBody.data.profile)) {
          return jsonResponse(c, { error: 'invalid_profile' }, 400);
        }
        const validated = validateProfilePayload(parsedBody.data.profile, activeMenus);
        if (!validated.ok) {
          return jsonResponse(c, { error: validated.error }, 400);
        }
        effectiveMenuName = validated.menuName;
        matchTarget = validated.input.menuId !== undefined
          ? { menuId: validated.input.menuId }
          : { freeTextMenu: validated.input.freeTextMenu! };

        const saved = await store.saveProfileAndFlexWaitlist(
          auth.tenantId,
          auth.userId,
          validated.input,
          parsedBands.bands,
          currentTime,
          {
            ...(requireAbsent && { requireAbsent }),
            requireExisting,
            ...(expectedUpdatedAt !== undefined && { expectedUpdatedAt }),
            ...(expectedVersion !== undefined && { expectedVersion }),
            ...(expectedRevisionToken !== undefined && { expectedRevisionToken }),
            ...(requireProfileAbsent && { requireProfileAbsent }),
            ...(expectedProfileRevisionToken !== undefined && { expectedProfileRevisionToken }),
            ...(expectedProfileUpdatedAt !== undefined && { expectedProfileUpdatedAt }),
          },
        );
        if (saved.status === 'conflict') {
          if (saved.reason === 'profile') {
            return jsonResponse(
              c,
              {
                error: 'profile_conflict',
                code: 'profile_conflict',
                message: 'プロフィールが別の操作で更新されています。最新状態を確認してからもう一度お試しください。',
              },
              409,
            );
          }
          return jsonResponse(
            c,
            {
              error: 'flex_waitlist_conflict',
              code: 'flex_waitlist_conflict',
              message: 'ゆる登録の状態が更新または解除されています。最新状態を確認してからもう一度お試しください。',
            },
            409,
          );
        }
        effectiveProfile = saved.profile;
        savedFlex = saved.flexWaitlist;
      } else {
        const resolved = resolveFlexMenuTarget(existingProfile, allMenus, {
          requireActiveMenu: true,
        });
        if (!resolved.ok) {
          return jsonResponse(c, { error: resolved.error }, 400);
        }
        effectiveProfile = existingProfile!;
        effectiveMenuName = resolved.menuName;
        matchTarget = resolved.target;
        const saved = await store.saveFlexWaitlistWithCondition(
          auth.tenantId,
          auth.userId,
          parsedBands.bands,
          {
            ...(requireAbsent && { requireAbsent }),
            requireExisting,
            ...(expectedUpdatedAt !== undefined && { expectedUpdatedAt }),
            ...(expectedVersion !== undefined && { expectedVersion }),
            ...(expectedRevisionToken !== undefined && { expectedRevisionToken }),
            now: currentTime,
          },
        );
        if (saved.status === 'conflict') {
          return jsonResponse(
            c,
            {
              error: 'flex_waitlist_conflict',
              code: 'flex_waitlist_conflict',
              message: 'ゆる登録の状態が更新または解除されています。最新状態を確認してからもう一度お試しください。',
            },
            409,
          );
        }
        savedFlex = saved.flexWaitlist;
      }

      const openSlots = await findOpenSlotsForFlexWaitlist({
        store,
        tenantId: auth.tenantId,
        userId: auth.userId,
        bands: savedFlex.bands,
        ...matchTarget,
        menus: allMenus,
        now: currentTime,
        ...(leadMinutes !== undefined && { leadMinutes }),
        logError,
      });

      return jsonResponse(c, {
        flexWaitlist: serializeFlexWaitlist(savedFlex),
        profile: serializeProfile(effectiveProfile, effectiveMenuName),
        openSlots,
      }, 200);
    } catch (error) {
      logSafeError('put_flex_waitlist', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 5c. POST /api/liff/:tenantId/flex-waitlist/extend
  app.post('/api/liff/:tenantId/flex-waitlist/extend', liffAuth, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    try {
      const currentTime = now();
      const extended = await getStore().extendFlexWaitlist(
        auth.tenantId,
        auth.userId,
        currentTime,
      );
      if (!extended) {
        return jsonResponse(
          c,
          { error: 'not_found', message: '有効なゆる登録が見つかりませんでした。' },
          404,
        );
      }
      return jsonResponse(c, {
        flexWaitlist: serializeFlexWaitlist(extended),
      }, 200);
    } catch (error) {
      logSafeError('extend_flex_waitlist', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 5d. DELETE /api/liff/:tenantId/flex-waitlist
  app.delete('/api/liff/:tenantId/flex-waitlist', liffAuth, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    try {
      const deleted = await getStore().deleteFlexWaitlist(auth.tenantId, auth.userId);
      return jsonResponse(c, {
        deleted,
        status: deleted ? 'deleted' : 'not_found',
      }, 200);
    } catch (error) {
      logSafeError('delete_flex_waitlist', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 6. GET /api/liff/:tenantId/slots/:slotId/apply
  app.get('/api/liff/:tenantId/slots/:slotId/apply', liffAuth, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    const slotId = c.req.param('slotId');

    try {
      const ctx = await applicationFlow.getApplyContext({
        tenantId: auth.tenantId,
        slotId,
        userId: auth.userId,
      });

      const serializedProfile = ctx.profile
        ? serializeProfile(ctx.profile, ctx.menuName)
        : null;

      if (!ctx.canApply && ctx.reason === 'slot_not_found') {
        return jsonResponse(c, {
          error: 'not_found',
          canApply: false,
          reason: ctx.reason,
          slotId: ctx.slotId,
          slot: null,
          profile: serializedProfile,
          ...(ctx.menuName !== undefined && { menuName: ctx.menuName }),
        }, 404);
      }

      const serializedSlot = ctx.slot
        ? serializeCustomerSlot(ctx.slotId, ctx.slot, ctx.durationMinutes!, ctx.timeRange!)
        : null;

      return jsonResponse(c, {
        canApply: ctx.canApply,
        ...(!ctx.canApply && { reason: ctx.reason }),
        slotId: ctx.slotId,
        slot: serializedSlot,
        ...(ctx.durationMinutes !== undefined && { durationMinutes: ctx.durationMinutes }),
        ...(ctx.timeRange !== undefined && { timeRange: ctx.timeRange }),
        profile: serializedProfile,
        ...(ctx.menuName !== undefined && { menuName: ctx.menuName }),
        ...(!ctx.canApply && ctx.existingApplication
          ? { existingApplication: serializeCustomerApplication(ctx.existingApplication) }
          : {}),
      });
    } catch (error) {
      logSafeError('get_apply_context', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  // 7. POST /api/liff/:tenantId/slots/:slotId/apply
  app.post('/api/liff/:tenantId/slots/:slotId/apply', liffAuth, jsonBodyLimit, async (c) => {
    const auth = requireAuthenticatedContext(c);
    if (!auth) return jsonResponse(c, { error: 'unauthorized' }, 401);

    const slotId = c.req.param('slotId');
    const parsedBody = await readJsonObject(c, { allowEmpty: true });
    if (!parsedBody.ok) {
      return jsonResponse(c, { error: 'invalid_json' }, 400);
    }

    const idempotency = parseOptionalIdempotencyKey(
      c.req.header('idempotency-key'),
      parsedBody.data.idempotencyKey,
    );
    if (!idempotency.ok) {
      return jsonResponse(c, { error: 'invalid_idempotency_key' }, 400);
    }

    let profileOverride: WaitlistProfileInput | undefined;
    if (parsedBody.data.profile !== undefined) {
      const parsedProfile = parseApplyProfileOverride(parsedBody.data.profile);
      if (!parsedProfile.ok) {
        return jsonResponse(c, { error: parsedProfile.error }, 400);
      }
      profileOverride = parsedProfile.profile;
    }

    try {
      const result = await applicationFlow.submitApplication({
        tenantId: auth.tenantId,
        slotId,
        userId: auth.userId,
        ...(profileOverride !== undefined && { profile: profileOverride }),
        ...(idempotency.key !== undefined && { idempotencyKey: idempotency.key }),
      });

      if (result.status === 'submitted') {
        return jsonResponse(c, {
          status: 'submitted',
          application: serializeCustomerApplication(result.application),
          promotedToReview: result.promotedToReview,
          profile: serializeProfile(result.profile, result.menuName),
        }, 201);
      }

      if (result.status === 'already_applied') {
        if (result.retried) {
          return jsonResponse(c, {
            status: 'already_applied',
            retried: true,
            application: serializeCustomerApplication(result.application),
          }, 200);
        }
        return jsonResponse(c, {
          error: 'already_applied',
          status: 'already_applied',
          retried: false,
          application: serializeCustomerApplication(result.application),
        }, 409);
      }

      if (result.status === 'profile_required') {
        return jsonResponse(c, { error: 'profile_required' }, 400);
      }

      if (result.status === 'invalid_profile') {
        return jsonResponse(c, { error: result.code }, 400);
      }

      if (result.status === 'slot_closed' || result.status === 'too_close') {
        return jsonResponse(c, { error: result.status }, 409);
      }

      return jsonResponse(c, { error: 'not_found' }, 404);
    } catch (error) {
      logSafeError('post_apply', auth.tenantId, error);
      return jsonResponse(c, { error: 'internal_error' }, 500);
    }
  });

  return app;
}
