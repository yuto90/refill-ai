#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const TENANT_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}(?![\s\S])/;
export const LIFF_ID_PATTERN = /^[0-9]{1,32}-[A-Za-z0-9]{1,64}(?![\s\S])/;
export const VALID_TARGET_ENVS = ['staging', 'prod'];
export const DEFAULT_LINE_API_BASE_URL = 'https://api.line.me';
export const LIFF_BASE_ORIGIN = 'https://liff.line.me';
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

export function isValidLiffId(liffId) {
  return typeof liffId === 'string' && LIFF_ID_PATTERN.test(liffId);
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
    tokenEnvVar: isDefault ? 'LINE_CHANNEL_ACCESS_TOKEN' : `LINE_TENANT_ACCESS_TOKEN_${upper}`,
    liffIdEnvVar: isDefault ? 'LINE_LIFF_ID' : `LINE_TENANT_LIFF_ID_${upper}`,
    staffEnvVar: isDefault ? 'LINE_STAFF_USER_IDS' : `LINE_TENANT_STAFF_USER_IDS_${upper}`,
    tokenManagerName: isDefault ? 'line-channel-access-token' : `line-tenant-access-token-${tenantId}`,
    liffPath: `/liff/${tenantId}`,
    liffMePath: `/api/liff/${tenantId}/me`,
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
    '  --public-service <NAME>       任意。公開 LIFF / API の Cloud Run サービス名',
    '  --worker-service <NAME>       任意。非公開ワーカーの Cloud Run サービス名',
    '  --base-url <URL>              任意。公開サービスのベース URL',
    '  -h, --help                    ヘルプを表示',
    '',
    '環境変数（--env staging / 既定）:',
    '  STAGING_BASE_URL              任意。公開サービスの URL（未設定時は GCP_PROJECT_ID / STAGING_CLOUD_RUN_SERVICE から取得）',
    '  STAGING_GCP_PROJECT_ID / GCP_PROJECT_ID  任意。GCP プロジェクト ID（Secret Manager / Cloud Run 参照に使用）',
    '  STAGING_CLOUD_RUN_SERVICE     任意。公開 LIFF / API の Cloud Run サービス名',
    '  STAGING_WORKER_SERVICE        任意。非公開ワーカーの Cloud Run サービス名（既定: refill-staging-smoke）',
    '',
    '環境変数（--env prod）:',
    '  PROD_BASE_URL                 任意。本番公開サービスの URL（未設定時は PROD_CLOUD_RUN_SERVICE から取得）',
    '  PROD_GCP_PROJECT_ID / GCP_PROJECT_ID     本番 GCP プロジェクト ID（staging 変数が併用されている場合は PROD_GCP_PROJECT_ID または --project 必須）',
    '  PROD_CLOUD_RUN_SERVICE        必須（PROD_BASE_URL / --base-url 未指定時）。本番公開 LIFF / API の Cloud Run サービス名',
    '  PROD_WORKER_SERVICE           必須。本番非公開ワーカーの Cloud Run サービス名（既定値なし）',
    '',
    '共通環境変数:',
    '  GCP_REGION                    任意。Cloud Run のリージョン（既定: asia-northeast1）',
    '  LINE_TENANT_ACCESS_TOKEN_<ID> 任意。店舗アクセストークン（未設定時は Secret Manager から取得）',
    '  LINE_API_BASE_URL             任意。LINE API ベース URL（既定: https://api.line.me）',
    '',
    '疎通チェック 7 項目:',
    '  1. 公開 /health (HTTP 200)',
    '  2. 公開 GET /liff/<店舗ID> (HTTP 200・HTML・LIFF ID 埋込確認)',
    '  3. 公開 GET /api/liff/<店舗ID>/me 無認証 (HTTP 401)',
    '  4. アクセストークン有効性 (GET /v2/bot/info)',
    '  5. 既定リッチメニュー設定確認（設定時は 1 件以上の URI 型 LIFF URL を確認、未設定は SKIP）',
    '  6. 公開＆ワーカー双方の LINE_TENANT_LIFF_ID_<ID> 設定・一致確認',
    '  7. 公開＆ワーカー双方の LINE_TENANT_STAFF_USER_IDS_<ID> 設定・一致確認',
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

async function describeCloudRunService(serviceName, { projectId, region, execGcloud, timeoutMs }) {
  if (!projectId || !serviceName) {
    return { ok: false, url: null, envMap: new Map() };
  }
  try {
    const stdout = await execGcloud(
      [
        'run',
        'services',
        'describe',
        serviceName,
        `--project=${projectId}`,
        `--region=${region}`,
        '--format=json',
      ],
      { timeoutMs },
    );
    const parsed = JSON.parse(stdout);
    const rawUrl = typeof parsed?.status?.url === 'string' ? parsed.status.url.trim().replace(/\/+$/, '') : '';
    const containers = parsed?.spec?.template?.spec?.containers;
    const envEntries = Array.isArray(containers) && Array.isArray(containers[0]?.env) ? containers[0].env : [];
    const envMap = new Map();
    for (const entry of envEntries) {
      if (entry && typeof entry.name === 'string' && typeof entry.value === 'string') {
        envMap.set(entry.name, entry.value);
      }
    }
    return {
      ok: true,
      url: rawUrl || null,
      envMap,
    };
  } catch {
    return { ok: false, url: null, envMap: new Map() };
  }
}

function extractHtmlDataAttribute(html, attrName) {
  if (typeof html !== 'string') return null;
  const pattern = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = pattern.exec(html);
  if (!match) return null;
  return (match[1] ?? match[2] ?? '').trim();
}

function extractLiffIdFromUri(uri) {
  if (typeof uri !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.origin !== LIFF_BASE_ORIGIN) {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return null;
  }
  const candidate = segments[0];
  return isValidLiffId(candidate) ? candidate : null;
}

function areStaffIdSetsEqual(idsA, idsB) {
  if (idsA.length !== idsB.length) return false;
  const setB = new Set(idsB);
  return idsA.every((id) => setB.has(id));
}

function evaluateLiffIdConfig(names, { env, projectId, publicService, workerService, publicDesc, workerDesc }) {
  const label = `6. 公開＆ワーカー ${names.liffIdEnvVar} 設定・一致`;

  if (!projectId) {
    const localVal = typeof env[names.liffIdEnvVar] === 'string' ? env[names.liffIdEnvVar].trim() : '';
    if (localVal && !isValidLiffId(localVal)) {
      return {
        id: 'liff_id_config',
        label,
        status: 'FAIL',
        reason: `ローカル環境変数 ${names.liffIdEnvVar} の LIFF ID 形式が不正です。`,
      };
    }
    return {
      id: 'liff_id_config',
      label,
      status: 'SKIP',
      reason: localVal
        ? `警告: GCP_PROJECT_ID 未設定のため公開・ワーカー双方の一致確認をスキップしました（ローカル環境変数: ${localVal}）。`
        : `警告: GCP_PROJECT_ID 未設定のため公開・ワーカー双方の ${names.liffIdEnvVar} 確認をスキップしました。`,
    };
  }

  if (!publicService) {
    if (!workerDesc?.ok) {
      return {
        id: 'liff_id_config',
        label,
        status: 'FAIL',
        reason: `非公開ワーカー (${workerService}) の設定を取得できませんでした。`,
      };
    }
    const workerVal = (workerDesc.envMap.get(names.liffIdEnvVar) ?? '').trim();
    if (!workerVal) {
      return {
        id: 'liff_id_config',
        label,
        status: 'FAIL',
        reason: `非公開ワーカー (${workerService}) に ${names.liffIdEnvVar} が未設定です。`,
      };
    }
    if (!isValidLiffId(workerVal)) {
      return {
        id: 'liff_id_config',
        label,
        status: 'FAIL',
        reason: `非公開ワーカー (${workerService}) の ${names.liffIdEnvVar} 形式が不正です。`,
      };
    }
    return {
      id: 'liff_id_config',
      label,
      status: 'SKIP',
      reason: `警告: 公開サービス名が未指定のため公開側の ${names.liffIdEnvVar} 確認をスキップしました（ワーカー側: ${workerVal}）。`,
    };
  }

  if (!publicDesc?.ok && !workerDesc?.ok) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `公開サービス (${publicService}) および非公開ワーカー (${workerService}) の設定を取得できませんでした。`,
    };
  }
  if (!publicDesc?.ok) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `公開サービス (${publicService}) の設定を取得できませんでした。`,
    };
  }
  if (!workerDesc?.ok) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `非公開ワーカー (${workerService}) の設定を取得できませんでした。`,
    };
  }

  const publicVal = (publicDesc.envMap.get(names.liffIdEnvVar) ?? '').trim();
  const workerVal = (workerDesc.envMap.get(names.liffIdEnvVar) ?? '').trim();

  if (!publicVal && !workerVal) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `公開サービス (${publicService})・非公開ワーカー (${workerService}) ともに ${names.liffIdEnvVar} が未設定です。`,
    };
  }
  if (!publicVal) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `公開サービス (${publicService}) に ${names.liffIdEnvVar} が未設定です（ワーカー側のみ設定済み）。`,
    };
  }
  if (!workerVal) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `非公開ワーカー (${workerService}) に ${names.liffIdEnvVar} が未設定です（公開側のみ設定済み）。`,
    };
  }
  if (!isValidLiffId(publicVal)) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `公開サービス (${publicService}) の ${names.liffIdEnvVar} 形式が不正です。`,
    };
  }
  if (!isValidLiffId(workerVal)) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `非公開ワーカー (${workerService}) の ${names.liffIdEnvVar} 形式が不正です。`,
    };
  }
  if (publicVal !== workerVal) {
    return {
      id: 'liff_id_config',
      label,
      status: 'FAIL',
      reason: `公開サービス (${publicService}: ${publicVal}) と非公開ワーカー (${workerService}: ${workerVal}) で ${names.liffIdEnvVar} が一致しません。`,
    };
  }

  return {
    id: 'liff_id_config',
    label,
    status: 'PASS',
    reason: `公開・ワーカー双方で設定・一致 (${publicVal})`,
  };
}

function evaluateStaffIdsConfig(
  names,
  { env, projectId, publicService, workerService, publicDesc, workerDesc, sensitiveValues },
) {
  const label = `7. 公開＆ワーカー ${names.staffEnvVar} 設定・一致`;

  const trackSensitive = (raw, ids) => {
    if (raw) sensitiveValues.push(raw);
    for (const id of ids) sensitiveValues.push(id);
  };

  if (!projectId) {
    if (Object.prototype.hasOwnProperty.call(env, names.staffEnvVar)) {
      const localRaw = typeof env[names.staffEnvVar] === 'string' ? env[names.staffEnvVar] : '';
      const localIds = parseStaffUserIds(localRaw);
      trackSensitive(localRaw, localIds);
      return {
        id: 'staff_ids_config',
        label,
        status: 'SKIP',
        reason: `警告: GCP_PROJECT_ID 未設定のため公開・ワーカー双方の一致確認をスキップしました（ローカル環境変数: ${localIds.length} 名）。`,
      };
    }
    return {
      id: 'staff_ids_config',
      label,
      status: 'SKIP',
      reason: `警告: GCP_PROJECT_ID 未設定のため公開・ワーカー双方の ${names.staffEnvVar} 確認をスキップしました。`,
    };
  }

  if (!publicService) {
    if (workerDesc?.ok) {
      const workerRaw = workerDesc.envMap.get(names.staffEnvVar) ?? '';
      const workerIds = parseStaffUserIds(workerRaw);
      trackSensitive(workerRaw, workerIds);
      return {
        id: 'staff_ids_config',
        label,
        status: 'SKIP',
        reason: `警告: 公開サービス名が未指定のため公開側の ${names.staffEnvVar} 確認をスキップしました（ワーカー側: ${workerIds.length} 名）。`,
      };
    }
    return {
      id: 'staff_ids_config',
      label,
      status: 'SKIP',
      reason: `警告: 公開サービス名が未指定かつ非公開ワーカー (${workerService}) の設定を取得できませんでした。`,
    };
  }

  if (!publicDesc?.ok || !workerDesc?.ok) {
    const missing = [];
    if (!publicDesc?.ok) missing.push(`公開サービス (${publicService})`);
    if (!workerDesc?.ok) missing.push(`非公開ワーカー (${workerService})`);
    return {
      id: 'staff_ids_config',
      label,
      status: 'SKIP',
      reason: `警告: ${missing.join('・')} の設定を取得できませんでした。`,
    };
  }

  const publicRaw = publicDesc.envMap.get(names.staffEnvVar) ?? '';
  const workerRaw = workerDesc.envMap.get(names.staffEnvVar) ?? '';
  const publicIds = parseStaffUserIds(publicRaw);
  const workerIds = parseStaffUserIds(workerRaw);
  trackSensitive(publicRaw, publicIds);
  trackSensitive(workerRaw, workerIds);

  if (publicIds.length === 0 && workerIds.length === 0) {
    return {
      id: 'staff_ids_config',
      label,
      status: 'SKIP',
      reason: `警告: ${names.staffEnvVar} は公開・ワーカー双方とも未設定です（0 名）。スタッフ管理・通知を使う場合は設定してください。`,
    };
  }

  if (!areStaffIdSetsEqual(publicIds, workerIds)) {
    return {
      id: 'staff_ids_config',
      label,
      status: 'FAIL',
      reason: `公開サービス (${publicService}: ${publicIds.length} 名) と非公開ワーカー (${workerService}: ${workerIds.length} 名) で ${names.staffEnvVar} の設定が一致しません。`,
    };
  }

  const note = publicIds.length > MAX_STAFF_RECIPIENTS
    ? `（通知上限は先頭 ${MAX_STAFF_RECIPIENTS} 名です）`
    : '';
  return {
    id: 'staff_ids_config',
    label,
    status: 'PASS',
    reason: `公開・ワーカー双方で設定・一致（${publicIds.length} 名）${note}`,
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

  const [publicDesc, workerDesc] = await Promise.all([
    projectId && publicService
      ? describeCloudRunService(publicService, { projectId, region, execGcloud, timeoutMs })
      : Promise.resolve(null),
    projectId && workerService
      ? describeCloudRunService(workerService, { projectId, region, execGcloud, timeoutMs })
      : Promise.resolve(null),
  ]);

  const publicBaseUrl = explicitBaseUrl || (publicDesc?.ok ? publicDesc.url : null);
  assertNoCrossEnvName(target.targetEnv, '公開サービス URL', publicBaseUrl);

  const configuredPublicLiffId = publicDesc?.ok ? (publicDesc.envMap.get(names.liffIdEnvVar) ?? '').trim() : '';
  const configuredWorkerLiffId = workerDesc?.ok ? (workerDesc.envMap.get(names.liffIdEnvVar) ?? '').trim() : '';
  const localEnvLiffId = typeof env[names.liffIdEnvVar] === 'string' ? env[names.liffIdEnvVar].trim() : '';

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

  // 2. GET /liff/<tenantId> -> 200 (HTML + embedded LIFF ID)
  let embeddedLiffId = null;
  const liffPageLabel = `2. 公開 GET ${names.liffPath} (HTTP 200・LIFF ID 埋込)`;
  if (!publicBaseUrl) {
    results.push({
      id: 'liff_page',
      label: liffPageLabel,
      status: 'FAIL',
      reason: '公開サービス URL 未取得のため確認できませんでした。',
    });
  } else {
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        new URL(names.liffPath, `${publicBaseUrl}/`),
        { method: 'GET' },
        timeoutMs,
      );
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        results.push({
          id: 'liff_page',
          label: liffPageLabel,
          status: 'FAIL',
          reason: response.status === 404
            ? `HTTP 404 が返りました（公開サービスに ${names.liffIdEnvVar} が未設定の可能性があります）。`
            : `期待値 200 に対して HTTP ${response.status} が返りました。`,
        });
      } else {
        const contentType = response.headers?.get('content-type') ?? '';
        if (!contentType.toLowerCase().includes('text/html')) {
          void response.body?.cancel().catch(() => {});
          results.push({
            id: 'liff_page',
            label: liffPageLabel,
            status: 'FAIL',
            reason: `HTTP 200 でしたが Content-Type が HTML ではありません (${contentType || '未指定'})。`,
          });
        } else {
          const html = await response.text();
          const parsedLiffId = extractHtmlDataAttribute(html, 'data-liff-id');
          const parsedTenantId = extractHtmlDataAttribute(html, 'data-tenant-id');
          if (!parsedLiffId) {
            results.push({
              id: 'liff_page',
              label: liffPageLabel,
              status: 'FAIL',
              reason: 'HTML 応答に data-liff-id が埋め込まれていませんでした。',
            });
          } else if (!isValidLiffId(parsedLiffId)) {
            results.push({
              id: 'liff_page',
              label: liffPageLabel,
              status: 'FAIL',
              reason: 'HTML 応答の data-liff-id が不正な形式です。',
            });
          } else if (parsedTenantId && parsedTenantId !== tenantId) {
            results.push({
              id: 'liff_page',
              label: liffPageLabel,
              status: 'FAIL',
              reason: `HTML 応答の data-tenant-id (${parsedTenantId}) が対象店舗 (${tenantId}) と一致しません。`,
            });
          } else if (
            configuredPublicLiffId &&
            isValidLiffId(configuredPublicLiffId) &&
            parsedLiffId !== configuredPublicLiffId
          ) {
            results.push({
              id: 'liff_page',
              label: liffPageLabel,
              status: 'FAIL',
              reason: `HTML 埋込 LIFF ID (${parsedLiffId}) が公開サービス設定 (${configuredPublicLiffId}) と一致しません。`,
            });
          } else {
            embeddedLiffId = parsedLiffId;
            results.push({
              id: 'liff_page',
              label: liffPageLabel,
              status: 'PASS',
              reason: `HTTP 200（HTML 応答・LIFF ID 埋込確認済み: ${parsedLiffId}）`,
            });
          }
        }
      }
    } catch {
      results.push({
        id: 'liff_page',
        label: liffPageLabel,
        status: 'FAIL',
        reason: '通信エラーまたはタイムアウトが発生しました。',
      });
    }
  }

  // 3. Unauthenticated GET /api/liff/<tenantId>/me -> 401
  const liffMeLabel = `3. 公開 GET ${names.liffMePath} 無認証 (HTTP 401)`;
  if (!publicBaseUrl) {
    results.push({
      id: 'liff_me_unauth',
      label: liffMeLabel,
      status: 'FAIL',
      reason: '公開サービス URL 未取得のため確認できませんでした。',
    });
  } else {
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        new URL(names.liffMePath, `${publicBaseUrl}/`),
        { method: 'GET' },
        timeoutMs,
      );
      void response.body?.cancel().catch(() => {});
      results.push({
        id: 'liff_me_unauth',
        label: liffMeLabel,
        status: response.status === 401 ? 'PASS' : 'FAIL',
        reason: response.status === 401
          ? 'HTTP 401（無認証リクエストを正しく拒否）'
          : `期待値 401 に対して HTTP ${response.status} が返りました。`,
      });
    } catch {
      results.push({
        id: 'liff_me_unauth',
        label: liffMeLabel,
        status: 'FAIL',
        reason: '通信エラーまたはタイムアウトが発生しました。',
      });
    }
  }

  // Determine expected LIFF ID for rich menu URI check
  const expectedLiffId = [configuredPublicLiffId, configuredWorkerLiffId, embeddedLiffId, localEnvLiffId]
    .find((candidate) => isValidLiffId(candidate)) ?? null;

  // 4 & 5. LINE API checks using access token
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
  const richMenuLabel = '5. 既定リッチメニュー設定確認 (GET /v2/bot/user/all/richmenu)';

  if (!tokenResult.value) {
    results.push({
      id: 'token_info',
      label: '4. アクセストークン有効性 (GET /v2/bot/info)',
      status: 'FAIL',
      reason: `アクセストークン (${names.tokenEnvVar} / Secret Manager: ${names.tokenManagerName}) を取得できませんでした。`,
    });
    results.push({
      id: 'default_richmenu',
      label: richMenuLabel,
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

    // 5. GET /v2/bot/user/all/richmenu (+ GET /v2/bot/richmenu/<id> for URI / LIFF URL check)
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        `${normalizedLineApiBase}/v2/bot/user/all/richmenu`,
        { method: 'GET', headers: authHeaders },
        timeoutMs,
      );
      if (response.status === 404) {
        void response.body?.cancel().catch(() => {});
        results.push({
          id: 'default_richmenu',
          label: richMenuLabel,
          status: 'SKIP',
          reason: '警告: 既定のリッチメニューが未設定です (HTTP 404)。任意導入のため、既存リッチメニューや URL 導線を使う場合はこのままで問題ありません。',
        });
      } else if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        results.push({
          id: 'default_richmenu',
          label: richMenuLabel,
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
        const richMenuId = typeof data?.richMenuId === 'string' ? data.richMenuId.trim() : '';
        if (!richMenuId || /[\s/]/.test(richMenuId)) {
          results.push({
            id: 'default_richmenu',
            label: richMenuLabel,
            status: 'FAIL',
            reason: '応答に有効な richMenuId が含まれていませんでした。',
          });
        } else {
          const detailResponse = await fetchWithTimeout(
            fetchImpl,
            `${normalizedLineApiBase}/v2/bot/richmenu/${encodeURIComponent(richMenuId)}`,
            { method: 'GET', headers: authHeaders },
            timeoutMs,
          );
          if (detailResponse.status !== 200) {
            void detailResponse.body?.cancel().catch(() => {});
            results.push({
              id: 'default_richmenu',
              label: richMenuLabel,
              status: 'FAIL',
              reason: `既定リッチメニュー (${richMenuId}) の詳細取得に失敗しました (HTTP ${detailResponse.status})。`,
            });
          } else {
            let menu = null;
            try {
              menu = await detailResponse.json();
            } catch {
              menu = null;
            }
            const areas = Array.isArray(menu?.areas) ? menu.areas : [];
            if (areas.length === 0) {
              results.push({
                id: 'default_richmenu',
                label: richMenuLabel,
                status: 'FAIL',
                reason: `既定リッチメニュー (${richMenuId}) に areas が定義されていません。`,
              });
            } else {
              const isManaged = menu?.name === `refill-ai:${tenantId}`;
              const uriAreas = areas.filter((area) => area?.action?.type === 'uri');
              const uriLiffIds = uriAreas
                .map((area) => extractLiffIdFromUri(area?.action?.uri))
                .filter((id) => id !== null);

              if (isManaged) {
                if (uriAreas.length !== areas.length) {
                  results.push({
                    id: 'default_richmenu',
                    label: richMenuLabel,
                    status: 'FAIL',
                    reason: `既定リッチメニュー (${richMenuId}) に type: 'uri' 以外のアクションが含まれています。setup-richmenu.mjs で LIFF 版へ更新してください。`,
                  });
                } else if (uriLiffIds.length !== areas.length) {
                  results.push({
                    id: 'default_richmenu',
                    label: richMenuLabel,
                    status: 'FAIL',
                    reason: `既定リッチメニュー (${richMenuId}) の URI が LIFF URL (${LIFF_BASE_ORIGIN}/...) ではありません。`,
                  });
                } else if (expectedLiffId && uriLiffIds.some((id) => id !== expectedLiffId)) {
                  results.push({
                    id: 'default_richmenu',
                    label: richMenuLabel,
                    status: 'FAIL',
                    reason: `既定リッチメニュー (${richMenuId}) の LIFF URL が設定済み LIFF ID (${expectedLiffId}) と一致しません。`,
                  });
                } else {
                  results.push({
                    id: 'default_richmenu',
                    label: richMenuLabel,
                    status: 'PASS',
                    reason: `設定済み・URI 型 LIFF URL 確認済み (${richMenuId}, ${areas.length} エリア)`,
                  });
                }
              } else if (uriLiffIds.length === 0) {
                results.push({
                  id: 'default_richmenu',
                  label: richMenuLabel,
                  status: 'FAIL',
                  reason: uriAreas.length > 0
                    ? `既定リッチメニュー (${richMenuId}) に LIFF URL (${LIFF_BASE_ORIGIN}/...) を指す URI アクションがありません。`
                    : `既定リッチメニュー (${richMenuId}) に type: 'uri' の LIFF アクションがありません（旧メッセージ／ポストバック型の可能性があります）。`,
                });
              } else if (expectedLiffId && !uriLiffIds.includes(expectedLiffId)) {
                results.push({
                  id: 'default_richmenu',
                  label: richMenuLabel,
                  status: 'FAIL',
                  reason: `既定リッチメニュー (${richMenuId}) の LIFF URL が設定済み LIFF ID (${expectedLiffId}) と一致しません。`,
                });
              } else {
                results.push({
                  id: 'default_richmenu',
                  label: richMenuLabel,
                  status: 'PASS',
                  reason: `設定済み・URI 型 LIFF URL 確認済み (${richMenuId}, ${areas.length} エリア)`,
                });
              }
            }
          }
        }
      }
    } catch {
      results.push({
        id: 'default_richmenu',
        label: richMenuLabel,
        status: 'FAIL',
        reason: 'LINE API への通信エラーまたはタイムアウトが発生しました。',
      });
    }
  }

  // 6. Public & worker LINE_TENANT_LIFF_ID_<ID>
  results.push(
    evaluateLiffIdConfig(names, {
      env,
      projectId,
      publicService,
      workerService,
      publicDesc,
      workerDesc,
    }),
  );

  // 7. Public & worker LINE_TENANT_STAFF_USER_IDS_<ID>
  results.push(
    evaluateStaffIdsConfig(names, {
      env,
      projectId,
      publicService,
      workerService,
      publicDesc,
      workerDesc,
      sensitiveValues,
    }),
  );

  const hasFailures = results.some((item) => item.status === 'FAIL');

  return {
    tenantId,
    targetEnv: target.targetEnv,
    publicBaseUrl,
    liffUrl: expectedLiffId ? `${LIFF_BASE_ORIGIN}/${expectedLiffId}` : null,
    liffEndpointUrl: publicBaseUrl ? `${publicBaseUrl}${names.liffPath}` : null,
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
