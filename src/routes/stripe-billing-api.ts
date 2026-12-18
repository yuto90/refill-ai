import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getRuntimeFirestoreAdapter, type FirestoreAdapter } from '../data/firestore-adapter.js';
import { resolveSiteBaseUrl } from '../lp/render.js';
import {
  createFetchStripeBillingClient,
  DEFAULT_TRIAL_PERIOD_DAYS,
  isSelfServeBillingPlan,
  parseSafeHttpsUrlString,
  processStripeWebhookEvent,
  resolvePriceIdForPlan,
  resolveStripeBillingConfig,
  sanitizeOptionalStoreName,
  StripeApiError,
  verifyStripeWebhookSignature,
  type StripeBillingClient,
} from '../services/stripe-billing.js';

const MAX_CHECKOUT_JSON_BYTES = 16 * 1024;
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

export interface StripeBillingApiOptions {
  getStore?: () => FirestoreAdapter;
  stripeClient?: StripeBillingClient;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  logInfo?: (message: string) => void;
  logError?: (message: string) => void;
}

type JsonStatus = 200 | 400 | 413 | 500 | 503;

function applySecurityHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
}

function jsonResponse(
  c: Context,
  payload: Record<string, unknown>,
  status: JsonStatus = 200,
): Response {
  applySecurityHeaders(c);
  return c.json(payload, status);
}

async function readJsonObject(
  c: Context,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return { ok: false };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

export function createStripeBillingApi({
  getStore = getRuntimeFirestoreAdapter,
  stripeClient,
  fetch: fetchImpl,
  now = () => new Date(),
  env = process.env,
  logInfo = console.log,
  logError = console.error,
}: StripeBillingApiOptions = {}) {
  const app = new Hono();

  const checkoutBodyLimit = bodyLimit({
    maxSize: MAX_CHECKOUT_JSON_BYTES,
    onError: (c) => jsonResponse(c, { error: 'payload_too_large' }, 413),
  });

  const webhookBodyLimit = bodyLimit({
    maxSize: MAX_WEBHOOK_BODY_BYTES,
    onError: (c) => jsonResponse(c, { error: 'payload_too_large' }, 413),
  });

  const resolveClient = (secretKey: string | null): StripeBillingClient | null => {
    if (stripeClient) return stripeClient;
    if (!secretKey) return null;
    return createFetchStripeBillingClient({
      secretKey,
      ...(fetchImpl !== undefined && { fetch: fetchImpl }),
    });
  };

  // 1. Self-serve 30-day free trial Checkout Session creation
  app.post('/api/billing/checkout', checkoutBodyLimit, async (c) => {
    const parsed = await readJsonObject(c);
    if (!parsed.ok) {
      return jsonResponse(
        c,
        { error: 'invalid_json', message: 'JSON 形式で指定してください。' },
        400,
      );
    }

    const { plan, storeName: rawStoreName } = parsed.body;
    if (!isSelfServeBillingPlan(plan)) {
      return jsonResponse(
        c,
        {
          error: 'invalid_plan',
          message: 'プランは monthly または yearly を指定してください。',
        },
        400,
      );
    }

    const sanitizedStoreName = sanitizeOptionalStoreName(rawStoreName);
    if (!sanitizedStoreName.ok) {
      return jsonResponse(
        c,
        {
          error: 'invalid_store_name',
          message: '店舗名は 80 文字以内の文字列で指定してください。',
        },
        400,
      );
    }

    const config = resolveStripeBillingConfig(env);
    const priceId = resolvePriceIdForPlan(config, plan);
    const client = config.secretKey ? resolveClient(config.secretKey) : null;

    if (!config.secretKey || !priceId || !client) {
      return jsonResponse(
        c,
        {
          error: 'billing_not_configured',
          message: '現在オンライン申込の準備中です。しばらくお待ちください。',
        },
        503,
      );
    }

    const publicBaseUrl = resolveSiteBaseUrl(env, c.req.url, {
      host: c.req.header('host'),
      forwardedHost: c.req.header('x-forwarded-host'),
      forwardedProto: c.req.header('x-forwarded-proto'),
    });
    const successUrl = `${publicBaseUrl}/signup/thanks?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${publicBaseUrl}/#pricing`;

    try {
      const session = await client.createCheckoutSession({
        priceId,
        planType: plan,
        trialPeriodDays: DEFAULT_TRIAL_PERIOD_DAYS,
        successUrl,
        cancelUrl,
        collectStoreName: true,
        ...(sanitizedStoreName.value !== undefined && { storeName: sanitizedStoreName.value }),
      });

      const safeUrl = parseSafeHttpsUrlString(session.url);
      if (!safeUrl) {
        logError(JSON.stringify({
          event: 'stripe_checkout_invalid_redirect_url',
          planType: plan,
        }));
        return jsonResponse(
          c,
          { error: 'billing_provider_unavailable', message: '決済画面の作成に失敗しました。' },
          503,
        );
      }

      logInfo(JSON.stringify({
        event: 'stripe_checkout_session_created',
        planType: plan,
      }));

      return jsonResponse(c, {
        url: safeUrl,
        sessionId: session.id,
      });
    } catch (error) {
      const kind = error instanceof StripeApiError
        ? error.kind
        : (error instanceof Error ? error.name : 'unknown');
      const httpStatus = error instanceof StripeApiError ? (error.status ?? null) : null;
      logError(JSON.stringify({
        event: 'stripe_checkout_session_failed',
        planType: plan,
        kind,
        ...(httpStatus !== null && { status: httpStatus }),
      }));
      return jsonResponse(
        c,
        {
          error: 'billing_provider_unavailable',
          message: '決済画面の作成に失敗しました。時間をおいて再度お試しください。',
        },
        503,
      );
    }
  });

  // 2. Stripe Webhook endpoint (LINE Webhook /webhook stays 404)
  app.post('/webhook/stripe', webhookBodyLimit, async (c) => {
    const config = resolveStripeBillingConfig(env);
    if (!config.webhookSecret) {
      return jsonResponse(c, { error: 'webhook_not_configured' }, 503);
    }

    let rawBody: string;
    try {
      rawBody = await c.req.text();
    } catch {
      return jsonResponse(c, { error: 'invalid_payload' }, 400);
    }

    const verification = verifyStripeWebhookSignature({
      rawBody,
      signatureHeader: c.req.header('stripe-signature'),
      webhookSecret: config.webhookSecret,
      nowSeconds: Math.floor(now().getTime() / 1000),
    });

    if (!verification.ok) {
      logError(JSON.stringify({
        event: 'stripe_webhook_signature_invalid',
        reason: verification.reason,
      }));
      return jsonResponse(c, { error: 'invalid_signature' }, 400);
    }

    let event: unknown;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return jsonResponse(c, { error: 'invalid_payload' }, 400);
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return jsonResponse(c, { error: 'invalid_payload' }, 400);
    }

    const client = resolveClient(config.secretKey);
    try {
      const result = await processStripeWebhookEvent({
        event: event as Record<string, unknown>,
        store: getStore(),
        config,
        stripeClient: client,
        logInfo,
        logError,
      });

      if (result.status === 'invalid_event') {
        return jsonResponse(c, { error: 'invalid_event' }, 400);
      }
      if (result.status === 'duplicate') {
        return jsonResponse(c, { received: true, duplicate: true }, 200);
      }
      if (result.status === 'in_progress') {
        return jsonResponse(c, { error: 'event_in_progress' }, 503);
      }
      return jsonResponse(c, { received: true }, 200);
    } catch {
      return jsonResponse(c, { error: 'webhook_processing_failed' }, 500);
    }
  });

  return app;
}
