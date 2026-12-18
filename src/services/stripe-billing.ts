import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FirestoreAdapter } from '../data/firestore-adapter.js';
import {
  isBillingPlanType,
  isStripeCheckoutSessionId,
  isStripeEventId,
  isTenantId,
  type BillingPlanType,
  type BillingStatus,
  type TenantBilling,
} from '../data/types.js';

export const DEFAULT_OFFICIAL_LINE_URL = 'https://lin.ee/vywUXpXy';
export const DEFAULT_OFFICIAL_LINE_BASIC_ID = '@575jzzcj';
export const DEFAULT_STRIPE_API_BASE_URL = 'https://api.stripe.com/v1';
export const DEFAULT_STRIPE_TIMEOUT_MS = 15_000;
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
export const DEFAULT_TRIAL_PERIOD_DAYS = 30;
export const MAX_STORE_NAME_LENGTH = 80;

export const SELF_SERVE_BILLING_PLANS = ['monthly', 'yearly'] as const;
export type SelfServeBillingPlan = (typeof SELF_SERVE_BILLING_PLANS)[number];

export const CLI_BILLING_PLANS = ['monitor', 'monthly', 'yearly'] as const;
export type CliBillingPlan = (typeof CLI_BILLING_PLANS)[number];

export function isSelfServeBillingPlan(value: unknown): value is SelfServeBillingPlan {
  return value === 'monthly' || value === 'yearly';
}

export function isCliBillingPlan(value: unknown): value is CliBillingPlan {
  return value === 'monitor' || value === 'monthly' || value === 'yearly';
}

export interface StripeBillingConfig {
  secretKey: string | null;
  webhookSecret: string | null;
  priceIdMonthly: string | null;
  priceIdYearly: string | null;
  priceIdMonitor: string | null;
  officialLineUrl: string;
}

export function parseSafeHttpsUrlString(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveOfficialLineUrl(env: NodeJS.ProcessEnv = process.env): string {
  return parseSafeHttpsUrlString(env.LP_OFFICIAL_LINE_URL) ?? DEFAULT_OFFICIAL_LINE_URL;
}

function readTrimmedEnv(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveStripeBillingConfig(env: NodeJS.ProcessEnv = process.env): StripeBillingConfig {
  return {
    secretKey: readTrimmedEnv(env.STRIPE_SECRET_KEY),
    webhookSecret: readTrimmedEnv(env.STRIPE_WEBHOOK_SECRET),
    priceIdMonthly: readTrimmedEnv(env.STRIPE_PRICE_ID_MONTHLY),
    priceIdYearly: readTrimmedEnv(env.STRIPE_PRICE_ID_YEARLY),
    priceIdMonitor: readTrimmedEnv(env.STRIPE_PRICE_ID_MONITOR),
    officialLineUrl: resolveOfficialLineUrl(env),
  };
}

export function resolvePriceIdForPlan(
  config: StripeBillingConfig,
  plan: CliBillingPlan,
): string | null {
  switch (plan) {
    case 'monthly':
      return config.priceIdMonthly;
    case 'yearly':
      return config.priceIdYearly;
    case 'monitor':
      return config.priceIdMonitor;
  }
}

export function resolvePlanTypeFromPriceId(
  config: StripeBillingConfig,
  priceId: string | null | undefined,
  fallback?: BillingPlanType | null,
): BillingPlanType {
  if (typeof priceId === 'string' && priceId.trim().length > 0) {
    const trimmed = priceId.trim();
    if (config.priceIdMonthly && trimmed === config.priceIdMonthly) return 'monthly';
    if (config.priceIdYearly && trimmed === config.priceIdYearly) return 'yearly';
    if (config.priceIdMonitor && trimmed === config.priceIdMonitor) return 'monitor';
  }
  if (fallback && isBillingPlanType(fallback)) {
    return fallback;
  }
  return 'monthly';
}

export function mapStripeSubscriptionStatus(rawStatus: unknown): BillingStatus {
  switch (rawStatus) {
    case 'trialing':
      return 'trialing';
    case 'active':
      return 'active';
    case 'past_due':
      return 'past_due';
    case 'unpaid':
      return 'unpaid';
    case 'canceled':
      return 'canceled';
    case 'incomplete':
      return 'past_due';
    case 'incomplete_expired':
      return 'canceled';
    case 'paused':
      return 'past_due';
    default:
      return 'past_due';
  }
}

export function canTenantPostSlots(billing: Pick<TenantBilling, 'status'> | null | undefined): boolean {
  if (!billing) return true;
  switch (billing.status) {
    case 'free_monitor':
    case 'trialing':
    case 'active':
      return true;
    case 'past_due':
    case 'unpaid':
    case 'canceled':
      return false;
    default:
      return false;
  }
}

export interface PublicTenantBillingSummary {
  planType: BillingPlanType;
  status: BillingStatus;
  cancelAtPeriodEnd: boolean;
  trialEnd: string | null;
  currentPeriodEnd: string | null;
  canPostSlots: boolean;
  hasPortal: boolean;
}

export function buildPublicBillingSummary(
  billing: TenantBilling | null | undefined,
): PublicTenantBillingSummary {
  if (!billing) {
    return {
      planType: 'free_monitor',
      status: 'free_monitor',
      cancelAtPeriodEnd: false,
      trialEnd: null,
      currentPeriodEnd: null,
      canPostSlots: true,
      hasPortal: false,
    };
  }
  return {
    planType: billing.planType,
    status: billing.status,
    cancelAtPeriodEnd: billing.cancelAtPeriodEnd,
    trialEnd: billing.trialEnd ? billing.trialEnd.toISOString() : null,
    currentPeriodEnd: billing.currentPeriodEnd ? billing.currentPeriodEnd.toISOString() : null,
    canPostSlots: canTenantPostSlots(billing),
    hasPortal: Boolean(billing.stripeCustomerId),
  };
}

export function sanitizeOptionalStoreName(raw: unknown): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false };
  }
  const normalized = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (normalized.length === 0) {
    return { ok: true, value: undefined };
  }
  if (normalized.length > MAX_STORE_NAME_LENGTH) {
    return { ok: false };
  }
  return { ok: true, value: normalized };
}

export function formatThanksReferenceCode(sessionId: unknown): string | null {
  if (!isStripeCheckoutSessionId(sessionId)) {
    return null;
  }
  const alnum = sessionId.replace(/[^A-Za-z0-9]/g, '');
  if (alnum.length < 8) {
    return null;
  }
  return `REF-${alnum.slice(-8).toUpperCase()}`;
}

export type StripeWebhookVerifyResult =
  | { ok: true; timestamp: number }
  | {
      ok: false;
      reason:
        | 'missing_header'
        | 'invalid_header'
        | 'timestamp_out_of_range'
        | 'signature_mismatch';
    };

export function signStripeWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const ts = Math.trunc(timestampSeconds);
  const sig = createHmac('sha256', webhookSecret)
    .update(`${ts}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${ts},v1=${sig}`;
}

export function verifyStripeWebhookSignature(params: {
  rawBody: string;
  signatureHeader: string | undefined;
  webhookSecret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): StripeWebhookVerifyResult {
  const {
    rawBody,
    signatureHeader,
    webhookSecret,
    nowSeconds = Math.floor(Date.now() / 1000),
    toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  } = params;

  if (typeof signatureHeader !== 'string' || signatureHeader.trim().length === 0) {
    return { ok: false, reason: 'missing_header' };
  }

  let timestampStr: string | null = null;
  const v1Signatures: string[] = [];

  for (const part of signatureHeader.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (key === 't' && timestampStr === null) {
      timestampStr = value;
    } else if (key === 'v1' && value.length > 0) {
      v1Signatures.push(value);
    }
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr) || v1Signatures.length === 0) {
    return { ok: false, reason: 'invalid_header' };
  }

  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    return { ok: false, reason: 'invalid_header' };
  }

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'timestamp_out_of_range' };
  }

  const expectedDigest = createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest();

  for (const candidate of v1Signatures) {
    if (!/^[0-9a-fA-F]{64}$/.test(candidate)) {
      continue;
    }
    const candidateBuf = Buffer.from(candidate, 'hex');
    if (
      candidateBuf.length === expectedDigest.length
      && timingSafeEqual(candidateBuf, expectedDigest)
    ) {
      return { ok: true, timestamp };
    }
  }

  return { ok: false, reason: 'signature_mismatch' };
}

export class StripeApiError extends Error {
  constructor(
    readonly kind: 'network' | 'timeout' | 'http_error' | 'invalid_response',
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(`Stripe API error (${kind}${status !== undefined ? `:${status}` : ''})`);
    this.name = 'StripeApiError';
  }
}

export interface CreateStripeCheckoutSessionParams {
  priceId: string;
  planType: CliBillingPlan;
  trialPeriodDays?: number;
  successUrl: string;
  cancelUrl: string;
  collectStoreName?: boolean;
  storeName?: string;
  tenantId?: string;
}

export interface StripeCheckoutSessionResult {
  id: string;
  url: string;
}

export interface CreateStripeBillingPortalParams {
  customerId: string;
  returnUrl: string;
}

export interface StripeBillingPortalResult {
  url: string;
}

export interface StripeSubscriptionSnapshot {
  id: string;
  customerId: string | null;
  status: string;
  priceId: string | null;
  trialEnd: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  metadataTenantId: string | null;
  metadataPlanType: BillingPlanType | null;
}

export interface StripeBillingClient {
  createCheckoutSession(params: CreateStripeCheckoutSessionParams): Promise<StripeCheckoutSessionResult>;
  createBillingPortalSession(params: CreateStripeBillingPortalParams): Promise<StripeBillingPortalResult>;
  getSubscription(subscriptionId: string): Promise<StripeSubscriptionSnapshot>;
  updateSubscriptionMetadata(
    subscriptionId: string,
    metadata: Record<string, string>,
  ): Promise<StripeSubscriptionSnapshot>;
}

function unixSecondsToDate(value: unknown): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return new Date(Math.trunc(value) * 1000);
}

function readStringId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  if (value && typeof value === 'object') {
    const id = (value as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim().length > 0) {
      return id.trim();
    }
  }
  return null;
}

function readMetadataField(obj: unknown, key: string): string | null {
  if (!obj || typeof obj !== 'object') return null;
  const meta = (obj as Record<string, unknown>).metadata;
  if (!meta || typeof meta !== 'object') return null;
  const value = (meta as Record<string, unknown>)[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseSubscriptionObject(raw: unknown): StripeSubscriptionSnapshot {
  if (!raw || typeof raw !== 'object') {
    throw new StripeApiError('invalid_response');
  }
  const obj = raw as Record<string, unknown>;
  const id = readStringId(obj.id);
  const status = typeof obj.status === 'string' ? obj.status : '';
  if (!id || !status) {
    throw new StripeApiError('invalid_response');
  }

  let priceId: string | null = null;
  let itemPeriodEnd: unknown = null;
  const items = obj.items as { data?: unknown[] } | undefined;
  if (items && Array.isArray(items.data) && items.data.length > 0) {
    const first = items.data[0] as Record<string, unknown> | undefined;
    if (first && typeof first === 'object') {
      priceId = readStringId(first.price) ?? readStringId(first.plan);
      itemPeriodEnd = first.current_period_end;
    }
  }

  const rawTenantId = readMetadataField(obj, 'tenantId');
  const rawPlanType = readMetadataField(obj, 'planType');

  return {
    id,
    customerId: readStringId(obj.customer),
    status,
    priceId,
    trialEnd: unixSecondsToDate(obj.trial_end),
    currentPeriodEnd: unixSecondsToDate(obj.current_period_end ?? itemPeriodEnd),
    cancelAtPeriodEnd: obj.cancel_at_period_end === true,
    metadataTenantId: isTenantId(rawTenantId) ? rawTenantId : null,
    metadataPlanType: isBillingPlanType(rawPlanType) ? rawPlanType : null,
  };
}

export interface FetchStripeBillingClientOptions {
  secretKey: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export function createFetchStripeBillingClient({
  secretKey,
  apiBaseUrl = DEFAULT_STRIPE_API_BASE_URL,
  timeoutMs = DEFAULT_STRIPE_TIMEOUT_MS,
  fetch: fetchImpl = globalThis.fetch,
}: FetchStripeBillingClientOptions): StripeBillingClient {
  const normalizedBase = apiBaseUrl.replace(/\/+$/, '');

  async function request(
    method: 'GET' | 'POST',
    path: string,
    formParams?: URLSearchParams,
  ): Promise<Record<string, unknown>> {
    const url = `${normalizedBase}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${secretKey}`,
    };
    let body: string | undefined;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = formParams ? formParams.toString() : '';
    }

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined && { body }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new StripeApiError('timeout', undefined, true);
      }
      throw new StripeApiError('network', undefined, true);
    }

    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      throw new StripeApiError('http_error', response.status, retryable);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new StripeApiError('invalid_response', response.status, false);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new StripeApiError('invalid_response', response.status, false);
    }
    return parsed as Record<string, unknown>;
  }

  return {
    async createCheckoutSession(params) {
      const form = new URLSearchParams();
      form.set('mode', 'subscription');
      form.set('line_items[0][price]', params.priceId);
      form.set('line_items[0][quantity]', '1');
      form.set('payment_method_collection', 'always');
      form.set('success_url', params.successUrl);
      form.set('cancel_url', params.cancelUrl);
      form.set('metadata[planType]', params.planType);
      form.set('subscription_data[metadata][planType]', params.planType);

      if (params.trialPeriodDays !== undefined && params.trialPeriodDays > 0) {
        form.set('subscription_data[trial_period_days]', String(Math.trunc(params.trialPeriodDays)));
      }

      if (params.tenantId) {
        form.set('client_reference_id', params.tenantId);
        form.set('metadata[tenantId]', params.tenantId);
        form.set('subscription_data[metadata][tenantId]', params.tenantId);
      }

      if (params.collectStoreName !== false) {
        form.set('custom_fields[0][key]', 'store_name');
        form.set('custom_fields[0][label][type]', 'custom');
        form.set('custom_fields[0][label][custom]', '店舗名');
        form.set('custom_fields[0][type]', 'text');
        form.set('custom_fields[0][optional]', 'false');
        form.set('custom_fields[0][text][maximum_length]', String(MAX_STORE_NAME_LENGTH));
        if (params.storeName) {
          form.set('custom_fields[0][text][default_value]', params.storeName);
        }
      }

      if (params.storeName) {
        form.set('metadata[storeName]', params.storeName);
      }

      const data = await request('POST', '/checkout/sessions', form);
      const id = data.id;
      const url = parseSafeHttpsUrlString(typeof data.url === 'string' ? data.url : undefined);
      if (!isStripeCheckoutSessionId(id) || !url) {
        throw new StripeApiError('invalid_response');
      }
      return { id, url };
    },

    async createBillingPortalSession(params) {
      const form = new URLSearchParams();
      form.set('customer', params.customerId);
      form.set('return_url', params.returnUrl);

      const data = await request('POST', '/billing_portal/sessions', form);
      const url = parseSafeHttpsUrlString(typeof data.url === 'string' ? data.url : undefined);
      if (!url) {
        throw new StripeApiError('invalid_response');
      }
      return { url };
    },

    async getSubscription(subscriptionId) {
      const data = await request('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
      return parseSubscriptionObject(data);
    },

    async updateSubscriptionMetadata(subscriptionId, metadata) {
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(metadata)) {
        form.set(`metadata[${key}]`, value);
      }
      const data = await request('POST', `/subscriptions/${encodeURIComponent(subscriptionId)}`, form);
      return parseSubscriptionObject(data);
    },
  };
}

function extractStoreNameFromCheckoutSession(obj: Record<string, unknown>): string | null {
  const customFields = obj.custom_fields;
  if (Array.isArray(customFields)) {
    for (const field of customFields) {
      if (!field || typeof field !== 'object') continue;
      const rec = field as Record<string, unknown>;
      if (rec.key === 'store_name' && rec.text && typeof rec.text === 'object') {
        const val = (rec.text as Record<string, unknown>).value;
        const sanitized = sanitizeOptionalStoreName(val);
        if (sanitized.ok && sanitized.value) {
          return sanitized.value;
        }
      }
    }
  }
  const fromMeta = sanitizeOptionalStoreName(readMetadataField(obj, 'storeName'));
  return fromMeta.ok ? (fromMeta.value ?? null) : null;
}

function extractCustomerEmailFromCheckoutSession(obj: Record<string, unknown>): string | null {
  const details = obj.customer_details;
  if (details && typeof details === 'object') {
    const email = (details as Record<string, unknown>).email;
    if (typeof email === 'string' && email.trim().length > 0) {
      return email.trim();
    }
  }
  if (typeof obj.customer_email === 'string' && obj.customer_email.trim().length > 0) {
    return obj.customer_email.trim();
  }
  return null;
}

function extractSubscriptionIdFromInvoice(obj: Record<string, unknown>): string | null {
  const direct = readStringId(obj.subscription);
  if (direct) return direct;
  const parent = obj.parent as Record<string, unknown> | undefined;
  if (parent && typeof parent === 'object') {
    const subDetails = parent.subscription_details as Record<string, unknown> | undefined;
    if (subDetails && typeof subDetails === 'object') {
      const nested = readStringId(subDetails.subscription);
      if (nested) return nested;
    }
  }
  const lines = obj.lines as { data?: unknown[] } | undefined;
  if (lines && Array.isArray(lines.data) && lines.data.length > 0) {
    const first = lines.data[0] as Record<string, unknown> | undefined;
    if (first && typeof first === 'object') {
      const fromLine = readStringId(first.subscription);
      if (fromLine) return fromLine;
    }
  }
  return null;
}

function extractTenantIdFromInvoice(obj: Record<string, unknown>): string | null {
  const candidates = [
    readMetadataField(obj.subscription_details, 'tenantId'),
    readMetadataField((obj.parent as Record<string, unknown> | undefined)?.subscription_details, 'tenantId'),
    readMetadataField(obj, 'tenantId'),
  ];
  for (const candidate of candidates) {
    if (isTenantId(candidate)) return candidate;
  }
  return null;
}

function extractPeriodEndFromInvoice(obj: Record<string, unknown>): Date | null {
  const lines = obj.lines as { data?: unknown[] } | undefined;
  if (lines && Array.isArray(lines.data) && lines.data.length > 0) {
    let maxEnd = 0;
    for (const line of lines.data) {
      if (!line || typeof line !== 'object') continue;
      const period = (line as Record<string, unknown>).period as Record<string, unknown> | undefined;
      if (period && typeof period.end === 'number' && Number.isFinite(period.end) && period.end > maxEnd) {
        maxEnd = period.end;
      }
    }
    if (maxEnd > 0) {
      return unixSecondsToDate(maxEnd);
    }
  }
  return unixSecondsToDate(obj.period_end);
}

export interface ProcessStripeWebhookEventParams {
  event: Record<string, unknown>;
  store: FirestoreAdapter;
  config: StripeBillingConfig;
  stripeClient?: StripeBillingClient | null;
  logInfo?: (message: string) => void;
  logError?: (message: string) => void;
}

export type ProcessStripeWebhookEventResult =
  | { status: 'processed'; eventId: string; eventType: string; applied: boolean }
  | { status: 'duplicate'; eventId: string; eventType: string }
  | { status: 'in_progress'; eventId: string; eventType: string }
  | { status: 'ignored'; eventId: string; eventType: string }
  | { status: 'invalid_event' };

export async function processStripeWebhookEvent({
  event,
  store,
  config,
  stripeClient,
  logInfo = console.log,
  logError = console.error,
}: ProcessStripeWebhookEventParams): Promise<ProcessStripeWebhookEventResult> {
  const eventId = event.id;
  const eventType = typeof event.type === 'string' ? event.type.trim() : '';
  const eventCreated = typeof event.created === 'number' && Number.isFinite(event.created) && event.created >= 0
    ? Math.trunc(event.created)
    : 0;
  const data = event.data as Record<string, unknown> | undefined;
  const obj = data && typeof data === 'object' ? data.object as Record<string, unknown> | undefined : undefined;

  if (!isStripeEventId(eventId) || !eventType || !obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { status: 'invalid_event' };
  }

  const claim = await store.claimStripeWebhookEvent(eventId, {
    type: eventType,
    stripeCreated: eventCreated,
  });

  if (claim === 'already_completed') {
    logInfo(JSON.stringify({
      event: 'stripe_webhook_duplicate',
      stripeEventId: eventId,
      stripeEventType: eventType,
    }));
    return { status: 'duplicate', eventId, eventType };
  }

  if (claim === 'in_progress') {
    return { status: 'in_progress', eventId, eventType };
  }

  try {
    let applied = false;
    let handled = true;

    if (eventType === 'checkout.session.completed') {
      const checkoutSessionId = obj.id;
      const customerId = readStringId(obj.customer);
      const subscriptionId = readStringId(obj.subscription);
      const rawTenantMeta = readMetadataField(obj, 'tenantId')
        ?? (typeof obj.client_reference_id === 'string' ? obj.client_reference_id.trim() : null);
      const metadataTenantId = isTenantId(rawTenantMeta) ? rawTenantMeta : null;
      const rawPlanMeta = readMetadataField(obj, 'planType');
      const fallbackPlan = isBillingPlanType(rawPlanMeta) ? rawPlanMeta : null;
      const storeName = extractStoreNameFromCheckoutSession(obj);
      const customerEmail = extractCustomerEmailFromCheckoutSession(obj);

      if (isStripeCheckoutSessionId(checkoutSessionId) && customerId) {
        let subSnapshot: StripeSubscriptionSnapshot | null = null;
        if (subscriptionId && stripeClient) {
          subSnapshot = await stripeClient.getSubscription(subscriptionId);
        } else if (obj.subscription && typeof obj.subscription === 'object') {
          subSnapshot = parseSubscriptionObject(obj.subscription);
        }

        const resolvedTenantId = metadataTenantId ?? subSnapshot?.metadataTenantId ?? null;
        const planType = resolvePlanTypeFromPriceId(
          config,
          subSnapshot?.priceId,
          subSnapshot?.metadataPlanType ?? fallbackPlan,
        );
        const status: BillingStatus = subSnapshot
          ? mapStripeSubscriptionStatus(subSnapshot.status)
          : (obj.payment_status === 'paid' || obj.payment_status === 'no_payment_required' ? 'active' : 'trialing');
        const trialEnd = subSnapshot?.trialEnd ?? null;
        const currentPeriodEnd = subSnapshot?.currentPeriodEnd ?? null;
        const cancelAtPeriodEnd = subSnapshot?.cancelAtPeriodEnd ?? false;

        const signupRes = await store.upsertBillingSignup(checkoutSessionId, {
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
          planType,
          status,
          trialEnd,
          currentPeriodEnd,
          cancelAtPeriodEnd,
          storeName,
          customerEmail,
          linkedTenantId: resolvedTenantId,
          stripeEventCreated: eventCreated,
        });
        applied = signupRes.applied;

        if (resolvedTenantId) {
          const tenantRes = await store.upsertTenantBilling(resolvedTenantId, {
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            planType,
            status,
            trialEnd,
            currentPeriodEnd,
            cancelAtPeriodEnd,
            checkoutSessionId,
            stripeEventCreated: eventCreated,
          });
          applied = applied || tenantRes.applied;
        }

        logInfo(JSON.stringify({
          event: 'stripe_webhook_checkout_completed',
          stripeEventId: eventId,
          ...(resolvedTenantId && { tenantId: resolvedTenantId }),
          planType,
          billingStatus: status,
          applied,
        }));
      }
    } else if (
      eventType === 'customer.subscription.updated'
      || eventType === 'customer.subscription.deleted'
    ) {
      const snapshot = parseSubscriptionObject(obj);
      const status: BillingStatus = eventType === 'customer.subscription.deleted'
        ? 'canceled'
        : mapStripeSubscriptionStatus(snapshot.status);
      const cancelAtPeriodEnd = eventType === 'customer.subscription.deleted'
        ? false
        : snapshot.cancelAtPeriodEnd;

      const signup = await store.findBillingSignupBySubscriptionId(snapshot.id);
      const existingTenantBilling = snapshot.metadataTenantId
        ? await store.getTenantBilling(snapshot.metadataTenantId)
        : await store.findTenantBillingBySubscriptionId(snapshot.id);
      const targetTenantId =
        snapshot.metadataTenantId
        ?? existingTenantBilling?.tenantId
        ?? signup?.linkedTenantId
        ?? null;

      const planType = resolvePlanTypeFromPriceId(
        config,
        snapshot.priceId,
        snapshot.metadataPlanType ?? existingTenantBilling?.planType ?? signup?.planType ?? null,
      );

      if (signup) {
        const res = await store.upsertBillingSignup(signup.checkoutSessionId, {
          ...(snapshot.customerId && { stripeCustomerId: snapshot.customerId }),
          stripeSubscriptionId: snapshot.id,
          planType,
          status,
          trialEnd: snapshot.trialEnd,
          currentPeriodEnd: snapshot.currentPeriodEnd,
          cancelAtPeriodEnd,
          ...(targetTenantId && { linkedTenantId: targetTenantId }),
          stripeEventCreated: eventCreated,
        });
        applied = applied || res.applied;
      }

      if (targetTenantId) {
        const res = await store.upsertTenantBilling(targetTenantId, {
          ...(snapshot.customerId && { stripeCustomerId: snapshot.customerId }),
          stripeSubscriptionId: snapshot.id,
          planType,
          status,
          trialEnd: snapshot.trialEnd,
          currentPeriodEnd: snapshot.currentPeriodEnd,
          cancelAtPeriodEnd,
          ...(signup && { checkoutSessionId: signup.checkoutSessionId }),
          stripeEventCreated: eventCreated,
        });
        applied = applied || res.applied;
      }

      logInfo(JSON.stringify({
        event: eventType === 'customer.subscription.deleted'
          ? 'stripe_webhook_subscription_deleted'
          : 'stripe_webhook_subscription_updated',
        stripeEventId: eventId,
        ...(targetTenantId && { tenantId: targetTenantId }),
        planType,
        billingStatus: status,
        cancelAtPeriodEnd,
        applied,
      }));
    } else if (eventType === 'invoice.payment_failed') {
      const subscriptionId = extractSubscriptionIdFromInvoice(obj);
      const customerId = readStringId(obj.customer);
      if (subscriptionId) {
        const signup = await store.findBillingSignupBySubscriptionId(subscriptionId);
        const invoiceTenantId = extractTenantIdFromInvoice(obj);
        const existingTenantBilling = invoiceTenantId
          ? await store.getTenantBilling(invoiceTenantId)
          : await store.findTenantBillingBySubscriptionId(subscriptionId);
        const targetTenantId =
          invoiceTenantId
          ?? existingTenantBilling?.tenantId
          ?? signup?.linkedTenantId
          ?? null;

        if (signup) {
          const res = await store.upsertBillingSignup(signup.checkoutSessionId, {
            ...(customerId && { stripeCustomerId: customerId }),
            stripeSubscriptionId: subscriptionId,
            status: 'past_due',
            stripeEventCreated: eventCreated,
            preserveCanceled: true,
          });
          applied = applied || res.applied;
        }

        if (targetTenantId) {
          const res = await store.upsertTenantBilling(targetTenantId, {
            ...(customerId && { stripeCustomerId: customerId }),
            stripeSubscriptionId: subscriptionId,
            status: 'past_due',
            stripeEventCreated: eventCreated,
            preserveCanceled: true,
          });
          applied = applied || res.applied;
        }

        logInfo(JSON.stringify({
          event: 'stripe_webhook_invoice_payment_failed',
          stripeEventId: eventId,
          ...(targetTenantId && { tenantId: targetTenantId }),
          billingStatus: 'past_due',
          applied,
        }));
      }
    } else if (eventType === 'invoice.paid') {
      const subscriptionId = extractSubscriptionIdFromInvoice(obj);
      const customerId = readStringId(obj.customer);
      if (subscriptionId) {
        const signup = await store.findBillingSignupBySubscriptionId(subscriptionId);
        const invoiceTenantId = extractTenantIdFromInvoice(obj);
        const existingTenantBilling = invoiceTenantId
          ? await store.getTenantBilling(invoiceTenantId)
          : await store.findTenantBillingBySubscriptionId(subscriptionId);

        let subSnapshot: StripeSubscriptionSnapshot | null = null;
        if (stripeClient) {
          subSnapshot = await stripeClient.getSubscription(subscriptionId);
        }

        const targetTenantId =
          invoiceTenantId
          ?? subSnapshot?.metadataTenantId
          ?? existingTenantBilling?.tenantId
          ?? signup?.linkedTenantId
          ?? null;

        const periodEnd = subSnapshot?.currentPeriodEnd ?? extractPeriodEndFromInvoice(obj);
        const nextStatus: BillingStatus = subSnapshot
          ? mapStripeSubscriptionStatus(subSnapshot.status)
          : (existingTenantBilling?.status === 'trialing' || signup?.status === 'trialing'
            ? (obj.amount_paid === 0 ? 'trialing' : 'active')
            : 'active');
        const planType = subSnapshot
          ? resolvePlanTypeFromPriceId(
              config,
              subSnapshot.priceId,
              subSnapshot.metadataPlanType ?? existingTenantBilling?.planType ?? signup?.planType ?? null,
            )
          : (existingTenantBilling?.planType ?? signup?.planType ?? 'monthly');

        if (signup) {
          const res = await store.upsertBillingSignup(signup.checkoutSessionId, {
            ...(customerId && { stripeCustomerId: customerId }),
            stripeSubscriptionId: subscriptionId,
            planType,
            status: nextStatus,
            ...(subSnapshot && {
              trialEnd: subSnapshot.trialEnd,
              cancelAtPeriodEnd: subSnapshot.cancelAtPeriodEnd,
            }),
            ...(periodEnd !== null && { currentPeriodEnd: periodEnd }),
            ...(targetTenantId && { linkedTenantId: targetTenantId }),
            stripeEventCreated: eventCreated,
            preserveCanceled: !subSnapshot,
          });
          applied = applied || res.applied;
        }

        if (targetTenantId) {
          const res = await store.upsertTenantBilling(targetTenantId, {
            ...(customerId && { stripeCustomerId: customerId }),
            stripeSubscriptionId: subscriptionId,
            planType,
            status: nextStatus,
            ...(subSnapshot && {
              trialEnd: subSnapshot.trialEnd,
              cancelAtPeriodEnd: subSnapshot.cancelAtPeriodEnd,
            }),
            ...(periodEnd !== null && { currentPeriodEnd: periodEnd }),
            ...(signup && { checkoutSessionId: signup.checkoutSessionId }),
            stripeEventCreated: eventCreated,
            preserveCanceled: !subSnapshot,
          });
          applied = applied || res.applied;
        }

        logInfo(JSON.stringify({
          event: 'stripe_webhook_invoice_paid',
          stripeEventId: eventId,
          ...(targetTenantId && { tenantId: targetTenantId }),
          planType,
          billingStatus: nextStatus,
          applied,
        }));
      }
    } else {
      handled = false;
    }

    await store.completeStripeWebhookEvent(eventId);

    return handled
      ? { status: 'processed', eventId, eventType, applied }
      : { status: 'ignored', eventId, eventType };
  } catch (error) {
    try {
      await store.releaseStripeWebhookEvent(eventId);
    } catch {
      // Best-effort claim release; stale processing lease still allows retry.
    }
    const kind = error instanceof StripeApiError
      ? error.kind
      : (error instanceof Error ? error.name : 'unknown');
    const httpStatus = error instanceof StripeApiError ? (error.status ?? null) : null;
    logError(JSON.stringify({
      event: 'stripe_webhook_processing_failed',
      stripeEventId: eventId,
      stripeEventType: eventType,
      kind,
      ...(httpStatus !== null && { status: httpStatus }),
    }));
    throw error;
  }
}
