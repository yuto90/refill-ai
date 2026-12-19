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

const STRICT_HTTPS_BARE_ORIGIN_PATTERN = /^https:\/\/[^/\\?#@\s]+\/?(?![\s\S])/i;

export function parseSafeHttpsOrigin(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed
    || /[\u0000-\u001f\u007f\s]/.test(trimmed)
    || !STRICT_HTTPS_BARE_ORIGIN_PATTERN.test(trimmed)
  ) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:'
      || !parsed.hostname
      || parsed.username !== ''
      || parsed.password !== ''
      || (parsed.pathname !== '' && parsed.pathname !== '/')
      || parsed.search !== ''
      || parsed.hash !== ''
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveBillingPublicOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.PUBLIC_BASE_URL, env.LP_PUBLIC_BASE_URL, env.LP_SITE_URL];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return parseSafeHttpsOrigin(raw);
    }
  }
  return null;
}

export function resolveOfficialLineUrl(env: NodeJS.ProcessEnv = process.env): string {
  return parseSafeHttpsUrlString(env.LP_OFFICIAL_LINE_URL) ?? DEFAULT_OFFICIAL_LINE_URL;
}

const STRIPE_SECRET_KEY_PATTERN = /^(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}$/;
const STRIPE_PRICE_ID_PATTERN = /^price_[A-Za-z0-9_]{4,}$/;

function readTrimmedEnv(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseValidStripeSecretKey(raw: string | undefined): string | null {
  const trimmed = readTrimmedEnv(raw);
  if (!trimmed || !STRIPE_SECRET_KEY_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseValidStripePriceId(raw: string | undefined): string | null {
  const trimmed = readTrimmedEnv(raw);
  if (!trimmed || !STRIPE_PRICE_ID_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function resolveStripeBillingConfig(env: NodeJS.ProcessEnv = process.env): StripeBillingConfig {
  return {
    secretKey: parseValidStripeSecretKey(env.STRIPE_SECRET_KEY),
    webhookSecret: readTrimmedEnv(env.STRIPE_WEBHOOK_SECRET),
    priceIdMonthly: parseValidStripePriceId(env.STRIPE_PRICE_ID_MONTHLY),
    priceIdYearly: parseValidStripePriceId(env.STRIPE_PRICE_ID_YEARLY),
    priceIdMonitor: parseValidStripePriceId(env.STRIPE_PRICE_ID_MONITOR),
    officialLineUrl: resolveOfficialLineUrl(env),
  };
}

export interface SelfServeCheckoutReadiness {
  enabled: boolean;
  monthlyReady: boolean;
  yearlyReady: boolean;
  hasSecretKey: boolean;
  publicOrigin: string | null;
}

export function resolveSelfServeCheckoutReadiness(
  env: NodeJS.ProcessEnv = process.env,
): SelfServeCheckoutReadiness {
  const config = resolveStripeBillingConfig(env);
  const publicOrigin = resolveBillingPublicOrigin(env);
  const hasSecretKey = Boolean(config.secretKey);
  const monthlyReady = Boolean(hasSecretKey && config.priceIdMonthly && publicOrigin);
  const yearlyReady = Boolean(hasSecretKey && config.priceIdYearly && publicOrigin);
  return {
    enabled: monthlyReady && yearlyReady,
    monthlyReady,
    yearlyReady,
    hasSecretKey,
    publicOrigin,
  };
}

export function isSelfServeCheckoutEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveSelfServeCheckoutReadiness(env).enabled;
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

export function resolvePlanTypeWithConfidence(
  config: StripeBillingConfig,
  priceId: string | null | undefined,
  fallback?: BillingPlanType | null,
): { planType: BillingPlanType; resolved: boolean } {
  if (typeof priceId === 'string' && priceId.trim().length > 0) {
    const trimmed = priceId.trim();
    if (config.priceIdMonthly && trimmed === config.priceIdMonthly) {
      return { planType: 'monthly', resolved: true };
    }
    if (config.priceIdYearly && trimmed === config.priceIdYearly) {
      return { planType: 'yearly', resolved: true };
    }
    if (config.priceIdMonitor && trimmed === config.priceIdMonitor) {
      return { planType: 'monitor', resolved: true };
    }
  }
  if (fallback && isBillingPlanType(fallback)) {
    return { planType: fallback, resolved: true };
  }
  return { planType: 'monthly', resolved: false };
}

export function resolvePlanTypeFromPriceId(
  config: StripeBillingConfig,
  priceId: string | null | undefined,
  fallback?: BillingPlanType | null,
): BillingPlanType {
  return resolvePlanTypeWithConfidence(config, priceId, fallback).planType;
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

export function normalizeSubscriptionCancellation(params: {
  status: BillingStatus;
  cancelAtPeriodEnd: boolean;
  cancelAt: Date | null | undefined;
}): { cancelAtPeriodEnd: boolean; cancelAt: Date | null } {
  if (params.status === 'canceled') {
    return { cancelAtPeriodEnd: false, cancelAt: null };
  }
  const validCancelAt =
    params.cancelAt instanceof Date && Number.isFinite(params.cancelAt.getTime())
      ? new Date(params.cancelAt.getTime())
      : null;
  return {
    cancelAtPeriodEnd: params.cancelAtPeriodEnd === true || validCancelAt !== null,
    cancelAt: validCancelAt,
  };
}

export interface PublicTenantBillingSummary {
  planType: BillingPlanType;
  status: BillingStatus;
  cancelAtPeriodEnd: boolean;
  cancelAt: string | null;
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
      cancelAt: null,
      trialEnd: null,
      currentPeriodEnd: null,
      canPostSlots: true,
      hasPortal: false,
    };
  }
  const cancellation = normalizeSubscriptionCancellation({
    status: billing.status,
    cancelAtPeriodEnd: billing.cancelAtPeriodEnd === true,
    cancelAt: billing.cancelAt ?? null,
  });
  return {
    planType: billing.planType,
    status: billing.status,
    cancelAtPeriodEnd: cancellation.cancelAtPeriodEnd,
    cancelAt: cancellation.cancelAt ? cancellation.cancelAt.toISOString() : null,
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

function toRawBuffer(rawBody: string | Uint8Array | Buffer): Buffer {
  if (typeof rawBody === 'string') {
    return Buffer.from(rawBody, 'utf8');
  }
  return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
}

export function signStripeWebhookPayload(
  rawBody: string | Uint8Array | Buffer,
  webhookSecret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const ts = Math.trunc(timestampSeconds);
  const signedPayload = Buffer.concat([
    Buffer.from(`${ts}.`, 'utf8'),
    toRawBuffer(rawBody),
  ]);
  const sig = createHmac('sha256', webhookSecret)
    .update(signedPayload)
    .digest('hex');
  return `t=${ts},v1=${sig}`;
}

export function verifyStripeWebhookSignature(params: {
  rawBody: string | Uint8Array | Buffer;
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

  const signedPayload = Buffer.concat([
    Buffer.from(`${timestamp}.`, 'utf8'),
    toRawBuffer(rawBody),
  ]);
  const expectedDigest = createHmac('sha256', webhookSecret)
    .update(signedPayload)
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

export function decodeWebhookJsonPayload(
  rawBytes: Uint8Array | Buffer,
): { ok: true; value: Record<string, unknown> } | { ok: false } {
  const buf = toRawBuffer(rawBytes);
  const sliced =
    buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      ? buf.subarray(3)
      : buf;
  let parsed: unknown;
  try {
    parsed = JSON.parse(sliced.toString('utf8'));
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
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
  cancelAt: Date | null;
  createdAtSeconds?: number | null;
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

// Firestore Timestamp.fromDate maximum supported UTC second (9999-12-31T23:59:59Z).
const MAX_FIRESTORE_TIMESTAMP_SECONDS = 253_402_300_799;

function unixSecondsToDate(value: unknown): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const seconds = Math.trunc(value);
  if (seconds <= 0 || seconds > MAX_FIRESTORE_TIMESTAMP_SECONDS) {
    return null;
  }
  const dt = new Date(seconds * 1000);
  return Number.isFinite(dt.getTime()) ? dt : null;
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
  const createdAtSeconds =
    typeof obj.created === 'number' && Number.isFinite(obj.created) && obj.created > 0
      ? Math.trunc(obj.created)
      : null;

  const mappedStatus = mapStripeSubscriptionStatus(status);
  const cancellation = normalizeSubscriptionCancellation({
    status: mappedStatus,
    cancelAtPeriodEnd: obj.cancel_at_period_end === true,
    cancelAt: unixSecondsToDate(obj.cancel_at),
  });

  return {
    id,
    customerId: readStringId(obj.customer),
    status,
    priceId,
    trialEnd: unixSecondsToDate(obj.trial_end),
    currentPeriodEnd: unixSecondsToDate(obj.current_period_end ?? itemPeriodEnd),
    cancelAtPeriodEnd: cancellation.cancelAtPeriodEnd,
    cancelAt: cancellation.cancelAt,
    ...(createdAtSeconds !== null && { createdAtSeconds }),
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

    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined && { body }),
        signal,
      });
    } catch (error) {
      if (
        signal.aborted
        || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
      ) {
        throw new StripeApiError('timeout', undefined, true);
      }
      throw new StripeApiError('network', undefined, true);
    }

    if (!response.ok) {
      void response.body?.cancel?.().catch(() => {});
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new StripeApiError('http_error', response.status, retryable);
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      if (
        signal.aborted
        || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
      ) {
        throw new StripeApiError('timeout', response.status || undefined, true);
      }
      throw new StripeApiError('network', response.status || undefined, true);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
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

function extractPriceIdFromInvoice(obj: Record<string, unknown>): string | null {
  const lines = obj.lines as { data?: unknown[] } | undefined;
  if (lines && Array.isArray(lines.data)) {
    for (const line of lines.data) {
      if (!line || typeof line !== 'object') continue;
      const rec = line as Record<string, unknown>;
      const directPrice = readStringId(rec.price);
      if (directPrice) return directPrice;
      const pricing = rec.pricing as Record<string, unknown> | undefined;
      if (pricing && typeof pricing === 'object') {
        const priceDetails = pricing.price_details as Record<string, unknown> | undefined;
        const fromDetails = readStringId(priceDetails?.price);
        if (fromDetails) return fromDetails;
      }
      const plan = readStringId(rec.plan);
      if (plan) return plan;
    }
  }
  return null;
}

function extractPlanTypeFromInvoice(obj: Record<string, unknown>): BillingPlanType | null {
  const candidates = [
    readMetadataField(obj.subscription_details, 'planType'),
    readMetadataField((obj.parent as Record<string, unknown> | undefined)?.subscription_details, 'planType'),
    readMetadataField(obj, 'planType'),
  ];
  for (const candidate of candidates) {
    if (isBillingPlanType(candidate)) return candidate;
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
  | { status: 'stale_claim'; eventId: string; eventType: string }
  | { status: 'retry_later'; eventId: string; eventType: string }
  | { status: 'ignored'; eventId: string; eventType: string }
  | { status: 'invalid_event' };

function classifyStripeLookupError(error: unknown): 'retryable' | 'not_found' | 'permanent' {
  if (error instanceof StripeApiError) {
    if (error.kind === 'http_error' && error.status === 404) {
      return 'not_found';
    }
    if (
      error.retryable
      || error.kind === 'network'
      || error.kind === 'timeout'
      || (error.kind === 'http_error' && (
        error.status === 408
        || error.status === 429
        || (typeof error.status === 'number' && error.status >= 500)
      ))
    ) {
      return 'retryable';
    }
    return 'permanent';
  }
  return 'retryable';
}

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

  // Ignore non-subscription Checkout sessions (e.g. mode=setup/payment or missing/null subscription)
  // BEFORE claiming the webhook event so Firestore writes (including stripeWebhookEvents) and Stripe calls remain 0.
  if (eventType === 'checkout.session.completed') {
    const checkoutMode = typeof obj.mode === 'string' && obj.mode.trim().length > 0
      ? obj.mode.trim()
      : null;
    const checkoutSubId = readStringId(obj.subscription);
    if ((checkoutMode !== null && checkoutMode !== 'subscription') || !checkoutSubId) {
      logInfo(JSON.stringify({
        event: 'stripe_webhook_non_subscription_checkout_ignored',
        stripeEventId: eventId,
        stripeEventType: eventType,
        ...(checkoutMode !== null && { mode: checkoutMode }),
      }));
      return { status: 'ignored', eventId, eventType };
    }
  }

  const claim = await store.claimStripeWebhookEvent(eventId, {
    type: eventType,
    stripeCreated: eventCreated,
  });

  if (claim.status === 'already_completed') {
    logInfo(JSON.stringify({
      event: 'stripe_webhook_duplicate',
      stripeEventId: eventId,
      stripeEventType: eventType,
    }));
    return { status: 'duplicate', eventId, eventType };
  }

  if (claim.status === 'in_progress') {
    return { status: 'in_progress', eventId, eventType };
  }

  const claimToken = claim.claimToken;
  const webhookClaim = { eventId, claimToken };

  const releaseAndRetryLater = async (): Promise<ProcessStripeWebhookEventResult> => {
    try {
      await store.releaseStripeWebhookEvent(eventId, claimToken);
    } catch {
      // Best-effort claim release; stale processing lease still allows retry.
    }
    logError(JSON.stringify({
      event: 'stripe_webhook_retry_later',
      stripeEventId: eventId,
      stripeEventType: eventType,
    }));
    return { status: 'retry_later', eventId, eventType };
  };

  const fetchSubscriptionWithClassification = async (
    subscriptionId: string,
  ): Promise<
    | { status: 'ok'; snapshot: StripeSubscriptionSnapshot }
    | { status: 'retryable' }
    | { status: 'not_found' }
  > => {
    try {
      const snapshot = await stripeClient!.getSubscription(subscriptionId);
      return { status: 'ok', snapshot };
    } catch (err) {
      const errKind = classifyStripeLookupError(err);
      if (errKind === 'retryable') {
        return { status: 'retryable' };
      }
      if (errKind === 'not_found') {
        return { status: 'not_found' };
      }
      throw err;
    }
  };

  const MAX_SAME_SECOND_CAS_ATTEMPTS = 3;

  const syncWithSameSecondResolution = async (
    syncInput: Parameters<FirestoreAdapter['syncStripeBillingAtomically']>[0],
  ) => {
    let current = await store.syncStripeBillingAtomically(syncInput);
    if (current.status !== 'same_second_conflict' || !stripeClient) {
      return current;
    }

    for (let attempt = 1; attempt <= MAX_SAME_SECOND_CAS_ATTEMPTS; attempt += 1) {
      const fetched = await fetchSubscriptionWithClassification(current.subscriptionId);
      if (fetched.status === 'retryable') {
        return { status: 'lookup_retryable' as const };
      }
      if (fetched.status === 'not_found') {
        return { status: 'lookup_not_found' as const };
      }
      const authoritative = fetched.snapshot;
      const liveOnlyPlan = resolvePlanTypeWithConfidence(
        config,
        authoritative.priceId,
        authoritative.metadataPlanType,
      );
      const isInvoiceSync = syncInput.mode !== 'subscription_event' && syncInput.mode !== 'checkout_completed';
      const fallbackPlanFromInput =
        !liveOnlyPlan.resolved
        && syncInput.planType !== undefined
        && syncInput.planTypeResolved !== false
        && (!isInvoiceSync || syncInput.liveSubscriptionPlanConfirmed === true)
          ? syncInput.planType
          : null;
      const resolvedPlan = liveOnlyPlan.resolved
        ? liveOnlyPlan
        : (fallbackPlanFromInput !== null
          ? { planType: fallbackPlanFromInput, resolved: true }
          : { planType: syncInput.planType ?? 'monthly', resolved: false });
      const resolvedStatus = mapStripeSubscriptionStatus(authoritative.status);
      const authoritativeCanceledConfirmed = resolvedStatus === 'canceled';
      const cancellation = normalizeSubscriptionCancellation({
        status: resolvedStatus,
        cancelAtPeriodEnd: authoritative.cancelAtPeriodEnd,
        cancelAt: authoritative.cancelAt ?? null,
      });
      current = await store.syncStripeBillingAtomically({
        ...syncInput,
        ...(authoritative.customerId && { stripeCustomerId: authoritative.customerId }),
        stripeSubscriptionId: authoritative.id,
        planType: resolvedPlan.planType,
        planTypeResolved: resolvedPlan.resolved,
        liveSubscriptionPlanConfirmed: liveOnlyPlan.resolved,
        liveSubscriptionPeriodConfirmed: true,
        status: resolvedStatus,
        trialEnd: authoritative.trialEnd,
        currentPeriodEnd: authoritative.currentPeriodEnd,
        cancelAtPeriodEnd: cancellation.cancelAtPeriodEnd,
        cancelAt: cancellation.cancelAt,
        ...(typeof authoritative.createdAtSeconds === 'number' && authoritative.createdAtSeconds > 0
          && { subscriptionCreatedAt: authoritative.createdAtSeconds }),
        authoritativeSnapshot: true,
        expectedConflictToken: current.conflictToken,
        ...(authoritativeCanceledConfirmed && { authoritativeCanceledConfirmed: true }),
      });
      if (current.status !== 'same_second_conflict') {
        return current;
      }
    }

    // Bounded CAS attempts exhausted under continuous concurrent same-second writes:
    // release claimToken and return 503 so Stripe retries without applying a stale snapshot.
    return { status: 'lookup_retryable' as const };
  };

  try {
    let applied = false;
    let handled = true;

    if (eventType === 'checkout.session.completed') {
      const checkoutSessionId = obj.id;
      const customerId = readStringId(obj.customer);
      const subscriptionId = readStringId(obj.subscription);
      const checkoutMode = typeof obj.mode === 'string' && obj.mode.trim().length > 0
        ? obj.mode.trim()
        : null;
      const isNonSubscriptionCheckout =
        (checkoutMode !== null && checkoutMode !== 'subscription')
        || !subscriptionId;
      const rawTenantMeta = readMetadataField(obj, 'tenantId')
        ?? (typeof obj.client_reference_id === 'string' ? obj.client_reference_id.trim() : null);
      const metadataTenantId = isTenantId(rawTenantMeta) ? rawTenantMeta : null;
      const rawPlanMeta = readMetadataField(obj, 'planType');
      const fallbackPlan = isBillingPlanType(rawPlanMeta) ? rawPlanMeta : null;
      const storeName = extractStoreNameFromCheckoutSession(obj);
      const customerEmail = extractCustomerEmailFromCheckoutSession(obj);

      if (isStripeCheckoutSessionId(checkoutSessionId) && customerId) {
        if (isNonSubscriptionCheckout) {
          logInfo(JSON.stringify({
            event: 'stripe_webhook_non_subscription_checkout_ignored',
            stripeEventId: eventId,
            stripeEventType: eventType,
            ...(checkoutMode !== null && { mode: checkoutMode }),
          }));
        } else {
        let subSnapshot: StripeSubscriptionSnapshot | null = null;
        let fetchedLiveSubscription = false;
        let subscriptionNotFound = false;
        if (subscriptionId && stripeClient) {
          const fetched = await fetchSubscriptionWithClassification(subscriptionId);
          if (fetched.status === 'retryable') {
            return releaseAndRetryLater();
          }
          if (fetched.status === 'not_found') {
            subscriptionNotFound = true;
            logError(JSON.stringify({
              event: 'stripe_webhook_subscription_not_found',
              stripeEventId: eventId,
              stripeEventType: eventType,
            }));
          } else {
            subSnapshot = fetched.snapshot;
            fetchedLiveSubscription = true;
          }
        } else if (obj.subscription && typeof obj.subscription === 'object') {
          subSnapshot = parseSubscriptionObject(obj.subscription);
        }

        if (!subscriptionNotFound) {
          const resolvedTenantId = metadataTenantId ?? subSnapshot?.metadataTenantId ?? null;
          const resolvedPlan = resolvePlanTypeWithConfidence(
            config,
            subSnapshot?.priceId,
            subSnapshot?.metadataPlanType ?? fallbackPlan,
          );
          const planType = resolvedPlan.planType;
          const status: BillingStatus = subSnapshot
            ? mapStripeSubscriptionStatus(subSnapshot.status)
            : (obj.payment_status === 'paid' || obj.payment_status === 'no_payment_required' ? 'active' : 'trialing');
          const authoritativeCanceledConfirmed = fetchedLiveSubscription && status === 'canceled';
          const cancellation = subSnapshot
            ? normalizeSubscriptionCancellation({
                status,
                cancelAtPeriodEnd: subSnapshot.cancelAtPeriodEnd,
                cancelAt: subSnapshot.cancelAt ?? null,
              })
            : null;

          // ONLY use the Stripe Subscription's immutable created timestamp; NEVER substitute session.created or event.created.
          const subCreatedAt = subSnapshot?.createdAtSeconds ?? 0;

          const syncRes = await syncWithSameSecondResolution({
            mode: 'checkout_completed',
            checkoutSessionId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            metadataTenantId: resolvedTenantId,
            planType,
            planTypeResolved: resolvedPlan.resolved,
            status,
            ...(authoritativeCanceledConfirmed && { authoritativeCanceledConfirmed: true }),
            ...(subSnapshot && {
              trialEnd: subSnapshot.trialEnd,
              currentPeriodEnd: subSnapshot.currentPeriodEnd,
            }),
            ...(cancellation && {
              cancelAtPeriodEnd: cancellation.cancelAtPeriodEnd,
              cancelAt: cancellation.cancelAt,
            }),
            storeName,
            customerEmail,
            ...(subCreatedAt > 0 && { subscriptionCreatedAt: subCreatedAt }),
            stripeEventCreated: eventCreated,
            webhookClaim,
          });

          if (syncRes.status === 'lookup_retryable') {
            return releaseAndRetryLater();
          }
          if (syncRes.status === 'lookup_not_found') {
            logError(JSON.stringify({
              event: 'stripe_webhook_subscription_not_found',
              stripeEventId: eventId,
              stripeEventType: eventType,
            }));
          } else if (syncRes.status === 'stale_claim') {
            return { status: 'stale_claim', eventId, eventType };
          } else if (syncRes.status === 'needs_subscription_created_at' || syncRes.status === 'tenant_unresolved') {
            logError(JSON.stringify({
              event: 'stripe_webhook_skipped_unresolved',
              stripeEventId: eventId,
              stripeEventType: eventType,
              reason: syncRes.status,
            }));
          } else if (syncRes.status === 'tenant_mismatch') {
            logError(JSON.stringify({
              event: 'stripe_webhook_tenant_mismatch',
              stripeEventId: eventId,
              stripeEventType: eventType,
              linkedTenantId: syncRes.linkedTenantId,
            }));
          } else {
            applied = syncRes.applied;
            logInfo(JSON.stringify({
              event: 'stripe_webhook_checkout_completed',
              stripeEventId: eventId,
              ...(syncRes.tenantId && { tenantId: syncRes.tenantId }),
              planType,
              billingStatus: status,
              applied,
            }));
          }
        }
        }
      }
    } else if (
      eventType === 'customer.subscription.created'
      || eventType === 'customer.subscription.updated'
      || eventType === 'customer.subscription.deleted'
    ) {
      const snapshot = parseSubscriptionObject(obj);
      const status: BillingStatus = eventType === 'customer.subscription.deleted'
        ? 'canceled'
        : mapStripeSubscriptionStatus(snapshot.status);
      const cancellation = normalizeSubscriptionCancellation({
        status,
        cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
        cancelAt: snapshot.cancelAt,
      });

      const fallbackBilling = snapshot.metadataTenantId
        ? undefined
        : await store.findTenantBillingBySubscriptionId(snapshot.id);
      const resolvedFallbackPlan = fallbackBilling && fallbackBilling.planTypeResolved !== false
        ? fallbackBilling.planType
        : null;
      const resolvedPlan = resolvePlanTypeWithConfidence(
        config,
        snapshot.priceId,
        snapshot.metadataPlanType ?? resolvedFallbackPlan,
      );
      const planType = resolvedPlan.planType;

      let syncRes = await syncWithSameSecondResolution({
        mode: 'subscription_event',
        ...(snapshot.customerId && { stripeCustomerId: snapshot.customerId }),
        stripeSubscriptionId: snapshot.id,
        metadataTenantId: snapshot.metadataTenantId,
        fallbackTenantId: fallbackBilling?.tenantId ?? null,
        planType,
        planTypeResolved: resolvedPlan.resolved,
        status,
        ...(status === 'canceled' && { authoritativeCanceledConfirmed: true }),
        trialEnd: snapshot.trialEnd,
        currentPeriodEnd: snapshot.currentPeriodEnd,
        cancelAtPeriodEnd: cancellation.cancelAtPeriodEnd,
        cancelAt: cancellation.cancelAt,
        ...(typeof snapshot.createdAtSeconds === 'number' && snapshot.createdAtSeconds > 0
          && { subscriptionCreatedAt: snapshot.createdAtSeconds }),
        stripeEventCreated: eventCreated,
        webhookClaim,
      });

      let effectivePlanType: BillingPlanType = planType;
      let effectiveStatus: BillingStatus = status;
      let effectiveCancellation = cancellation;

      if (syncRes.status === 'needs_subscription_created_at' && stripeClient) {
        const fetched = await fetchSubscriptionWithClassification(syncRes.subscriptionId);
        if (fetched.status === 'retryable') {
          return releaseAndRetryLater();
        }
        if (fetched.status === 'not_found') {
          syncRes = { status: 'lookup_not_found' as const };
        } else if (typeof fetched.snapshot.createdAtSeconds === 'number' && fetched.snapshot.createdAtSeconds > 0) {
          const liveSub = fetched.snapshot;
          const liveFetchedStatus = mapStripeSubscriptionStatus(liveSub.status);
          const liveFetchedCanceled = liveFetchedStatus === 'canceled';
          const liveOnlyPlan = resolvePlanTypeWithConfidence(
            config,
            liveSub.priceId,
            liveSub.metadataPlanType,
          );
          const livePlan = liveOnlyPlan.resolved ? liveOnlyPlan : resolvedPlan;
          effectivePlanType = livePlan.planType;
          effectiveStatus = liveFetchedCanceled
            ? 'canceled'
            : (eventType === 'customer.subscription.deleted' ? 'canceled' : liveFetchedStatus);
          effectiveCancellation = normalizeSubscriptionCancellation({
            status: effectiveStatus,
            cancelAtPeriodEnd: liveSub.cancelAtPeriodEnd,
            cancelAt: liveSub.cancelAt ?? null,
          });
          const liveCustomerId = liveSub.customerId ?? snapshot.customerId;
          syncRes = await syncWithSameSecondResolution({
            mode: 'subscription_event',
            ...(liveCustomerId && { stripeCustomerId: liveCustomerId }),
            stripeSubscriptionId: snapshot.id,
            metadataTenantId: liveSub.metadataTenantId ?? snapshot.metadataTenantId,
            fallbackTenantId: fallbackBilling?.tenantId ?? null,
            planType: livePlan.planType,
            planTypeResolved: livePlan.resolved,
            status: effectiveStatus,
            ...(effectiveStatus === 'canceled' && { authoritativeCanceledConfirmed: true }),
            trialEnd: liveSub.trialEnd,
            currentPeriodEnd: liveSub.currentPeriodEnd,
            cancelAtPeriodEnd: effectiveCancellation.cancelAtPeriodEnd,
            cancelAt: effectiveCancellation.cancelAt,
            subscriptionCreatedAt: fetched.snapshot.createdAtSeconds,
            stripeEventCreated: eventCreated,
            webhookClaim,
          });
        }
      }

      if (syncRes.status === 'lookup_retryable') {
        return releaseAndRetryLater();
      }
      if (syncRes.status === 'lookup_not_found') {
        logError(JSON.stringify({
          event: 'stripe_webhook_subscription_not_found',
          stripeEventId: eventId,
          stripeEventType: eventType,
        }));
      } else if (syncRes.status === 'stale_claim') {
        return { status: 'stale_claim', eventId, eventType };
      } else if (syncRes.status === 'needs_subscription_created_at' || syncRes.status === 'tenant_unresolved') {
        logInfo(JSON.stringify({
          event: syncRes.status === 'tenant_unresolved'
            ? 'stripe_webhook_tenant_unresolved'
            : 'stripe_webhook_skipped_unknown_subscription_created_at',
          stripeEventId: eventId,
          stripeEventType: eventType,
        }));
      } else if (syncRes.status === 'tenant_mismatch') {
        logError(JSON.stringify({
          event: 'stripe_webhook_tenant_mismatch',
          stripeEventId: eventId,
          stripeEventType: eventType,
          linkedTenantId: syncRes.linkedTenantId,
        }));
      } else {
        applied = syncRes.applied;
        logInfo(JSON.stringify({
          event: eventType === 'customer.subscription.deleted'
            ? 'stripe_webhook_subscription_deleted'
            : (eventType === 'customer.subscription.created'
              ? 'stripe_webhook_subscription_created'
              : 'stripe_webhook_subscription_updated'),
          stripeEventId: eventId,
          ...(syncRes.tenantId && { tenantId: syncRes.tenantId }),
          planType: (syncRes.status === 'synced' ? syncRes.billing?.planType : undefined) ?? effectivePlanType,
          billingStatus: (syncRes.status === 'synced' ? syncRes.billing?.status : undefined) ?? effectiveStatus,
          cancelAtPeriodEnd:
            (syncRes.status === 'synced' ? syncRes.billing?.cancelAtPeriodEnd : undefined)
            ?? effectiveCancellation.cancelAtPeriodEnd,
          applied,
        }));
      }
    } else if (eventType === 'invoice.payment_failed') {
      const subscriptionId = extractSubscriptionIdFromInvoice(obj);
      const customerId = readStringId(obj.customer);
      if (subscriptionId) {
        const invoiceTenantId = extractTenantIdFromInvoice(obj);
        const existingForSub = await store.findTenantBillingBySubscriptionId(subscriptionId);
        const fallbackBilling = invoiceTenantId ? undefined : existingForSub;
        const invoicePriceId = extractPriceIdFromInvoice(obj);
        const invoicePlanType = extractPlanTypeFromInvoice(obj);

        const needsSubscriptionLookup = !existingForSub || existingForSub.planTypeResolved === false;
        let attemptedLookup = false;
        let subSnapshot: StripeSubscriptionSnapshot | null = null;
        let subscriptionNotFound = false;
        if (stripeClient && needsSubscriptionLookup) {
          attemptedLookup = true;
          const fetched = await fetchSubscriptionWithClassification(subscriptionId);
          if (fetched.status === 'retryable') {
            return releaseAndRetryLater();
          }
          if (fetched.status === 'not_found') {
            subscriptionNotFound = true;
            logError(JSON.stringify({
              event: 'stripe_webhook_subscription_not_found',
              stripeEventId: eventId,
              stripeEventType: eventType,
            }));
          } else {
            subSnapshot = fetched.snapshot;
          }
        }

        if (!subscriptionNotFound) {
          const buildPaymentFailedSyncInput = (snapshot: StripeSubscriptionSnapshot | null) => {
            const resolvedMetaTenant = invoiceTenantId ?? snapshot?.metadataTenantId ?? null;
            const resolvedExistingPlan = existingForSub && existingForSub.planTypeResolved !== false
              ? existingForSub.planType
              : null;
            const snapshotPlan = snapshot
              ? resolvePlanTypeWithConfidence(config, snapshot.priceId, snapshot.metadataPlanType)
              : null;
            const resolvedPlan = snapshotPlan?.resolved
              ? snapshotPlan
              : (!snapshot && resolvedExistingPlan !== null
                ? { planType: resolvedExistingPlan, resolved: true }
                : resolvePlanTypeWithConfidence(
                    config,
                    invoicePriceId,
                    invoicePlanType ?? resolvedExistingPlan,
                  ));
            const authoritativeCanceledConfirmed = Boolean(
              snapshot && mapStripeSubscriptionStatus(snapshot.status) === 'canceled',
            );
            const nextStatus: BillingStatus = authoritativeCanceledConfirmed
              ? 'canceled'
              : 'past_due';
            const cancellation = snapshot
              ? normalizeSubscriptionCancellation({
                  status: nextStatus,
                  cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
                  cancelAt: snapshot.cancelAt ?? null,
                })
              : null;
            // NEVER fabricate eventCreated as subscriptionCreatedAt when Stripe subscription.created is unknown.
            const resolvedSubCreatedAt = snapshot?.createdAtSeconds ?? 0;

            return {
              mode: 'subscription_sync' as const,
              ...(customerId && { stripeCustomerId: customerId }),
              stripeSubscriptionId: subscriptionId,
              metadataTenantId: resolvedMetaTenant,
              fallbackTenantId: fallbackBilling?.tenantId ?? null,
              planType: resolvedPlan.planType,
              planTypeResolved: resolvedPlan.resolved,
              status: nextStatus,
              ...(authoritativeCanceledConfirmed && { authoritativeCanceledConfirmed: true }),
              ...(snapshot
                ? {
                    liveSubscriptionPlanConfirmed: Boolean(snapshotPlan?.resolved),
                    liveSubscriptionPeriodConfirmed: true,
                    trialEnd: snapshot.trialEnd,
                    currentPeriodEnd: snapshot.currentPeriodEnd,
                  }
                : {}),
              ...(cancellation && {
                cancelAtPeriodEnd: cancellation.cancelAtPeriodEnd,
                cancelAt: cancellation.cancelAt,
              }),
              ...(resolvedSubCreatedAt > 0 && { subscriptionCreatedAt: resolvedSubCreatedAt }),
              stripeEventCreated: eventCreated,
              preserveCanceled: true,
              webhookClaim,
            };
          };

          let syncRes = await syncWithSameSecondResolution(buildPaymentFailedSyncInput(subSnapshot));

          // If a concurrent change occurred after initial check and we haven't queried Stripe yet, query now.
          if (
            (syncRes.status === 'needs_subscription_created_at' || syncRes.status === 'tenant_unresolved')
            && stripeClient
            && !attemptedLookup
          ) {
            attemptedLookup = true;
            const fetched = await fetchSubscriptionWithClassification(subscriptionId);
            if (fetched.status === 'retryable') {
              return releaseAndRetryLater();
            }
            if (fetched.status === 'not_found') {
              syncRes = { status: 'lookup_not_found' as const };
            } else {
              subSnapshot = fetched.snapshot;
              syncRes = await syncWithSameSecondResolution(buildPaymentFailedSyncInput(subSnapshot));
            }
          }

          if (syncRes.status === 'lookup_retryable') {
            return releaseAndRetryLater();
          }
          if (syncRes.status === 'lookup_not_found') {
            logError(JSON.stringify({
              event: 'stripe_webhook_subscription_not_found',
              stripeEventId: eventId,
              stripeEventType: eventType,
            }));
          } else if (syncRes.status === 'stale_claim') {
            return { status: 'stale_claim', eventId, eventType };
          } else if (syncRes.status === 'needs_subscription_created_at' || syncRes.status === 'tenant_unresolved') {
            logError(JSON.stringify({
              event: syncRes.status === 'tenant_unresolved'
                ? 'stripe_webhook_tenant_unresolved'
                : 'stripe_webhook_skipped_unknown_subscription_created_at',
              stripeEventId: eventId,
              stripeEventType: eventType,
            }));
          } else if (syncRes.status === 'tenant_mismatch') {
            logError(JSON.stringify({
              event: 'stripe_webhook_tenant_mismatch',
              stripeEventId: eventId,
              stripeEventType: eventType,
              linkedTenantId: syncRes.linkedTenantId,
            }));
          } else {
            applied = syncRes.applied;
            const loggedStatus: BillingStatus =
              (syncRes.status === 'synced' ? syncRes.billing?.status : undefined)
              ?? (subSnapshot && mapStripeSubscriptionStatus(subSnapshot.status) === 'canceled'
                ? 'canceled'
                : 'past_due');
            logInfo(JSON.stringify({
              event: 'stripe_webhook_invoice_payment_failed',
              stripeEventId: eventId,
              ...(syncRes.tenantId && { tenantId: syncRes.tenantId }),
              billingStatus: loggedStatus,
              applied,
            }));
          }
        }
      }
    } else if (eventType === 'invoice.paid') {
      const subscriptionId = extractSubscriptionIdFromInvoice(obj);
      const customerId = readStringId(obj.customer);
      if (subscriptionId) {
        const invoiceTenantId = extractTenantIdFromInvoice(obj);
        const fallbackBilling = invoiceTenantId
          ? undefined
          : await store.findTenantBillingBySubscriptionId(subscriptionId);
        const invoicePriceId = extractPriceIdFromInvoice(obj);
        const invoicePlanType = extractPlanTypeFromInvoice(obj);

        let subSnapshot: StripeSubscriptionSnapshot | null = null;
        let subscriptionNotFound = false;
        if (stripeClient) {
          const fetched = await fetchSubscriptionWithClassification(subscriptionId);
          if (fetched.status === 'retryable') {
            return releaseAndRetryLater();
          }
          if (fetched.status === 'not_found') {
            subscriptionNotFound = true;
            logError(JSON.stringify({
              event: 'stripe_webhook_subscription_not_found',
              stripeEventId: eventId,
              stripeEventType: eventType,
            }));
          } else {
            subSnapshot = fetched.snapshot;
          }
        }

        if (!subscriptionNotFound) {
          const resolvedMetaTenant = invoiceTenantId ?? subSnapshot?.metadataTenantId ?? null;
          const invoicePeriodEnd = extractPeriodEndFromInvoice(obj);
          const authoritativeCanceledConfirmed = Boolean(
            subSnapshot && mapStripeSubscriptionStatus(subSnapshot.status) === 'canceled',
          );
          const nextStatus: BillingStatus = subSnapshot
            ? mapStripeSubscriptionStatus(subSnapshot.status)
            : (obj.amount_paid === 0 && fallbackBilling?.status === 'trialing' ? 'trialing' : 'active');
          const cancellation = subSnapshot
            ? normalizeSubscriptionCancellation({
                status: nextStatus,
                cancelAtPeriodEnd: subSnapshot.cancelAtPeriodEnd,
                cancelAt: subSnapshot.cancelAt ?? null,
              })
            : null;
          const resolvedFallbackPlan = fallbackBilling && fallbackBilling.planTypeResolved !== false
            ? fallbackBilling.planType
            : null;
          const snapshotPlan = subSnapshot
            ? resolvePlanTypeWithConfidence(config, subSnapshot.priceId, subSnapshot.metadataPlanType)
            : null;
          const resolvedPlan = snapshotPlan?.resolved
            ? snapshotPlan
            : resolvePlanTypeWithConfidence(
                config,
                invoicePriceId,
                invoicePlanType ?? resolvedFallbackPlan,
              );
          // NEVER fabricate eventCreated as subscriptionCreatedAt when Stripe subscription.created is unknown.
          const resolvedSubCreatedAt = subSnapshot?.createdAtSeconds ?? 0;

          const syncRes = await syncWithSameSecondResolution({
            mode: 'subscription_sync',
            ...(customerId && { stripeCustomerId: customerId }),
            stripeSubscriptionId: subscriptionId,
            metadataTenantId: resolvedMetaTenant,
            fallbackTenantId: fallbackBilling?.tenantId ?? null,
            planType: resolvedPlan.planType,
            planTypeResolved: resolvedPlan.resolved,
            status: nextStatus,
            ...(authoritativeCanceledConfirmed && { authoritativeCanceledConfirmed: true }),
            ...(subSnapshot && cancellation && {
              liveSubscriptionPlanConfirmed: Boolean(snapshotPlan?.resolved),
              liveSubscriptionPeriodConfirmed: true,
              trialEnd: subSnapshot.trialEnd,
              currentPeriodEnd: subSnapshot.currentPeriodEnd,
              cancelAtPeriodEnd: cancellation.cancelAtPeriodEnd,
              cancelAt: cancellation.cancelAt,
            }),
            ...(!subSnapshot && invoicePeriodEnd !== null && { currentPeriodEnd: invoicePeriodEnd }),
            ...(resolvedSubCreatedAt > 0 && { subscriptionCreatedAt: resolvedSubCreatedAt }),
            stripeEventCreated: eventCreated,
            preserveCanceled: true,
            webhookClaim,
          });

          if (syncRes.status === 'lookup_retryable') {
            return releaseAndRetryLater();
          }
          if (syncRes.status === 'lookup_not_found') {
            logError(JSON.stringify({
              event: 'stripe_webhook_subscription_not_found',
              stripeEventId: eventId,
              stripeEventType: eventType,
            }));
          } else if (syncRes.status === 'stale_claim') {
            return { status: 'stale_claim', eventId, eventType };
          } else if (syncRes.status === 'needs_subscription_created_at' || syncRes.status === 'tenant_unresolved') {
            logError(JSON.stringify({
              event: syncRes.status === 'tenant_unresolved'
                ? 'stripe_webhook_tenant_unresolved'
                : 'stripe_webhook_skipped_unknown_subscription_created_at',
              stripeEventId: eventId,
              stripeEventType: eventType,
            }));
          } else if (syncRes.status === 'tenant_mismatch') {
            logError(JSON.stringify({
              event: 'stripe_webhook_tenant_mismatch',
              stripeEventId: eventId,
              stripeEventType: eventType,
              linkedTenantId: syncRes.linkedTenantId,
            }));
          } else {
            applied = syncRes.applied;
            logInfo(JSON.stringify({
              event: 'stripe_webhook_invoice_paid',
              stripeEventId: eventId,
              ...(syncRes.tenantId && { tenantId: syncRes.tenantId }),
              ...(resolvedPlan.resolved && { planType: resolvedPlan.planType }),
              billingStatus: nextStatus,
              applied,
            }));
          }
        }
      }
    } else {
      handled = false;
    }

    const completed = await store.completeStripeWebhookEvent(eventId, claimToken);
    if (!completed) {
      return { status: 'stale_claim', eventId, eventType };
    }

    return handled
      ? { status: 'processed', eventId, eventType, applied }
      : { status: 'ignored', eventId, eventType };
  } catch (error) {
    try {
      await store.releaseStripeWebhookEvent(eventId, claimToken);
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
