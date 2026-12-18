#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readFile as fsReadFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VALID_TARGET_ENVS = ['staging', 'prod'];
export const TENANT_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}(?![\s\S])/;
export const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,29}(?![\s\S])/;
export const DEFAULT_REGION = 'asia-northeast1';
export const MAX_MENU_NAME_LENGTH = 40;
export const MIN_MENU_DURATION_MINUTES = 15;
export const MAX_MENU_DURATION_MINUTES = 480;
export const MAX_AMOUNT_YEN = 1_000_000;
export const MAX_INITIAL_MENU_IMPORT_COUNT = 500;
export const ALLOWED_MENU_KEYS = new Set(['name', 'durationMinutes', 'priceYen']);

const DEFAULT_GCLOUD_TIMEOUT_MS = 10_000;
const PROD_NAME_TOKEN_PATTERN = /(^|[-_./:])(prod|production)($|[-_./:])/i;
const STAGING_NAME_TOKEN_PATTERN = /(^|[-_./:])(staging|stg|smoke)($|[-_./:])/i;
const FORBIDDEN_OVERWRITE_FLAGS = new Set(['--force', '-f', '--overwrite']);

export function isValidTenantId(tenantId) {
  return typeof tenantId === 'string' && TENANT_ID_PATTERN.test(tenantId);
}

export function formatUsage() {
  return [
    '使い方:',
    '  npm run menu:import -- --env <staging|prod> --store <店舗ID> --file <JSONパス> [--project <ID>] [--yes]',
    '  node scripts/import-menus.mjs --env <staging|prod> --store <店舗ID> --file <JSONパス> [--project <ID>] [--yes]',
    '  node scripts/import-menus.mjs -h | --help',
    '',
    '説明:',
    '  メニューが 0 件の店舗に対して、JSON ファイルから初回メニューを一括登録します（初回専用）。',
    '  すでにメニューが 1 件以上ある店舗では登録せず終了します（--force 等の強制上書きはありません）。',
    '  全件を事前検証し、1 件でも不正があれば 1 件も登録せず終了します。',
    '',
    '必須オプション:',
    '  --env <staging|prod>  対象環境（staging または prod を明示指定）',
    '  --store <店舗ID>      対象店舗 ID（小文字英字で始まる 48 文字以内の英小文字・数字・ハイフン）',
    '  --file <パス>         メニュー定義 JSON 配列ファイルのパス',
    '',
    '任意オプション:',
    '  --project <ID>        GCP プロジェクト ID（環境変数より優先）',
    '  --yes                 登録前の確認プロンプトを省略して実行',
    '  -h, --help            このヘルプを表示',
    '',
    '環境変数:',
    '  --env staging 時:     STAGING_GCP_PROJECT_ID（未設定時は GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT）',
    '  --env prod 時:        PROD_GCP_PROJECT_ID（未設定時は GCP_PROJECT_ID / GOOGLE_CLOUD_PROJECT）',
    '                        ※ 別環境の環境変数が残っている場合は明示指定が必須です',
    '',
    '入力 JSON 形式（配列）:',
    '  [',
    '    { "name": "まつげパーマ", "durationMinutes": 60, "priceYen": 6600 },',
    '    { "name": "眉 Wax", "durationMinutes": 30 }',
    '  ]',
    '  - name            必須。前後空白を除いて 1〜40 文字（ファイル内重複不可）',
    '  - durationMinutes 必須。15〜480 の整数',
    '  - priceYen        任意。0〜1,000,000 の整数（省略時は単価なし）',
    '  - 上記以外のキー  登録時は無視し、警告を表示します（例: needs_review, source_text）',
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

export function resolveProjectId({ targetEnv, projectId: cliProject, env = process.env } = {}) {
  if (!VALID_TARGET_ENVS.includes(targetEnv)) {
    throw new Error(`--env には staging または prod のみ指定できます（指定値: ${targetEnv ?? ''}）。`);
  }

  const trimmedCliProject = typeof cliProject === 'string' ? cliProject.trim() : '';
  const stagingProject = (env.STAGING_GCP_PROJECT_ID ?? '').trim();
  const prodProject = (env.PROD_GCP_PROJECT_ID ?? '').trim();
  const fallbackProject = (env.GCP_PROJECT_ID ?? env.GOOGLE_CLOUD_PROJECT ?? '').trim();

  const hasProdEnvVars = Boolean(
    prodProject ||
      (env.PROD_CLOUD_RUN_SERVICE ?? '').trim() ||
      (env.PROD_WORKER_SERVICE ?? '').trim() ||
      (env.PROD_BASE_URL ?? '').trim(),
  );
  const hasStagingEnvVars = Boolean(
    stagingProject ||
      (env.STAGING_CLOUD_RUN_SERVICE ?? '').trim() ||
      (env.STAGING_WORKER_SERVICE ?? '').trim() ||
      (env.STAGING_BASE_URL ?? '').trim(),
  );

  let resolvedProjectId = '';
  if (targetEnv === 'staging') {
    if (!trimmedCliProject && !stagingProject && hasProdEnvVars) {
      throw new Error(
        '誤爆防止: prod 用の環境変数が残っている状態で --env staging のプロジェクトを推測できません。STAGING_GCP_PROJECT_ID または --project を明示指定してください。',
      );
    }
    resolvedProjectId = trimmedCliProject || stagingProject || fallbackProject;
    if (!resolvedProjectId) {
      throw new Error(
        'staging 環境の GCP プロジェクト ID が未設定です。環境変数 STAGING_GCP_PROJECT_ID（または GCP_PROJECT_ID）を設定するか、--project <ID> を指定してください。',
      );
    }
  } else {
    if (!trimmedCliProject && !prodProject && hasStagingEnvVars) {
      throw new Error(
        '誤爆防止: staging 用の環境変数が残っている状態で --env prod のプロジェクトを推測できません。PROD_GCP_PROJECT_ID または --project を明示指定してください。',
      );
    }
    resolvedProjectId = trimmedCliProject || prodProject || fallbackProject;
    if (!resolvedProjectId) {
      throw new Error(
        'prod 環境の GCP プロジェクト ID が未設定です。環境変数 PROD_GCP_PROJECT_ID（または GCP_PROJECT_ID）を設定するか、--project <ID> を指定してください。',
      );
    }
  }

  assertNoCrossEnvName(targetEnv, 'GCP プロジェクト ID', resolvedProjectId);
  if (!PROJECT_ID_PATTERN.test(resolvedProjectId)) {
    throw new Error(`GCP プロジェクト ID の形式が不正です: ${resolvedProjectId}`);
  }

  return resolvedProjectId;
}

function isForbiddenOverwriteFlag(arg) {
  if (FORBIDDEN_OVERWRITE_FLAGS.has(arg)) return true;
  for (const flag of FORBIDDEN_OVERWRITE_FLAGS) {
    if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) return true;
  }
  return false;
}

const VALUE_FLAGS = new Map([
  ['--env', 'env'],
  ['--store', 'store'],
  ['--file', 'file'],
  ['--project', 'project'],
]);

export function parseCliArgs(argv, { env = process.env } = {}) {
  if (!Array.isArray(argv)) {
    throw new Error('コマンド引数が不正です。');
  }

  let help = false;
  let yes = false;
  const options = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (isForbiddenOverwriteFlag(arg)) {
      throw new Error(
        `${arg} のような上書きオプションはサポートしていません（初回専用です）。追加・修正は管理画面から行ってください。`,
      );
    }
    if (arg === '--yes') {
      yes = true;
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
    if (arg.startsWith('-')) {
      throw new Error(`不明なオプションです: ${arg}`);
    }
    throw new Error(`不明な引数です: ${arg}`);
  }

  if (help) {
    return {
      help: true,
      env: '',
      projectId: '',
      store: '',
      file: '',
      yes: false,
    };
  }

  const targetEnv = typeof options.env === 'string' ? options.env.trim() : '';
  if (!targetEnv) {
    throw new Error('--env を必須指定してください（staging または prod）。');
  }
  if (!VALID_TARGET_ENVS.includes(targetEnv)) {
    throw new Error(`--env には staging または prod のみ指定できます（指定値: ${targetEnv}）。`);
  }

  const store = typeof options.store === 'string' ? options.store.trim() : '';
  if (!store) {
    throw new Error('--store で店舗 ID を指定してください。');
  }
  if (!isValidTenantId(store)) {
    throw new Error(
      `--store の店舗 ID が不正です（指定値: ${store}）。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフンを指定してください。`,
    );
  }

  const file = typeof options.file === 'string' ? options.file.trim() : '';
  if (!file) {
    throw new Error('--file でメニュー定義 JSON ファイルのパスを指定してください。');
  }

  const projectId = resolveProjectId({
    targetEnv,
    projectId: options.project,
    env,
  });

  return {
    help: false,
    env: targetEnv,
    projectId,
    store,
    file,
    yes,
  };
}

export function validateMenusData(rawData) {
  const errors = [];
  const warnings = [];
  const menus = [];

  if (!Array.isArray(rawData)) {
    errors.push({
      row: null,
      reason: 'JSON のトップレベルはメニューオブジェクトの配列である必要があります。',
    });
    return { ok: false, menus: [], errors, warnings };
  }

  if (rawData.length === 0) {
    errors.push({
      row: null,
      reason: 'メニュー配列が空です。1 件以上のメニューを指定してください。',
    });
    return { ok: false, menus: [], errors, warnings };
  }

  if (rawData.length > MAX_INITIAL_MENU_IMPORT_COUNT) {
    errors.push({
      row: null,
      reason: `一度に登録できるメニュー数は最大 ${MAX_INITIAL_MENU_IMPORT_COUNT} 件です（指定件数: ${rawData.length} 件）。`,
    });
    return { ok: false, menus: [], errors, warnings };
  }

  const firstRowByName = new Map();

  for (let i = 0; i < rawData.length; i += 1) {
    const row = i + 1;
    const item = rawData[i];

    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      errors.push({
        row,
        reason: '各要素はオブジェクトである必要があります。',
      });
      continue;
    }

    let rowHasError = false;

    // 1. name
    let trimmedName = '';
    if (typeof item.name !== 'string') {
      errors.push({
        row,
        reason: `name は必須の文字列です（1〜${MAX_MENU_NAME_LENGTH} 文字）。`,
      });
      rowHasError = true;
    } else {
      trimmedName = item.name.trim();
      if (trimmedName.length < 1 || trimmedName.length > MAX_MENU_NAME_LENGTH) {
        errors.push({
          row,
          reason: `name は前後の空白を除いて 1〜${MAX_MENU_NAME_LENGTH} 文字で指定してください（現在: ${trimmedName.length} 文字）。`,
        });
        rowHasError = true;
      } else if (firstRowByName.has(trimmedName)) {
        const firstRow = firstRowByName.get(trimmedName);
        errors.push({
          row,
          reason: `メニュー名「${trimmedName}」が ${firstRow} 行目と重複しています。`,
        });
        rowHasError = true;
      } else {
        firstRowByName.set(trimmedName, row);
      }
    }

    // 2. durationMinutes
    const hasDuration = Object.prototype.hasOwnProperty.call(item, 'durationMinutes') &&
      item.durationMinutes !== undefined;
    if (!hasDuration) {
      errors.push({
        row,
        reason: `durationMinutes は必須です（${MIN_MENU_DURATION_MINUTES}〜${MAX_MENU_DURATION_MINUTES} の整数）。`,
      });
      rowHasError = true;
    } else if (
      typeof item.durationMinutes !== 'number' ||
      !Number.isInteger(item.durationMinutes) ||
      item.durationMinutes < MIN_MENU_DURATION_MINUTES ||
      item.durationMinutes > MAX_MENU_DURATION_MINUTES
    ) {
      errors.push({
        row,
        reason: `durationMinutes は ${MIN_MENU_DURATION_MINUTES}〜${MAX_MENU_DURATION_MINUTES} の整数で指定してください。`,
      });
      rowHasError = true;
    }

    // 3. priceYen (optional)
    const hasPriceKey = Object.prototype.hasOwnProperty.call(item, 'priceYen') &&
      item.priceYen !== undefined;
    let validatedPriceYen;
    if (hasPriceKey) {
      if (
        typeof item.priceYen !== 'number' ||
        !Number.isInteger(item.priceYen) ||
        item.priceYen < 0 ||
        item.priceYen > MAX_AMOUNT_YEN
      ) {
        errors.push({
          row,
          reason: `priceYen は 0〜${MAX_AMOUNT_YEN.toLocaleString('en-US')} の整数で指定してください（単価なしの場合はキーを省略してください）。`,
        });
        rowHasError = true;
      } else {
        validatedPriceYen = item.priceYen;
      }
    }

    // 4. Unknown keys -> ignore with warning
    const unknownKeys = Object.keys(item).filter((key) => !ALLOWED_MENU_KEYS.has(key));
    if (unknownKeys.length > 0) {
      warnings.push({
        row,
        keys: unknownKeys,
        message: `${row} 行目: 未知のキーを無視しました（${unknownKeys.join(', ')}）`,
      });
    }

    if (!rowHasError) {
      menus.push({
        name: trimmedName,
        durationMinutes: item.durationMinutes,
        active: true,
        ...(validatedPriceYen !== undefined && { priceYen: validatedPriceYen }),
      });
    }
  }

  return {
    ok: errors.length === 0,
    menus: errors.length === 0 ? menus : [],
    errors,
    warnings,
  };
}

export async function loadAndValidateMenusFile(
  filePath,
  { readFile = (path) => fsReadFile(path, 'utf8') } = {},
) {
  let rawText;
  try {
    rawText = await readFile(filePath);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    const detail = code || (error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      menus: [],
      warnings: [],
      errors: [
        {
          row: null,
          reason: `ファイルを読み込めませんでした（${filePath}: ${detail}）。`,
        },
      ],
    };
  }

  let parsed;
  try {
    const normalized = typeof rawText === 'string' && rawText.charCodeAt(0) === 0xfeff
      ? rawText.slice(1)
      : String(rawText);
    parsed = JSON.parse(normalized);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      menus: [],
      warnings: [],
      errors: [
        {
          row: null,
          reason: `JSON の解析に失敗しました（${filePath}: ${detail}）。`,
        },
      ],
    };
  }

  return validateMenusData(parsed);
}

export function formatValidationErrors(errors) {
  const lines = ['エラー: 入力 JSON に不正な項目があるため、1 件も登録せずに終了します。'];
  for (const err of errors) {
    if (err.row === null || err.row === undefined) {
      lines.push(`  - ${err.reason}`);
    } else {
      lines.push(`  - ${err.row} 行目: ${err.reason}`);
    }
  }
  return lines.join('\n');
}

export function formatImportPreview({
  env,
  projectId,
  store,
  existingCount = 0,
  menus,
  warnings = [],
}) {
  const lines = [
    '=== 初回メニュー一括登録の確認 ===',
    `環境: ${env}（GCP プロジェクト: ${projectId}）`,
    `店舗 ID: ${store}`,
    `現在の登録メニュー件数: ${existingCount}件`,
    `登録予定件数: ${menus.length}件`,
    '',
    '登録予定のメニュー一覧:',
  ];

  menus.forEach((menu, index) => {
    const priceLabel = menu.priceYen === undefined
      ? '単価なし'
      : `${menu.priceYen.toLocaleString('en-US')}円`;
    lines.push(`  ${index + 1}. ${menu.name} / ${menu.durationMinutes}分 / ${priceLabel}`);
  });

  if (warnings.length > 0) {
    lines.push('');
    lines.push('警告（未知のキーは登録データから除外されます）:');
    for (const warning of warnings) {
      lines.push(`  - ${warning.message}`);
    }
  }

  return lines.join('\n');
}

export function formatAlreadyHasMenusError(store, count) {
  return `エラー: 初回専用です。追加・修正は管理画面から行ってください（対象店舗: ${store} / 現在の登録メニュー: ${count}件）。`;
}

async function defaultExecGcloud(args, { timeoutMs = DEFAULT_GCLOUD_TIMEOUT_MS } = {}) {
  const { stdout } = await execFileAsync('gcloud', args, {
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

function isGcloudNotFoundError(error) {
  const combined = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
  return /not[_\s-]?found|was not found|does not exist/i.test(combined);
}

function resolvePublicServiceName(targetEnv, env = process.env) {
  if (targetEnv === 'prod') {
    return (env.PROD_CLOUD_RUN_SERVICE ?? '').trim();
  }
  return (env.STAGING_CLOUD_RUN_SERVICE ?? env.PUBLIC_CLOUD_RUN_SERVICE ?? '').trim();
}

export function createDefaultTenantExistenceChecker({
  firestore,
  store,
  projectId,
  targetEnv,
  env = process.env,
  execGcloud = defaultExecGcloud,
} = {}) {
  return async function checkTenantExists(tenantId) {
    // 1. Firestore check: explicit tenants/{tenantId} doc or any subcollection under tenants/{tenantId}
    if (firestore && typeof firestore.doc === 'function') {
      const snapshot = await firestore.doc(`tenants/${tenantId}`).get();
      if (snapshot && (snapshot.exists === true || snapshot.data?.() !== undefined)) {
        return true;
      }
    }
    if (store && typeof store.listTenantIds === 'function') {
      const tenantIds = await store.listTenantIds();
      if (tenantIds.includes(tenantId)) {
        return true;
      }
    }

    // 2. Brand-new stores onboarded via scripts/onboard-tenant.sh do not yet have Firestore documents,
    //    but always have Secret Manager secret line-tenant-access-token-<tenantId> (or line-channel-access-token).
    const secretName = tenantId === 'default'
      ? 'line-channel-access-token'
      : `line-tenant-access-token-${tenantId}`;
    let secretCheckError = null;
    try {
      await execGcloud([
        'secrets',
        'describe',
        secretName,
        `--project=${projectId}`,
        '--format=value(name)',
      ]);
      return true;
    } catch (error) {
      if (!isGcloudNotFoundError(error)) {
        secretCheckError = error instanceof Error ? error.message : String(error);
      }
    }

    // 3. Fallback: if public Cloud Run service is configured in env, check LINE_TENANT_LIFF_ID_<UPPER>
    const serviceName = resolvePublicServiceName(targetEnv, env);
    const region = (env.GCP_REGION ?? DEFAULT_REGION).trim() || DEFAULT_REGION;
    if (serviceName) {
      const liffEnvKey = tenantId === 'default'
        ? 'LINE_LIFF_ID'
        : `LINE_TENANT_LIFF_ID_${tenantId.toUpperCase().replaceAll('-', '_')}`;
      try {
        const stdout = await execGcloud([
          'run',
          'services',
          'describe',
          serviceName,
          `--project=${projectId}`,
          `--region=${region}`,
          '--format=json',
        ]);
        const parsed = JSON.parse(stdout);
        const containers = parsed?.spec?.template?.spec?.containers;
        const envEntries = Array.isArray(containers) && Array.isArray(containers[0]?.env)
          ? containers[0].env
          : [];
        if (
          envEntries.some(
            (entry) =>
              entry &&
              entry.name === liffEnvKey &&
              typeof entry.value === 'string' &&
              entry.value.trim().length > 0,
          )
        ) {
          return true;
        }
        return false;
      } catch {
        // Fall through to report secretCheckError if present, or false if Secret Manager confirmed NOT_FOUND.
      }
    }

    if (secretCheckError) {
      throw new Error(
        `店舗 ID の存在確認に失敗しました（Firestore 未登録・GCP 参照エラー）。gcloud auth login および対象プロジェクト (${projectId}) への権限を確認してください。`,
      );
    }

    return false;
  };
}

export async function createDefaultImportContext({
  projectId,
  targetEnv,
  env = process.env,
  execGcloud = defaultExecGcloud,
}) {
  const [{ Firestore }, adapterModule] = await Promise.all([
    import('@google-cloud/firestore'),
    import('../dist/data/firestore-adapter.js').catch((error) => {
      if (error && (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND')) {
        throw new Error('dist/ が未ビルドです。先に `npm run build` を実行してください。');
      }
      throw error;
    }),
  ]);

  const firestore = new Firestore({ projectId });
  const store = adapterModule.createFirestoreAdapter(firestore);
  const checkTenantExists = createDefaultTenantExistenceChecker({
    firestore,
    store,
    projectId,
    targetEnv,
    env,
    execGcloud,
  });

  return {
    store,
    checkTenantExists,
    async close() {
      if (typeof firestore.terminate === 'function') {
        await firestore.terminate();
      }
    },
  };
}

async function defaultPromptConfirm(question) {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export async function runCli(
  argv,
  {
    env = process.env,
    readFile = (path) => fsReadFile(path, 'utf8'),
    createContext = createDefaultImportContext,
    promptConfirm = defaultPromptConfirm,
    stdout = (line) => process.stdout.write(`${line}\n`),
    stderr = (line) => process.stderr.write(`${line}\n`),
  } = {},
) {
  let parsed;
  try {
    parsed = parseCliArgs(argv, { env });
  } catch (error) {
    stderr(`エラー: ${error instanceof Error ? error.message : String(error)}`);
    stderr('');
    stderr(formatUsage());
    return 1;
  }

  if (parsed.help) {
    stdout(formatUsage());
    return 0;
  }

  const validation = await loadAndValidateMenusFile(parsed.file, { readFile });
  if (!validation.ok) {
    stderr(formatValidationErrors(validation.errors));
    return 1;
  }

  let context;
  try {
    context = await createContext({
      projectId: parsed.projectId,
      targetEnv: parsed.env,
      env,
    });

    let tenantExistsConfirmed = false;
    if (typeof context.checkTenantExists === 'function') {
      tenantExistsConfirmed = Boolean(await context.checkTenantExists(parsed.store));
      if (!tenantExistsConfirmed) {
        stderr(
          `エラー: 店舗 ID「${parsed.store}」は対象環境（${parsed.env} / ${parsed.projectId}）に存在しません。先に店舗登録（scripts/onboard-tenant.sh）を行ってください。`,
        );
        return 1;
      }
    } else if (typeof context.store.listTenantIds === 'function') {
      const tenantIds = await context.store.listTenantIds();
      tenantExistsConfirmed = tenantIds.includes(parsed.store);
      if (!tenantExistsConfirmed) {
        stderr(
          `エラー: 店舗 ID「${parsed.store}」は対象環境（${parsed.env} / ${parsed.projectId}）に存在しません。`,
        );
        return 1;
      }
    }

    const existingMenus = await context.store.listMenus(parsed.store);
    if (existingMenus.length > 0) {
      stderr(formatAlreadyHasMenusError(parsed.store, existingMenus.length));
      return 1;
    }

    stdout(
      formatImportPreview({
        env: parsed.env,
        projectId: parsed.projectId,
        store: parsed.store,
        existingCount: existingMenus.length,
        menus: validation.menus,
        warnings: validation.warnings,
      }),
    );

    if (!parsed.yes) {
      const answer = await promptConfirm(
        `\n以上の ${validation.menus.length} 件を登録しますか？ [y/N]: `,
      );
      if (String(answer ?? '').trim().toLowerCase() !== 'y') {
        stdout('キャンセルしました。メニューは登録されていません。');
        return 0;
      }
    }

    const created = await context.store.importInitialMenus(
      parsed.store,
      validation.menus,
      tenantExistsConfirmed ? { tenantExists: () => true } : undefined,
    );

    stdout(
      `完了: ${created.length} 件のメニューを登録しました（環境: ${parsed.env} / プロジェクト: ${parsed.projectId} / 店舗 ID: ${parsed.store}）。`,
    );
    return 0;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'menus_already_exist') {
      const count = typeof error.existingCount === 'number' ? error.existingCount : '1 件以上';
      stderr(formatAlreadyHasMenusError(parsed.store, count));
      return 1;
    }
    if (code === 'tenant_not_found') {
      stderr(
        `エラー: 店舗 ID「${parsed.store}」は対象環境（${parsed.env} / ${parsed.projectId}）に存在しません。`,
      );
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    stderr(`エラー: メニューの一括登録に失敗しました（${message}）。`);
    return 1;
  } finally {
    if (context && typeof context.close === 'function') {
      await context.close().catch(() => {});
    }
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
