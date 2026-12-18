#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Firestore } from '@google-cloud/firestore';
import {
  createFirestoreAdapter,
  evaluateBillingSignupLinkEligibility,
} from '../dist/data/firestore-adapter.js';
import { isStripeCheckoutSessionId, isTenantId } from '../dist/data/types.js';
import {
  createFetchStripeBillingClient,
  formatThanksReferenceCode,
  resolveStripeBillingConfig,
} from '../dist/services/stripe-billing.js';

const execFileAsync = promisify(execFile);
const DEFAULT_GCLOUD_TIMEOUT_MS = 10_000;

export function formatUsage() {
  return [
    '使い方:',
    '  node scripts/link-billing-tenant.mjs --session <checkoutSessionId> --tenant <tenantId> [--project <GCP_PROJECT_ID>] [--dry-run]',
    '  node scripts/link-billing-tenant.mjs -h | --help',
    '',
    '説明:',
    '  Firestore の billingSignups/{checkoutSessionId} を対象店舗 tenants/{tenantId}/billing/current へ紐付け、',
    '  Stripe Subscription の metadata.tenantId も同時に更新します。',
    '',
    '必須オプション:',
    '  --session <ID>        Stripe Checkout Session ID (cs_test_... / cs_live_...)',
    '  --tenant <tenantId>   紐付け先の店舗 ID (小文字英字始まりの英小文字・数字・ハイフン、48文字以内)',
    '',
    '任意オプション:',
    '  --project <ID>        GCP プロジェクト ID（未指定時は環境変数 GCP_PROJECT_ID 等を使用）',
    '  --dry-run             Stripe / Firestore を変更せずに紐付け計画のみ出力',
    '  -h, --help            このヘルプを表示',
    '',
    '必要な環境変数:',
    '  STRIPE_SECRET_KEY     --dry-run 以外の実行時に必須（Subscription metadata 更新に使用）',
  ].join('\n');
}

const VALUE_FLAGS = new Map([
  ['--session', 'session'],
  ['--tenant', 'tenant'],
  ['--project', 'project'],
]);

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error('コマンド引数が不正です。');
  }

  let help = false;
  let dryRun = false;
  const options = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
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
      sessionId: '',
      tenantId: '',
      projectId: '',
      dryRun: false,
    };
  }

  const sessionId = typeof options.session === 'string' ? options.session.trim() : '';
  if (!isStripeCheckoutSessionId(sessionId)) {
    throw new Error('--session には有効な Stripe Checkout Session ID (cs_test_... / cs_live_...) を指定してください。');
  }

  const tenantId = typeof options.tenant === 'string' ? options.tenant.trim() : '';
  if (!isTenantId(tenantId)) {
    throw new Error('--tenant には有効な店舗 ID（小文字英字始まりの英小文字・数字・ハイフン、48文字以内）を指定してください。');
  }

  const projectId = typeof options.project === 'string' ? options.project.trim() : '';

  return {
    help: false,
    sessionId,
    tenantId,
    projectId,
    dryRun,
  };
}

function isGcloudNotFoundError(error) {
  const combined = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
  return /not[_\s-]?found|was not found|does not exist/i.test(combined);
}

export function createDefaultTenantChecker({ store, projectId, execGcloud } = {}) {
  const runGcloud = execGcloud ?? (async (args) => {
    const { stdout } = await execFileAsync('gcloud', args, {
      timeout: DEFAULT_GCLOUD_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  });

  return async function checkTenantExists(tenantId) {
    if (store && typeof store.hasTenantData === 'function') {
      if (await store.hasTenantData(tenantId)) {
        return true;
      }
    }
    if (projectId) {
      const secretName = tenantId === 'default'
        ? 'line-channel-access-token'
        : `line-tenant-access-token-${tenantId}`;
      try {
        await runGcloud([
          'secrets',
          'describe',
          secretName,
          `--project=${projectId}`,
          '--format=value(name)',
        ]);
        return true;
      } catch (error) {
        if (isGcloudNotFoundError(error)) {
          return false;
        }
      }
    }
    return false;
  };
}

export async function linkBillingToTenant({
  store,
  stripeClient,
  sessionId,
  tenantId,
  dryRun = false,
  tenantExists,
}) {
  if (!isStripeCheckoutSessionId(sessionId)) {
    throw new Error('Checkout Session ID の形式が不正です。');
  }
  if (!isTenantId(tenantId)) {
    throw new Error('店舗 ID の形式が不正です。');
  }

  const signup = await store.getBillingSignup(sessionId);
  if (!signup) {
    return {
      ok: false,
      code: 'signup_not_found',
      message: '指定された Checkout Session の申込レコード（billingSignups）が見つかりません。',
    };
  }

  const checkTenant = tenantExists ?? ((id) => store.hasTenantData(id));
  const exists = await checkTenant(tenantId);
  if (!exists) {
    return {
      ok: false,
      code: 'tenant_not_found',
      message: `対象店舗（${tenantId}）が Firestore / GCP 上に見つかりません。先に onboard-tenant.sh で店舗を作成してください。`,
    };
  }

  const existingBilling = await store.getTenantBilling(tenantId);
  const existingCurrentSignup =
    existingBilling
    && !existingBilling.subscriptionCreatedAt
    && existingBilling.checkoutSessionId
    && existingBilling.checkoutSessionId !== sessionId
      ? await store.getBillingSignup(existingBilling.checkoutSessionId)
      : undefined;

  const eligibility = evaluateBillingSignupLinkEligibility({
    signup,
    tenantId,
    existingBilling,
    existingCurrentSignup,
  });
  if (!eligibility.ok) {
    if (eligibility.status === 'already_linked_other_tenant') {
      return {
        ok: false,
        code: 'already_linked_other_tenant',
        linkedTenantId: eligibility.linkedTenantId,
        message: `この申込レコードはすでに別店舗（${eligibility.linkedTenantId}）へ紐付け済みのため上書きできません。`,
      };
    }
    if (eligibility.status === 'tenant_already_has_other_subscription') {
      return {
        ok: false,
        code: 'tenant_already_has_other_subscription',
        message: `対象店舗（${tenantId}）には別の有効なサブスクリプションがすでに紐付いているため上書きできません。`,
      };
    }
    return {
      ok: false,
      code: 'stale_signup_for_tenant',
      message: `対象店舗（${tenantId}）はすでに新しい契約へ移行済みのため、過去または古い申込レコード（${formatThanksReferenceCode(sessionId)}）へ切り替えることはできません。`,
    };
  }

  const referenceCode = formatThanksReferenceCode(sessionId);

  if (dryRun) {
    return {
      ok: true,
      status: 'dry_run',
      tenantId,
      referenceCode,
      planType: signup.planType,
      billingStatus: signup.status,
      alreadyLinkedSameTenant: signup.linkedTenantId === tenantId,
      willUpdateStripeMetadata: Boolean(signup.stripeSubscriptionId),
    };
  }

  // Validate Stripe client availability before mutating Firestore so we don't half-apply without STRIPE_SECRET_KEY.
  if (signup.stripeSubscriptionId && !stripeClient) {
    throw new Error('STRIPE_SECRET_KEY が未設定のため Stripe Subscription metadata を更新できません。');
  }

  // 1. Exclusively commit Firestore link FIRST so concurrent CLI runs targeting a different tenant fail cleanly
  //    with 0 Stripe API mutations.
  const linkResult = await store.linkBillingSignupToTenant(sessionId, tenantId);
  if (linkResult.status === 'already_linked_other_tenant') {
    return {
      ok: false,
      code: 'already_linked_other_tenant',
      linkedTenantId: linkResult.linkedTenantId,
      message: `この申込レコードはすでに別店舗（${linkResult.linkedTenantId}）へ紐付け済みのため上書きできません。`,
    };
  }
  if (linkResult.status === 'tenant_already_has_other_subscription') {
    return {
      ok: false,
      code: 'tenant_already_has_other_subscription',
      message: `対象店舗（${tenantId}）には別の有効なサブスクリプションがすでに紐付いているため上書きできません。`,
    };
  }
  if (linkResult.status === 'stale_signup_for_tenant') {
    return {
      ok: false,
      code: 'stale_signup_for_tenant',
      message: `対象店舗（${tenantId}）はすでに新しい契約へ移行済みのため、過去または古い申込レコード（${referenceCode}）へ切り替えることはできません。`,
    };
  }
  if (linkResult.status === 'signup_not_found') {
    return {
      ok: false,
      code: 'signup_not_found',
      message: '指定された Checkout Session の申込レコードが見つかりません。',
    };
  }

  // 2. Only after Firestore ownership is confirmed for this tenantId, update Stripe Subscription metadata.
  let stripeMetadataUpdated = false;
  const subscriptionId = linkResult.billing.stripeSubscriptionId ?? linkResult.signup.stripeSubscriptionId;
  if (subscriptionId) {
    if (!stripeClient) {
      throw new Error('STRIPE_SECRET_KEY が未設定のため Stripe Subscription metadata を更新できません。');
    }
    await stripeClient.updateSubscriptionMetadata(subscriptionId, {
      tenantId,
      planType: linkResult.billing.planType,
    });
    stripeMetadataUpdated = true;
  }

  return {
    ok: true,
    status: linkResult.status,
    tenantId,
    referenceCode,
    planType: linkResult.billing.planType,
    billingStatus: linkResult.billing.status,
    stripeMetadataUpdated,
  };
}

export async function runCli(
  argv,
  {
    env = process.env,
    store,
    stripeClient,
    tenantExists,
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

  const projectId = parsed.projectId
    || (env.GCP_PROJECT_ID ?? env.GOOGLE_CLOUD_PROJECT ?? env.STAGING_GCP_PROJECT_ID ?? env.PROD_GCP_PROJECT_ID ?? '').trim();

  const resolvedStore = store ?? createFirestoreAdapter(
    new Firestore(projectId ? { projectId } : {}),
  );

  const config = resolveStripeBillingConfig(env);
  const resolvedStripeClient = stripeClient ?? (config.secretKey
    ? createFetchStripeBillingClient({ secretKey: config.secretKey })
    : null);

  if (!parsed.dryRun && !resolvedStripeClient) {
    stderr('エラー: STRIPE_SECRET_KEY が未設定です（計画確認のみの場合は --dry-run を指定してください）。');
    return 1;
  }

  const resolvedTenantChecker = tenantExists ?? createDefaultTenantChecker({
    store: resolvedStore,
    projectId,
  });

  try {
    const result = await linkBillingToTenant({
      store: resolvedStore,
      stripeClient: resolvedStripeClient,
      sessionId: parsed.sessionId,
      tenantId: parsed.tenantId,
      dryRun: parsed.dryRun,
      tenantExists: resolvedTenantChecker,
    });

    if (!result.ok) {
      stderr(`エラー (${result.code}): ${result.message}`);
      return 1;
    }

    // Never output secrets, customerEmail, storeName, or raw Stripe IDs.
    stdout(JSON.stringify({
      status: result.status,
      tenantId: result.tenantId,
      referenceCode: result.referenceCode,
      planType: result.planType,
      billingStatus: result.billingStatus,
      ...(result.status === 'dry_run'
        ? {
            alreadyLinkedSameTenant: result.alreadyLinkedSameTenant,
            willUpdateStripeMetadata: result.willUpdateStripeMetadata,
          }
        : {
            stripeMetadataUpdated: result.stripeMetadataUpdated,
          }),
    }, null, 2));
    return 0;
  } catch (error) {
    stderr(`エラー: 紐付け処理に失敗しました (${error instanceof Error ? error.name : 'unknown'})`);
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
