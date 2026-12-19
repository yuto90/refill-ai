#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isTenantId } from '../dist/data/types.js';
import {
  createFetchStripeBillingClient,
  DEFAULT_TRIAL_PERIOD_DAYS,
  formatThanksReferenceCode,
  isCliBillingPlan,
  parseSafeHttpsOrigin,
  parseSafeHttpsUrlString,
  resolvePriceIdForPlan,
  resolveStripeBillingConfig,
} from '../dist/services/stripe-billing.js';

export const DEFAULT_PUBLIC_BASE_URL = 'https://akiume.sagaraka.jp';

export function formatUsage() {
  return [
    '使い方:',
    '  node scripts/create-checkout-link.mjs --tenant <tenantId> --plan <monitor|monthly|yearly> [--no-trial] [--base-url <https://...>] [--dry-run]',
    '  node scripts/create-checkout-link.mjs -h | --help',
    '',
    '説明:',
    '  既存店舗（DM 限定モニター継続の永年月額 1,980 円や個別案内店舗）向けに、',
    '  metadata.tenantId / subscription_data.metadata.tenantId 付きの Stripe Checkout URL を発行します。',
    '',
    '必須オプション:',
    '  --tenant <tenantId>           対象店舗 ID（小文字英字始まりの英小文字・数字・ハイフン、48文字以内）',
    '  --plan <monitor|monthly|yearly>',
    '                                monitor: DM 限定モニター継続（永年月額 1,980 円・トライアルなし）',
    '                                monthly: 月額 2,980 円（既定 30 日無料トライアル付き）',
    '                                yearly:  年額 29,800 円（既定 30 日無料トライアル付き）',
    '',
    '任意オプション:',
    '  --no-trial                    monthly / yearly でもトライアルなしにする（monitor は常にトライアルなし）',
    '  --base-url <https://...>      リダイレクト先ベース URL（既定: LP_SITE_URL / https://akiume.sagaraka.jp）',
    '  --dry-run                     Stripe API を呼ばずに発行計画のみ表示',
    '  -h, --help                    このヘルプを表示',
    '',
    '必要な環境変数:',
    '  STRIPE_SECRET_KEY             --dry-run 以外の実行時に必須',
    '  STRIPE_PRICE_ID_MONITOR       --plan monitor 時に必須',
    '  STRIPE_PRICE_ID_MONTHLY       --plan monthly 時に必須',
    '  STRIPE_PRICE_ID_YEARLY        --plan yearly 時に必須',
  ].join('\n');
}

const VALUE_FLAGS = new Map([
  ['--tenant', 'tenant'],
  ['--plan', 'plan'],
  ['--base-url', 'baseUrl'],
]);

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error('コマンド引数が不正です。');
  }

  let help = false;
  let noTrial = false;
  let dryRun = false;
  const options = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--no-trial') {
      noTrial = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) {
        throw new Error(`${arg} には値を指定してください。`);
      }
      options[VALUE_FLAGS.get(arg)] = argv[i + 1];
      i += 1;
      continue;
    }
    const eqIndex = arg.indexOf('=');
    if (eqIndex > 0 && VALUE_FLAGS.has(arg.slice(0, eqIndex))) {
      options[VALUE_FLAGS.get(arg.slice(0, eqIndex))] = arg.slice(eqIndex + 1);
      continue;
    }
    throw new Error(`不明なオプションまたは引数です: ${arg}`);
  }

  if (help) {
    return {
      help: true,
      tenantId: '',
      plan: '',
      noTrial: false,
      baseUrl: '',
      dryRun: false,
    };
  }

  const tenantId = typeof options.tenant === 'string' ? options.tenant.trim() : '';
  if (!isTenantId(tenantId)) {
    throw new Error('--tenant には有効な店舗 ID（小文字英字始まりの英小文字・数字・ハイフン、48文字以内）を指定してください。');
  }

  const plan = typeof options.plan === 'string' ? options.plan.trim() : '';
  if (!isCliBillingPlan(plan)) {
    throw new Error('--plan には monitor / monthly / yearly のいずれかを指定してください。');
  }

  let baseUrl = '';
  if (options.baseUrl !== undefined) {
    const safeOrigin = parseSafeHttpsOrigin(options.baseUrl);
    if (!safeOrigin) {
      throw new Error(
        '--base-url にはパス・クエリ・フラグメントを含まない有効な https:// オリジン（例: https://akiume.sagaraka.jp）を指定してください。',
      );
    }
    baseUrl = safeOrigin;
  }

  return {
    help: false,
    tenantId,
    plan,
    noTrial,
    baseUrl,
    dryRun,
  };
}

export function resolveCheckoutLinkBaseUrl(cliBaseUrl, env = process.env) {
  if (cliBaseUrl) {
    const safeOrigin = parseSafeHttpsOrigin(cliBaseUrl);
    if (!safeOrigin) {
      throw new Error(
        'ベース URL はパス・クエリ・フラグメントを含まない有効な https:// オリジンである必要があります。',
      );
    }
    return safeOrigin;
  }
  for (const [key, raw] of [
    ['PUBLIC_BASE_URL', env.PUBLIC_BASE_URL],
    ['LP_PUBLIC_BASE_URL', env.LP_PUBLIC_BASE_URL],
    ['LP_SITE_URL', env.LP_SITE_URL],
  ]) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const safeOrigin = parseSafeHttpsOrigin(raw);
      if (!safeOrigin) {
        throw new Error(
          `環境変数 ${key} はパス・クエリ・フラグメントを含まない有効な https:// オリジンである必要があります。`,
        );
      }
      return safeOrigin;
    }
  }
  return DEFAULT_PUBLIC_BASE_URL;
}

export async function createTenantCheckoutLink({
  env = process.env,
  stripeClient,
  tenantId,
  plan,
  noTrial = false,
  baseUrl = '',
  dryRun = false,
}) {
  if (!isTenantId(tenantId)) {
    throw new Error('店舗 ID の形式が不正です。');
  }
  if (!isCliBillingPlan(plan)) {
    throw new Error('プランは monitor / monthly / yearly のみ指定できます。');
  }

  const config = resolveStripeBillingConfig(env);
  const priceId = resolvePriceIdForPlan(config, plan);
  if (!priceId) {
    const envVarName = plan === 'monitor'
      ? 'STRIPE_PRICE_ID_MONITOR'
      : plan === 'monthly'
        ? 'STRIPE_PRICE_ID_MONTHLY'
        : 'STRIPE_PRICE_ID_YEARLY';
    throw new Error(`${envVarName} が未設定です。`);
  }

  // monitor plan is always no-trial (permanent ¥1,980/month).
  const trialPeriodDays = plan === 'monitor' || noTrial ? 0 : DEFAULT_TRIAL_PERIOD_DAYS;
  const resolvedOrigin = resolveCheckoutLinkBaseUrl(baseUrl, env);
  const thanksSuffix = plan === 'monitor'
    ? '&plan=monitor'
    : trialPeriodDays === 0
      ? '&trial=0'
      : '';
  const successUrl = `${new URL('/signup/thanks', resolvedOrigin).toString()}?session_id={CHECKOUT_SESSION_ID}${thanksSuffix}`;
  const cancelUrl = new URL('/#pricing', resolvedOrigin).toString();

  if (dryRun) {
    return {
      status: 'dry_run',
      tenantId,
      plan,
      trialPeriodDays,
      successUrl,
      cancelUrl,
    };
  }

  const client = stripeClient ?? (config.secretKey
    ? createFetchStripeBillingClient({ secretKey: config.secretKey })
    : null);
  if (!client) {
    throw new Error('STRIPE_SECRET_KEY が未設定です（計画確認のみの場合は --dry-run を指定してください）。');
  }

  const session = await client.createCheckoutSession({
    priceId,
    planType: plan,
    ...(trialPeriodDays > 0 && { trialPeriodDays }),
    successUrl,
    cancelUrl,
    collectStoreName: false,
    tenantId,
  });

  const safeUrl = parseSafeHttpsUrlString(session.url);
  if (!safeUrl) {
    throw new Error('Stripe から安全な https:// Checkout URL を取得できませんでした。');
  }

  return {
    status: 'created',
    tenantId,
    plan,
    trialPeriodDays,
    url: safeUrl,
    referenceCode: formatThanksReferenceCode(session.id),
  };
}

export async function runCli(
  argv,
  {
    env = process.env,
    stripeClient,
    stdout = (line) => process.stdout.write(`${line}\n`),
    stderr = (line) => process.stderr.write(`${line}\n`),
  } = {},
) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    stderr(`エラー: ${error instanceof Error ? error.message : '引数が不正です。'}`);
    return 1;
  }

  if (parsed.help) {
    stdout(formatUsage());
    return 0;
  }

  try {
    const result = await createTenantCheckoutLink({
      env,
      stripeClient,
      tenantId: parsed.tenantId,
      plan: parsed.plan,
      noTrial: parsed.noTrial,
      baseUrl: parsed.baseUrl,
      dryRun: parsed.dryRun,
    });

    // Never output STRIPE_SECRET_KEY or customer PII.
    stdout(JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    stderr(`エラー: ${error instanceof Error ? error.message : 'Checkout URL の生成に失敗しました。'}`);
    return 1;
  }
}

const isDirectExecution = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
