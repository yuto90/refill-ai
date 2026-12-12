#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const TENANT_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}(?![\s\S])/;
export const VALID_TARGET_ENVS = ['staging', 'prod'];
export const DEFAULT_LINE_API_BASE_URL = 'https://api.line.me';
export const DEFAULT_REGION = 'asia-northeast1';
export const DEFAULT_WORKER_SERVICE = 'refill-staging-smoke';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_STAFF_RECIPIENTS = 5;
const PROD_NAME_TOKEN_PATTERN = /(^|[-_./:])(prod|production)($|[-_./:])/i;
const STAGING_NAME_TOKEN_PATTERN = /(^|[-_./:])(staging|stg|smoke)($|[-_./:])/i;

const FORBIDDEN_FLAGS = new Set([
  '--secret',
  '--channel-secret',
  '--token',
  '--access-token',
  '-s',
  '-t',
]);

export function isValidTenantId(tenantId) {
  return typeof tenantId === 'string' && TENANT_ID_PATTERN.test(tenantId);
}

export function resolveTenantConfigNames(tenantId) {
  if (!isValidTenantId(tenantId)) {
    throw new Error('店舗 ID が不正です。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフンを指定してください。');
  }
  const isDefault = tenantId === 'default';
  const upper = tenantId.toUpperCase().replaceAll('-', '_');
  return {
    tenantId,
    isDefault,
    secretEnvVar: isDefault ? 'LINE_CHANNEL_SECRET' : `LINE_TENANT_SECRET_${upper}`,
    tokenEnvVar: isDefault ? 'LINE_CHANNEL_ACCESS_TOKEN' : `LINE_TENANT_ACCESS_TOKEN_${upper}`,
    staffEnvVar: isDefault ? 'LINE_STAFF_USER_IDS' : `LINE_TENANT_STAFF_USER_IDS_${upper}`,
    secretManagerName: isDefault ? 'line-channel-secret' : `line-tenant-secret-${tenantId}`,
    tokenManagerName: isDefault ? 'line-channel-access-token' : `line-tenant-access-token-${tenantId}`,
    webhookPath: isDefault ? '/webhook/line' : `/webhook/line/${tenantId}`,
  };
}

export function parseStaffUserIds(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return [
    ...new Set(
      raw
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ];
}

export function formatUsage() {
  return [
    '使い方:',
    '  node scripts/check-tenant.mjs [--env staging|prod] [--project <ID>] [--region <REGION>] [--public-service <NAME>] [--worker-service <NAME>] [--base-url <URL>] <店舗ID>',
    '  node scripts/check-tenant.mjs -h | --help',
    '',
    '引数・オプション:',
    '  <店舗ID>                      必須。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフン',
    '  --env <staging|prod>          任意。対象環境（既定: staging。本番は --env prod を明示指定）',
    '  --project <ID>                任意。GCP プロジェクト ID（環境変数より優先）',
    '  --region <REGION>             任意。Cloud Run のリージョン（既定: asia-northeast1）',
    '  --public-service <NAME>       任意。公開 Webhook の Cloud Run サービス名',
    '  --worker-service <NAME>       任意。非公開ワーカーの Cloud Run サービス名',
    '  --base-url <URL>              任意。公開サービスのベース URL',
    '  -h, --help                    ヘルプを表示',
    '',
    '環境変数（--env staging / 既定）:',
    '  STAGING_BASE_URL              任意。公開サービスの URL（未設定時は GCP_PROJECT_ID / STAGING_CLOUD_RUN_SERVICE から取得）',
    '  STAGING_GCP_PROJECT_ID / GCP_PROJECT_ID  任意。GCP プロジェクト ID（Secret Manager / Cloud Run 参照に使用）',
    '  STAGING_CLOUD_RUN_SERVICE     任意。公開 Webhook の Cloud Run サービス名',
    '  STAGING_WORKER_SERVICE        任意。非公開ワーカーの Cloud Run サービス名（既定: refill-staging-smoke）',
    '',
    '環境変数（--env prod）:',
    '  PROD_BASE_URL                 任意。本番公開サービスの URL（未設定時は PROD_CLOUD_RUN_SERVICE から取得）',
    '  PROD_GCP_PROJECT_ID / GCP_PROJECT_ID     本番 GCP プロジェクト ID（staging 変数が併用されている場合は PROD_GCP_PROJECT_ID または --project 必須）',
    '  PROD_CLOUD_RUN_SERVICE        必須（PROD_BASE_URL / --base-url 未指定時）。本番公開 Webhook の Cloud Run サービス名',
    '  PROD_WORKER_SERVICE           必須。本番非公開ワーカーの Cloud Run サービス名（既定値なし）',
    '',
    '共通環境変数:',
    '  GCP_REGION                    任意。Cloud Run のリージョン（既定: asia-northeast1）',
    '  LINE_TENANT_SECRET_<ID>       任意。店舗チャネルシークレット（未設定時は Secret Manager から取得）',
    '  LINE_TENANT_ACCESS_TOKEN_<ID> 任意。店舗アクセストークン（未設定時は Secret Manager から取得）',
    '  LINE_API_BASE_URL             任意。LINE API ベース URL（既定: https://api.line.me）',
  ].join('\n');
}

function assertNoCrossEnvName(targetEnv, label, value) {
  if (!value) return;
  if (targetEnv === 'staging' && PROD_NAME_TOKEN_PATTERN.test(value)) {
    throw new Error(`誤爆防止: --env staging では本番用の名称を含む ${label} を指定できません。`);
  }
  if (targetEnv === 'prod' && STAGING_NAME_TOKEN_PATTERN.test(value)) {
    throw new Error(`誤爆防止: --env prod では staging/smoke 用の名称を含む ${label} を指定できません。`);
  }
}

export function resolveTargetConfig({
  targetEnv,
  projectId: cliProject,
  region: cliRegion,
  publicService: cliPublicService,
  workerService: cliWorkerService,
  baseUrl: cliBaseUrl,
  env = process.env,
} = {}) {
  const explicitEnv = targetEnv !== undefined;
  const resolvedEnv = explicitEnv ? String(targetEnv).trim() : 'staging';
  if (!VALID_TARGET_ENVS.includes(resolvedEnv)) {
    throw new Error(`--env には staging または prod のみ指定できます（指定値: ${resolvedEnv}）。`);
  }

  const hasProdEnvVars = Boolean(
    (env.PROD_GCP_PROJECT_ID ?? '').trim() ||
    (env.PROD_CLOUD_RUN_SERVICE ?? '').trim() ||
    (env.PROD_WORKER_SERVICE ?? '').trim() ||
    (env.PROD_BASE_URL ?? '').trim(),
  );
  const hasStagingEnvVars = Boolean(
    (env.STAGING_GCP_PROJECT_ID ?? '').trim() ||
    (env.STAGING_CLOUD_RUN_SERVICE ?? '').trim() ||
    (env.STAGING_WORKER_SERVICE ?? '').trim() ||
    (env.STAGING_BASE_URL ?? '').trim(),
  );

  const region = (cliRegion ?? env.GCP_REGION ?? DEFAULT_REGION).trim() || DEFAULT_REGION;
  let projectId = '';
  let publicService = '';
  let workerService = '';
  let explicitBaseUrl = '';

  if (resolvedEnv === 'staging') {
    if (!explicitEnv && hasProdEnvVars) {
      throw new Error(
        '誤爆防止: PROD_* 環境変数が設定されています。本番対象なら --env prod を、staging 対象なら --env staging を明示指定してください。',
      );
    }
    projectId = (cliProject ?? env.STAGING_GCP_PROJECT_ID ?? env.GCP_PROJECT_ID ?? '').trim();
    publicService = (cliPublicService ?? env.STAGING_CLOUD_RUN_SERVICE ?? env.PUBLIC_CLOUD_RUN_SERVICE ?? '').trim();
    workerService = (
      cliWorkerService ?? env.STAGING_WORKER_SERVICE ?? env.WORKER_CLOUD_RUN_SERVICE ?? DEFAULT_WORKER_SERVICE
    ).trim();
    explicitBaseUrl = (cliBaseUrl ?? env.STAGING_BASE_URL ?? env.PUBLIC_SERVICE_URL ?? '').trim();
  } else {
    const prodProjectFromEnv = (env.PROD_GCP_PROJECT_ID ?? '').trim();
    if (!cliProject?.trim() && !prodProjectFromEnv && hasStagingEnvVars) {
      throw new Error(
        '誤爆防止: staging 用の環境変数が残っている状態で --env prod のプロジェクトを GCP_PROJECT_ID から推測できません。PROD_GCP_PROJECT_ID または --project を明示指定してください。',
      );
    }
    projectId = (cliProject ?? env.PROD_GCP_PROJECT_ID ?? env.GCP_PROJECT_ID ?? '').trim();
    publicService = (cliPublicService ?? env.PROD_CLOUD_RUN_SERVICE ?? '').trim();
    workerService = (cliWorkerService ?? env.PROD_WORKER_SERVICE ?? '').trim();
    explicitBaseUrl = (cliBaseUrl ?? env.PROD_BASE_URL ?? '').trim();

    if (!workerService) {
      throw new Error(
        '本番環境 (--env prod) では非公開ワーカーサービス名（--worker-service または環境変数 PROD_WORKER_SERVICE）を明示指定してください。',
      );
    }
    if (!publicService && !explicitBaseUrl) {
      throw new Error(
        '本番環境 (--env prod) では公開サービス名（--public-service または環境変数 PROD_CLOUD_RUN_SERVICE）または --base-url / PROD_BASE_URL を明示指定してください。',
      );
    }
  }

  assertNoCrossEnvName(resolvedEnv, 'GCP プロジェクト ID', projectId);
  assertNoCrossEnvName(resolvedEnv, '公開サービス名', publicService);
  assertNoCrossEnvName(resolvedEnv, '非公開ワーカーサービス名', workerService);
  assertNoCrossEnvName(resolvedEnv, '公開サービス URL', explicitBaseUrl);
  if (publicService && workerService && publicService === workerService) {
    throw new Error('誤爆防止: 公開サービス名と非公開ワーカーサービス名に同じ値は指定できません。');
  }

  return {
    targetEnv: resolvedEnv,
    projectId,
    region,
    publicService,
    workerService,
    explicitBaseUrl: explicitBaseUrl ? explicitBaseUrl.replace(/\/+$/, '') : '',
  };
}

function hasForbiddenFlag(argv) {
  return argv.some((arg) => {
    if (FORBIDDEN_FLAGS.has(arg)) return true;
    for (const flag of FORBIDDEN_FLAGS) {
      if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) return true;
    }
    return false;
  });
}

const VALUE_FLAGS = new Map([
  ['--env', 'env'],
  ['--project', 'project'],
  ['--region', 'region'],
  ['--public-service', 'publicService'],
  ['--worker-service', 'workerService'],
  ['--base-url', 'baseUrl'],
]);

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error('コマンド引数が不正です。');
  }
  if (hasForbiddenFlag(argv)) {
    throw new Error('シークレットやアクセストークンはコマンド引数で指定できません。環境変数または Secret Manager を使用してください。');
  }

  let tenantId = null;
  const options = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      return { help: true };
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
    if (arg.startsWith('-')) {
      throw new Error(`不明なオプションです: ${arg}`);
    }
    if (tenantId !== null) {
      throw new Error(`店舗 ID は 1 つだけ指定してください（余分な引数: ${arg}）。`);
    }
    tenantId = arg;
  }

  if (options.env !== undefined && !VALID_TARGET_ENVS.includes(options.env)) {
    throw new Error(`--env には staging または prod のみ指定できます（指定値: ${options.env}）。`);
  }
  if (!tenantId) {
    throw new Error('店舗 ID を指定してください（例: node scripts/check-tenant.mjs demo-salon）。');
  }
  if (!isValidTenantId(tenantId)) {
    throw new Error('店舗 ID が不正です。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフンを指定してください。');
  }

  return { help: false, tenantId, ...options };
}

export function createSecretRedactor(env = process.env, extraSecrets = []) {
  const values = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value === 'string' &&
      value.trim().length > 0 &&
      (key === 'LINE_CHANNEL_SECRET' ||
        key === 'STAGING_LINE_CHANNEL_SECRET' ||
        key === 'PROD_LINE_CHANNEL_SECRET' ||
        key.startsWith('LINE_TENANT_SECRET_') ||
        key === 'LINE_CHANNEL_ACCESS_TOKEN' ||
        key.startsWith('LINE_TENANT_ACCESS_TOKEN_') ||
        key === 'LINE_STAFF_USER_IDS' ||
        key.startsWith('LINE_TENANT_STAFF_USER_IDS_') ||
        key === 'REFILL_STAFF_USER_IDS' ||
        key.startsWith('REFILL_STAFF_USER_IDS_'))
    ) {
      values.add(value.trim());
      if (
        key === 'LINE_STAFF_USER_IDS' ||
        key.startsWith('LINE_TENANT_STAFF_USER_IDS_') ||
        key === 'REFILL_STAFF_USER_IDS' ||
        key.startsWith('REFILL_STAFF_USER_IDS_')
      ) {
        for (const id of parseStaffUserIds(value)) {
          values.add(id);
        }
      }
    }
  }
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.trim().length > 0) {
      values.add(secret.trim());
    }
  }
  const sorted = [...values].sort((a, b) => b.length - a.length);
  return (text) => {
    let output = String(text);
    for (const secret of sorted) {
      output = output.replaceAll(secret, '[REDACTED]');
    }
    return output;
  };
}

async function defaultExecGcloud(args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const { stdout } = await execFileAsync('gcloud', args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      timeoutPromise,
      fetchImpl(url, {
        ...options,
        redirect: 'error',
        signal: controller.signal,
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readSecretValue(envKey, secretManagerName, { env, projectId, execGcloud, timeoutMs }) {
  const fromEnv = env[envKey];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return { value: fromEnv.trim(), source: 'env' };
  }
  if (!projectId) {
    return { value: null, source: null };
  }
  try {
    const raw = await execGcloud(
      ['secrets', 'versions', 'access', 'latest', `--secret=${secretManagerName}`, `--project=${projectId}`],
      { timeoutMs },
    );
    const trimmed = String(raw ?? '').trim();
    if (trimmed.length > 0) {
      return { value: trimmed, source: 'secret-manager' };
    }
  } catch {
    // Secret does not exist or cannot be accessed; caller reports FAIL without leaking details.
  }
  return { value: null, source: null };
}

async function resolvePublicBaseUrl({ explicitBaseUrl, projectId, region, publicService, execGcloud, timeoutMs }) {
  if (explicitBaseUrl) {
    return explicitBaseUrl.replace(/\/+$/, '');
  }
  if (!projectId || !publicService) {
    return null;
  }
  try {
    const raw = await execGcloud(
      [
        'run',
        'services',
        'describe',
        publicService,
        `--project=${projectId}`,
        `--region=${region}`,
        '--format=value(status.url)',
      ],
      { timeoutMs },
    );
    const url = String(raw ?? '').trim().replace(/\/+$/, '');
    return url || null;
  } catch {
    return null;
  }
}

async function checkWorkerStaffIds(names, { env, projectId, region, workerService, execGcloud, timeoutMs, sensitiveValues }) {
  const label = `7. 非公開ワーカー ${names.staffEnvVar}`;
  let rawStaffValue;

  if (projectId) {
    try {
      const stdout = await execGcloud(
        [
          'run',
          'services',
          'describe',
          workerService,
          `--project=${projectId}`,
          `--region=${region}`,
          '--format=json',
        ],
        { timeoutMs },
      );
      const parsed = JSON.parse(stdout);
      const containers = parsed?.spec?.template?.spec?.containers;
      const envEntries = Array.isArray(containers) && Array.isArray(containers[0]?.env) ? containers[0].env : [];
      const matched = envEntries.find((entry) => entry && entry.name === names.staffEnvVar);
      rawStaffValue = typeof matched?.value === 'string' ? matched.value : '';
    } catch {
      return {
        id: 'worker_staff_ids',
        label,
        status: 'SKIP',
        reason: `警告: 非公開ワーカー (${workerService}) の設定を取得できませんでした。`,
      };
    }
  } else if (Object.prototype.hasOwnProperty.call(env, names.staffEnvVar)) {
    rawStaffValue = typeof env[names.staffEnvVar] === 'string' ? env[names.staffEnvVar] : '';
  } else {
    return {
      id: 'worker_staff_ids',
      label,
      status: 'SKIP',
      reason: '警告: GCP_PROJECT_ID 未設定のため非公開ワーカーの環境変数確認をスキップしました。',
    };
  }

  if (rawStaffValue) {
    sensitiveValues.push(rawStaffValue);
  }
  const staffIds = parseStaffUserIds(rawStaffValue);
  for (const id of staffIds) {
    sensitiveValues.push(id);
  }

  if (staffIds.length === 0) {
    return {
      id: 'worker_staff_ids',
      label,
      status: 'SKIP',
      reason: `警告: ${names.staffEnvVar} は未設定です（0 名）。スタッフ管理・通知を使う場合は設定してください。`,
    };
  }

  const note = staffIds.length > MAX_STAFF_RECIPIENTS
    ? `（通知上限は先頭 ${MAX_STAFF_RECIPIENTS} 名です）`
    : '';
  return {
    id: 'worker_staff_ids',
    label,
    status: 'PASS',
    reason: `設定済み（${staffIds.length} 名）${note}`,
  };
}

export async function checkTenant(
  tenantId,
  {
    targetEnv,
    projectId: cliProject,
    region: cliRegion,
    publicService: cliPublicService,
    workerService: cliWorkerService,
    baseUrl: cliBaseUrl,
    env = process.env,
    fetch: fetchImpl = globalThis.fetch,
    execGcloud = defaultExecGcloud,
    lineApiBaseUrl = env.LINE_API_BASE_URL || DEFAULT_LINE_API_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {},
) {
  const names = resolveTenantConfigNames(tenantId);
  const target = resolveTargetConfig({
    targetEnv,
    projectId: cliProject,
    region: cliRegion,
    publicService: cliPublicService,
    workerService: cliWorkerService,
    baseUrl: cliBaseUrl,
    env,
  });
  const { projectId, region, publicService, workerService, explicitBaseUrl } = target;
  const sensitiveValues = [];
  const results = [];

  const publicBaseUrl = await resolvePublicBaseUrl({
    explicitBaseUrl,
    projectId,
    region,
    publicService,
    execGcloud,
    timeoutMs,
  });
  assertNoCrossEnvName(target.targetEnv, '公開サービス URL', publicBaseUrl);
  const expectedWebhookUrl = publicBaseUrl ? `${publicBaseUrl}${names.webhookPath}` : null;
  const acceptedWebhookUrls = publicBaseUrl
    ? names.isDefault
      ? [`${publicBaseUrl}/webhook/line`, `${publicBaseUrl}/webhook/line/default`]
      : [expectedWebhookUrl]
    : [];

  // 1. GET /health -> 200
  if (!publicBaseUrl) {
    const hint = target.targetEnv === 'prod'
      ? 'PROD_BASE_URL または PROD_GCP_PROJECT_ID / PROD_CLOUD_RUN_SERVICE を設定してください'
      : 'STAGING_BASE_URL または GCP_PROJECT_ID / STAGING_CLOUD_RUN_SERVICE を設定してください';
    results.push({
      id: 'health',
      label: '1. 公開 /health (HTTP 200)',
      status: 'FAIL',
      reason: `公開サービス URL を取得できませんでした（${hint}）。`,
    });
  } else {
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        new URL('/health', `${publicBaseUrl}/`),
        { method: 'GET' },
        timeoutMs,
      );
      if (response.status === 200) {
        let okBody = false;
        try {
          const json = await response.json();
          okBody = json?.status === 'ok';
        } catch {
          okBody = false;
        }
        results.push({
          id: 'health',
          label: '1. 公開 /health (HTTP 200)',
          status: okBody ? 'PASS' : 'FAIL',
          reason: okBody ? 'HTTP 200 ({"status":"ok"})' : 'HTTP 200 でしたが応答 JSON が {"status":"ok"} ではありませんでした。',
        });
      } else {
        void response.body?.cancel().catch(() => {});
        results.push({
          id: 'health',
          label: '1. 公開 /health (HTTP 200)',
          status: 'FAIL',
          reason: `HTTP ${response.status} が返りました。`,
        });
      }
    } catch {
      results.push({
        id: 'health',
        label: '1. 公開 /health (HTTP 200)',
        status: 'FAIL',
        reason: '通信エラーまたはタイムアウトが発生しました。',
      });
    }
  }

  // 2. Unsigned POST /webhook/line/<tenantId> -> 401
  const emptyEventBody = JSON.stringify({ destination: 'check-tenant', events: [] });
  if (!expectedWebhookUrl) {
    results.push({
      id: 'webhook_unsigned',
      label: `2. 無署名 POST ${names.webhookPath} (HTTP 401)`,
      status: 'FAIL',
      reason: '公開サービス URL 未取得のため確認できませんでした。',
    });
  } else {
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        expectedWebhookUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: emptyEventBody,
        },
        timeoutMs,
      );
      void response.body?.cancel().catch(() => {});
      results.push({
        id: 'webhook_unsigned',
        label: `2. 無署名 POST ${names.webhookPath} (HTTP 401)`,
        status: response.status === 401 ? 'PASS' : 'FAIL',
        reason: response.status === 401
          ? 'HTTP 401（無署名リクエストを正しく拒否）'
          : `期待値 401 に対して HTTP ${response.status} が返りました。`,
      });
    } catch {
      results.push({
        id: 'webhook_unsigned',
        label: `2. 無署名 POST ${names.webhookPath} (HTTP 401)`,
        status: 'FAIL',
        reason: '通信エラーまたはタイムアウトが発生しました。',
      });
    }
  }

  // 3. Signed empty-event POST /webhook/line/<tenantId> -> 200
  const secretResult = await readSecretValue(names.secretEnvVar, names.secretManagerName, {
    env,
    projectId,
    execGcloud,
    timeoutMs,
  });
  if (secretResult.value) {
    sensitiveValues.push(secretResult.value);
  }
  if (!expectedWebhookUrl) {
    results.push({
      id: 'webhook_signed',
      label: `3. 署名付き空イベント POST ${names.webhookPath} (HTTP 200)`,
      status: 'FAIL',
      reason: '公開サービス URL 未取得のため確認できませんでした。',
    });
  } else if (!secretResult.value) {
    results.push({
      id: 'webhook_signed',
      label: `3. 署名付き空イベント POST ${names.webhookPath} (HTTP 200)`,
      status: 'FAIL',
      reason: `チャネルシークレット (${names.secretEnvVar} / Secret Manager: ${names.secretManagerName}) を取得できませんでした。`,
    });
  } else {
    try {
      const signature = createHmac('sha256', secretResult.value).update(emptyEventBody).digest('base64');
      const response = await fetchWithTimeout(
        fetchImpl,
        expectedWebhookUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-line-signature': signature,
          },
          body: emptyEventBody,
        },
        timeoutMs,
      );
      void response.body?.cancel().catch(() => {});
      results.push({
        id: 'webhook_signed',
        label: `3. 署名付き空イベント POST ${names.webhookPath} (HTTP 200)`,
        status: response.status === 200 ? 'PASS' : 'FAIL',
        reason: response.status === 200
          ? 'HTTP 200（署名検証に成功）'
          : `期待値 200 に対して HTTP ${response.status} が返りました（公開サービス未反映またはシークレット不一致の可能性があります）。`,
      });
    } catch {
      results.push({
        id: 'webhook_signed',
        label: `3. 署名付き空イベント POST ${names.webhookPath} (HTTP 200)`,
        status: 'FAIL',
        reason: '通信エラーまたはタイムアウトが発生しました。',
      });
    }
  }

  // 4, 5, 6. LINE API checks using access token
  const tokenResult = await readSecretValue(names.tokenEnvVar, names.tokenManagerName, {
    env,
    projectId,
    execGcloud,
    timeoutMs,
  });
  if (tokenResult.value) {
    sensitiveValues.push(tokenResult.value);
  }

  const normalizedLineApiBase = lineApiBaseUrl.replace(/\/+$/, '');

  if (!tokenResult.value) {
    results.push({
      id: 'token_info',
      label: '4. アクセストークン有効性 (GET /v2/bot/info)',
      status: 'FAIL',
      reason: `アクセストークン (${names.tokenEnvVar} / Secret Manager: ${names.tokenManagerName}) を取得できませんでした。`,
    });
    results.push({
      id: 'webhook_endpoint',
      label: '5. LINE Webhook URL 一致・有効 (GET /v2/bot/channel/webhook/endpoint)',
      status: 'SKIP',
      reason: 'アクセストークン未取得のためスキップしました。',
    });
    results.push({
      id: 'default_richmenu',
      label: '6. 既定リッチメニュー設定済み (GET /v2/bot/user/all/richmenu)',
      status: 'SKIP',
      reason: 'アクセストークン未取得のためスキップしました。',
    });
  } else {
    const authHeaders = { Authorization: `Bearer ${tokenResult.value}` };

    // 4. GET /v2/bot/info
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        `${normalizedLineApiBase}/v2/bot/info`,
        { method: 'GET', headers: authHeaders },
        timeoutMs,
      );
      if (response.status === 200) {
        // Cancel body without surfacing bot userId or internal details.
        void response.body?.cancel().catch(() => {});
        results.push({
          id: 'token_info',
          label: '4. アクセストークン有効性 (GET /v2/bot/info)',
          status: 'PASS',
          reason: 'HTTP 200（アクセストークンは有効です）',
        });
      } else {
        void response.body?.cancel().catch(() => {});
        results.push({
          id: 'token_info',
          label: '4. アクセストークン有効性 (GET /v2/bot/info)',
          status: 'FAIL',
          reason: `LINE API が HTTP ${response.status} を返しました。`,
        });
      }
    } catch {
      results.push({
        id: 'token_info',
        label: '4. アクセストークン有効性 (GET /v2/bot/info)',
        status: 'FAIL',
        reason: 'LINE API への通信エラーまたはタイムアウトが発生しました。',
      });
    }

    // 5. GET /v2/bot/channel/webhook/endpoint
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        `${normalizedLineApiBase}/v2/bot/channel/webhook/endpoint`,
        { method: 'GET', headers: authHeaders },
        timeoutMs,
      );
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        results.push({
          id: 'webhook_endpoint',
          label: '5. LINE Webhook URL 一致・有効 (GET /v2/bot/channel/webhook/endpoint)',
          status: 'FAIL',
          reason: `LINE API が HTTP ${response.status} を返しました。`,
        });
      } else {
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        const endpoint = typeof data?.endpoint === 'string' ? data.endpoint : '';
        const active = data?.active === true;
        if (acceptedWebhookUrls.length === 0) {
          results.push({
            id: 'webhook_endpoint',
            label: '5. LINE Webhook URL 一致・有効 (GET /v2/bot/channel/webhook/endpoint)',
            status: 'FAIL',
            reason: '期待する公開サービス URL を取得できなかったため一致確認できませんでした。',
          });
        } else if (!acceptedWebhookUrls.includes(endpoint)) {
          results.push({
            id: 'webhook_endpoint',
            label: '5. LINE Webhook URL 一致・有効 (GET /v2/bot/channel/webhook/endpoint)',
            status: 'FAIL',
            reason: `Webhook URL が一致しません（期待: ${expectedWebhookUrl}, 現在: ${endpoint || '(未設定)'}）。`,
          });
        } else if (!active) {
          results.push({
            id: 'webhook_endpoint',
            label: '5. LINE Webhook URL 一致・有効 (GET /v2/bot/channel/webhook/endpoint)',
            status: 'FAIL',
            reason: 'Webhook URL は一致していますが、LINE 側の Webhook 利用が無効 (active=false) です。',
          });
        } else {
          results.push({
            id: 'webhook_endpoint',
            label: '5. LINE Webhook URL 一致・有効 (GET /v2/bot/channel/webhook/endpoint)',
            status: 'PASS',
            reason: `一致・有効 (${endpoint})`,
          });
        }
      }
    } catch {
      results.push({
        id: 'webhook_endpoint',
        label: '5. LINE Webhook URL 一致・有効 (GET /v2/bot/channel/webhook/endpoint)',
        status: 'FAIL',
        reason: 'LINE API への通信エラーまたはタイムアウトが発生しました。',
      });
    }

    // 6. GET /v2/bot/user/all/richmenu
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        `${normalizedLineApiBase}/v2/bot/user/all/richmenu`,
        { method: 'GET', headers: authHeaders },
        timeoutMs,
      );
      if (response.status === 200) {
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        const richMenuId = typeof data?.richMenuId === 'string' ? data.richMenuId.trim() : '';
        results.push({
          id: 'default_richmenu',
          label: '6. 既定リッチメニュー設定済み (GET /v2/bot/user/all/richmenu)',
          status: richMenuId ? 'PASS' : 'FAIL',
          reason: richMenuId
            ? `設定済み (${richMenuId})`
            : '応答に richMenuId が含まれていませんでした。',
        });
      } else {
        void response.body?.cancel().catch(() => {});
        results.push({
          id: 'default_richmenu',
          label: '6. 既定リッチメニュー設定済み (GET /v2/bot/user/all/richmenu)',
          status: 'FAIL',
          reason: response.status === 404
            ? '既定のリッチメニューが未設定です (HTTP 404)。scripts/setup-richmenu.mjs で登録してください。'
            : `LINE API が HTTP ${response.status} を返しました。`,
        });
      }
    } catch {
      results.push({
        id: 'default_richmenu',
        label: '6. 既定リッチメニュー設定済み (GET /v2/bot/user/all/richmenu)',
        status: 'FAIL',
        reason: 'LINE API への通信エラーまたはタイムアウトが発生しました。',
      });
    }
  }

  // 7. Worker staff user IDs
  results.push(
    await checkWorkerStaffIds(names, {
      env,
      projectId,
      region,
      workerService,
      execGcloud,
      timeoutMs,
      sensitiveValues,
    }),
  );

  const hasFailures = results.some((item) => item.status === 'FAIL');

  return {
    tenantId,
    targetEnv: target.targetEnv,
    publicBaseUrl,
    webhookUrl: expectedWebhookUrl,
    results,
    hasFailures,
    sensitiveValues,
  };
}

export async function runCli(
  argv,
  {
    env = process.env,
    fetch = globalThis.fetch,
    execGcloud = defaultExecGcloud,
    lineApiBaseUrl = env.LINE_API_BASE_URL || DEFAULT_LINE_API_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    stdout = (line) => process.stdout.write(`${line}\n`),
    stderr = (line) => process.stderr.write(`${line}\n`),
  } = {},
) {
  let redact = createSecretRedactor(env);
  try {
    const parsed = parseCliArgs(argv);
    if (parsed.help) {
      stdout(formatUsage());
      return 0;
    }

    const report = await checkTenant(parsed.tenantId, {
      targetEnv: parsed.env,
      projectId: parsed.project,
      region: parsed.region,
      publicService: parsed.publicService,
      workerService: parsed.workerService,
      baseUrl: parsed.baseUrl,
      env,
      fetch,
      execGcloud,
      lineApiBaseUrl,
      timeoutMs,
    });
    redact = createSecretRedactor(env, report.sensitiveValues);

    const passCount = report.results.filter((r) => r.status === 'PASS').length;
    const failCount = report.results.filter((r) => r.status === 'FAIL').length;
    const skipCount = report.results.filter((r) => r.status === 'SKIP').length;

    const lines = [
      `店舗疎通確認: ${report.tenantId} (環境: ${report.targetEnv})`,
      ...report.results.map((item) => `[${item.status}] ${item.label}: ${item.reason}`),
      `結果: PASS ${passCount} / FAIL ${failCount} / SKIP ${skipCount}`,
    ];
    stdout(redact(lines.join('\n')));
    return report.hasFailures ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : '不明なエラーが発生しました。';
    stderr(redact(`エラー: ${message}`));
    return 1;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
