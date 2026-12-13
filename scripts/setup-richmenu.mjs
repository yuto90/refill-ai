#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { renderRichMenuPng, validateRichMenuImage } from './richmenu/image.mjs';
import {
  buildRichMenuAreas,
  CHAT_BAR_TEXT,
  DEFAULT_HEIGHT,
  DEFAULT_THEME_COLOR,
  DEFAULT_WIDTH,
  isValidLiffId,
  LIFF_ID_PATTERN,
} from './richmenu/template.mjs';

export { isValidLiffId, LIFF_ID_PATTERN };

export const TENANT_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}(?![\s\S])/;
export const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}(?![\s\S])/;
export const MANAGED_NAME_PREFIX = 'refill-ai:';
export const DEFAULT_API_BASE_URL = 'https://api.line.me';
export const DEFAULT_DATA_BASE_URL = 'https://api-data.line.me';
const MAX_STORE_NAME_LENGTH = 60;

export function isValidTenantId(tenantId) {
  return typeof tenantId === 'string' && TENANT_ID_PATTERN.test(tenantId);
}

export function isValidHexColor(color) {
  return typeof color === 'string' && HEX_COLOR_PATTERN.test(color);
}

export function resolveTokenEnvVarName(tenantId) {
  if (!isValidTenantId(tenantId)) {
    throw new Error('店舗 ID が不正です。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフンを指定してください。');
  }
  return tenantId === 'default'
    ? 'LINE_CHANNEL_ACCESS_TOKEN'
    : 'LINE_TENANT_ACCESS_TOKEN_' + tenantId.toUpperCase().replaceAll('-', '_');
}

export function resolveAccessToken(tenantId, env = process.env) {
  const envVarName = resolveTokenEnvVarName(tenantId);
  const raw = env[envVarName];
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`アクセストークンが未設定です。環境変数 ${envVarName} を設定してください。`);
  }
  return { envVarName, token: raw.trim() };
}

export function resolveLiffIdEnvVarName(tenantId) {
  if (!isValidTenantId(tenantId)) {
    throw new Error('店舗 ID が不正です。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフンを指定してください。');
  }
  return tenantId === 'default'
    ? 'LINE_LIFF_ID'
    : 'LINE_TENANT_LIFF_ID_' + tenantId.toUpperCase().replaceAll('-', '_');
}

export function resolveLiffId(tenantId, { liffId, env = process.env } = {}) {
  const envVarName = resolveLiffIdEnvVarName(tenantId);
  if (liffId !== undefined) {
    if (!isValidLiffId(liffId)) {
      throw new Error('--liff-id の形式が不正です。数字-英数字（例: 2000000000-AbCdEfGh）の形式で指定してください。');
    }
    return { envVarName, liffId, source: 'cli' };
  }
  const raw = env[envVarName];
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`LIFF ID が未設定です。--liff-id <LIFF_ID> を指定するか、環境変数 ${envVarName} を設定してください。`);
  }
  if (!isValidLiffId(raw)) {
    throw new Error(`環境変数 ${envVarName} の LIFF ID 形式が不正です。数字-英数字（例: 2000000000-AbCdEfGh）の形式で指定してください。`);
  }
  return { envVarName, liffId: raw, source: 'env' };
}

export function managedRichMenuName(tenantId) {
  if (!isValidTenantId(tenantId)) {
    throw new Error('店舗 ID が不正です。');
  }
  return `${MANAGED_NAME_PREFIX}${tenantId}`;
}

export function buildRichMenuDefinition({
  tenantId,
  liffId,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
}) {
  if (!isValidTenantId(tenantId)) {
    throw new Error('店舗 ID が不正です。');
  }
  if (!isValidLiffId(liffId)) {
    throw new Error('LIFF ID の形式が不正です。数字-英数字（例: 2000000000-AbCdEfGh）の形式で指定してください。');
  }
  const areas = buildRichMenuAreas({ liffId, width, height });

  return {
    size: { width, height },
    selected: true,
    name: managedRichMenuName(tenantId),
    chatBarText: CHAT_BAR_TEXT,
    areas,
  };
}

export function formatUsage() {
  return [
    '使い方:',
    "  node scripts/setup-richmenu.mjs --tenant <店舗ID> [--liff-id <LIFF_ID>] [--store-name '<表示名>'] [--color '#RRGGBB'] [--image <PNG/JPEG パス>] [--dry-run] [--out <PNG 出力パス>]",
    '',
    '概要:',
    '  全面 1 エリア（1 ボタン構成：「キャンセル待ち」→ https://liff.line.me/<LIFF_ID>?tab=register）のリッチメニューを登録し、全ユーザーの既定に設定します。',
    '',
    'オプション:',
    '  --tenant <店舗ID>       必須。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフン（default 可）',
    '  --liff-id <LIFF_ID>     任意。LINE LIFF ID（例: 2000000000-AbCdEfGh）。未指定時は対応する環境変数から解決',
    '  --store-name <表示名>   任意。自動生成画像の上部に表示する店舗名',
    `  --color <#RRGGBB>       任意。自動生成画像のテーマ色（既定: ${DEFAULT_THEME_COLOR}）`,
    '  --image <パス>          任意。差し替え用 PNG/JPEG 画像（指定時は自動生成を行わず検証して使用）',
    '  --dry-run               任意。LINE API を呼ばず画像生成・検証と登録内容のみ表示（LIFF ID の指定または環境変数設定は必要）',
    '  --out <パス>            任意。生成（または検証済み）画像の保存先パス',
    '  -h, --help              ヘルプを表示',
    '',
    '環境変数:',
    '  アクセストークン (default 店舗):      LINE_CHANNEL_ACCESS_TOKEN',
    '  アクセストークン (その他店舗 <id>):   LINE_TENANT_ACCESS_TOKEN_<IDの大文字・ハイフンはアンダースコア>',
    '  LIFF ID (default 店舗):               LINE_LIFF_ID',
    '  LIFF ID (その他店舗 <id>):            LINE_TENANT_LIFF_ID_<IDの大文字・ハイフンはアンダースコア>',
  ].join('\n');
}

function hasForbiddenTokenFlag(argv) {
  return argv.some((arg) =>
    arg === '--token' ||
    arg.startsWith('--token=') ||
    arg === '--access-token' ||
    arg.startsWith('--access-token=') ||
    arg === '-t',
  );
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error('コマンド引数が不正です。');
  }
  if (hasForbiddenTokenFlag(argv)) {
    throw new Error('アクセストークンはコマンド引数で指定できません。対応する環境変数で設定してください。');
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        tenant: { type: 'string' },
        'liff-id': { type: 'string' },
        'store-name': { type: 'string' },
        color: { type: 'string' },
        image: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        out: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new Error(`引数の指定が不正です: ${error instanceof Error ? error.message : 'unknown error'}`);
  }

  const { values } = parsed;
  if (values.help) {
    return { help: true };
  }

  if (!values.tenant) {
    throw new Error('--tenant <店舗ID> は必須です。');
  }
  if (!isValidTenantId(values.tenant)) {
    throw new Error('--tenant は小文字英字で始まる 48 文字以内の英小文字・数字・ハイフン（または default）を指定してください。');
  }

  if (values['liff-id'] !== undefined && !isValidLiffId(values['liff-id'])) {
    throw new Error('--liff-id の形式が不正です。数字-英数字（例: 2000000000-AbCdEfGh）の形式で指定してください。');
  }

  const color = values.color ?? DEFAULT_THEME_COLOR;
  if (!isValidHexColor(color)) {
    throw new Error('--color は #RRGGBB 形式で指定してください。');
  }

  let storeName;
  if (values['store-name'] !== undefined) {
    const trimmed = values['store-name'].trim();
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw new Error('--store-name に制御文字は使用できません。');
    }
    if ([...trimmed].length > MAX_STORE_NAME_LENGTH) {
      throw new Error(`--store-name は ${MAX_STORE_NAME_LENGTH} 文字以内で指定してください。`);
    }
    if (trimmed.length > 0) {
      storeName = trimmed;
    }
  }

  if (values.image !== undefined && !values.image.trim()) {
    throw new Error('--image には有効なファイルパスを指定してください。');
  }
  if (values.out !== undefined && !values.out.trim()) {
    throw new Error('--out には有効な出力ファイルパスを指定してください。');
  }

  return {
    help: false,
    tenantId: values.tenant,
    liffId: values['liff-id'],
    storeName,
    color: color.toUpperCase(),
    imagePath: values.image?.trim(),
    dryRun: Boolean(values['dry-run']),
    outPath: values.out?.trim(),
  };
}

export class LineRichMenuApiError extends Error {
  constructor(operation, kind, status = null) {
    const suffix = status !== null ? ` (HTTP ${status})` : '';
    const detail =
      kind === 'timeout'
        ? 'がタイムアウトしました'
        : kind === 'network'
          ? 'への通信に失敗しました'
          : kind === 'invalid_response'
            ? 'の応答形式が不正でした'
            : `が失敗しました${suffix}`;
    super(`LINE Rich Menu API (${operation}) ${detail}。`);
    this.name = 'LineRichMenuApiError';
    this.operation = operation;
    this.kind = kind;
    this.status = status;
  }
}

async function requestLineApi({
  fetchImpl,
  url,
  method,
  token,
  headers = {},
  body,
  timeoutMs,
  operation,
  expectJson = false,
}) {
  const controller = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new LineRichMenuApiError(operation, 'timeout'));
    }, timeoutMs);
  });

  let response;
  try {
    response = await Promise.race([
      timeoutPromise,
      fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...headers,
        },
        ...(body !== undefined ? { body } : {}),
        redirect: 'error',
        signal: controller.signal,
      }),
    ]);
  } catch (error) {
    if (error instanceof LineRichMenuApiError) {
      throw error;
    }
    throw new LineRichMenuApiError(operation, controller.signal.aborted ? 'timeout' : 'network');
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    // Never read or surface LINE error response bodies.
    void response.body?.cancel().catch(() => {});
    throw new LineRichMenuApiError(operation, 'http', response.status);
  }

  if (!expectJson) {
    void response.body?.cancel().catch(() => {});
    return null;
  }

  try {
    return await response.json();
  } catch {
    throw new LineRichMenuApiError(operation, 'invalid_response', response.status);
  }
}

function isValidRichMenuId(value) {
  return typeof value === 'string' && value.trim().length > 0 && !/[\s/]/.test(value);
}

export async function setupRichMenu(
  options,
  {
    env = process.env,
    fetch: fetchImpl = globalThis.fetch,
    apiBaseUrl = DEFAULT_API_BASE_URL,
    dataBaseUrl = DEFAULT_DATA_BASE_URL,
    timeoutMs = 15_000,
    readFileImpl = readFile,
    writeFileImpl,
  } = {},
) {
  const {
    tenantId,
    liffId,
    storeName,
    color = DEFAULT_THEME_COLOR,
    imagePath,
    dryRun = false,
    outPath,
  } = options;

  if (!isValidTenantId(tenantId)) {
    throw new Error('--tenant は小文字英字で始まる 48 文字以内の英小文字・数字・ハイフン（または default）を指定してください。');
  }
  if (!isValidHexColor(color)) {
    throw new Error('--color は #RRGGBB 形式で指定してください。');
  }
  const resolvedLiff = resolveLiffId(tenantId, { liffId, env });

  let imageBuffer;
  let imageMeta;
  if (imagePath) {
    try {
      imageBuffer = await readFileImpl(imagePath);
    } catch {
      throw new Error(`画像ファイルを読み込めませんでした: ${imagePath}`);
    }
    imageMeta = validateRichMenuImage(imageBuffer);
  } else {
    const rendered = renderRichMenuPng({ storeName, color });
    imageBuffer = rendered.buffer;
    imageMeta = rendered.meta;
  }

  if (outPath) {
    if (writeFileImpl) {
      await writeFileImpl(outPath, imageBuffer);
    } else {
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, imageBuffer);
    }
  }

  const richMenu = buildRichMenuDefinition({
    tenantId,
    liffId: resolvedLiff.liffId,
    width: imageMeta.width,
    height: imageMeta.height,
  });
  const tokenEnvVar = resolveTokenEnvVarName(tenantId);

  if (dryRun) {
    return {
      dryRun: true,
      tenantId,
      liffId: resolvedLiff.liffId,
      liffIdEnvVar: resolvedLiff.envVarName,
      liffIdSource: resolvedLiff.source,
      tokenEnvVar,
      imageSource: imagePath ? 'file' : 'generated',
      imageMeta,
      outPath: outPath ?? null,
      richMenu,
    };
  }

  const { token } = resolveAccessToken(tenantId, env);

  // 1. Create rich menu
  const created = await requestLineApi({
    fetchImpl,
    url: new URL('/v2/bot/richmenu', apiBaseUrl),
    method: 'POST',
    token,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(richMenu),
    timeoutMs,
    operation: 'create_richmenu',
    expectJson: true,
  });
  const richMenuId = created?.richMenuId;
  if (!isValidRichMenuId(richMenuId)) {
    throw new LineRichMenuApiError('create_richmenu', 'invalid_response');
  }

  const deleteRichMenu = (targetId) =>
    requestLineApi({
      fetchImpl,
      url: new URL(`/v2/bot/richmenu/${encodeURIComponent(targetId)}`, apiBaseUrl),
      method: 'DELETE',
      token,
      timeoutMs,
      operation: 'delete_richmenu',
      expectJson: false,
    });

  // 2. Upload image -> 3. Set as default for all users. Roll back created menu on any failure.
  try {
    await requestLineApi({
      fetchImpl,
      url: new URL(`/v2/bot/richmenu/${encodeURIComponent(richMenuId)}/content`, dataBaseUrl),
      method: 'POST',
      token,
      headers: { 'Content-Type': imageMeta.contentType },
      body: imageBuffer,
      timeoutMs,
      operation: 'upload_richmenu_image',
      expectJson: false,
    });

    await requestLineApi({
      fetchImpl,
      url: new URL(`/v2/bot/user/all/richmenu/${encodeURIComponent(richMenuId)}`, apiBaseUrl),
      method: 'POST',
      token,
      timeoutMs,
      operation: 'set_default_richmenu',
      expectJson: false,
    });
  } catch (error) {
    let rolledBack = false;
    try {
      await deleteRichMenu(richMenuId);
      rolledBack = true;
    } catch {
      rolledBack = false;
    }
    const baseMessage = error instanceof Error ? error.message : 'リッチメニューの登録に失敗しました。';
    const rollbackNote = rolledBack
      ? `作成途中のリッチメニュー (${richMenuId}) を削除しました。既存の既定リッチメニューは変更していません。`
      : `作成途中のリッチメニュー (${richMenuId}) の削除にも失敗しました。手動で確認してください。`;
    const wrapped = new Error(`${baseMessage} ${rollbackNote}`);
    wrapped.cause = error;
    wrapped.rolledBack = rolledBack;
    wrapped.createdRichMenuId = richMenuId;
    throw wrapped;
  }

  // 4. List existing rich menus and remove previously created managed menus for this tenant.
  const listed = await requestLineApi({
    fetchImpl,
    url: new URL('/v2/bot/richmenu/list', apiBaseUrl),
    method: 'GET',
    token,
    timeoutMs,
    operation: 'list_richmenus',
    expectJson: true,
  });
  const managedName = managedRichMenuName(tenantId);
  const existingMenus = Array.isArray(listed?.richmenus) ? listed.richmenus : [];
  const oldManagedIds = existingMenus
    .filter((menu) => menu && isValidRichMenuId(menu.richMenuId) && menu.name === managedName && menu.richMenuId !== richMenuId)
    .map((menu) => menu.richMenuId);

  const deletedRichMenuIds = [];
  for (const oldId of oldManagedIds) {
    await deleteRichMenu(oldId);
    deletedRichMenuIds.push(oldId);
  }

  return {
    dryRun: false,
    tenantId,
    liffId: resolvedLiff.liffId,
    liffIdEnvVar: resolvedLiff.envVarName,
    liffIdSource: resolvedLiff.source,
    tokenEnvVar,
    richMenuId,
    defaultSet: true,
    deletedRichMenuIds,
    imageSource: imagePath ? 'file' : 'generated',
    imageMeta,
    outPath: outPath ?? null,
    richMenu,
  };
}

function sanitizeSecrets(text, env = process.env) {
  let output = String(text);
  for (const [key, value] of Object.entries(env)) {
    if (
      (key === 'LINE_CHANNEL_ACCESS_TOKEN' || key.startsWith('LINE_TENANT_ACCESS_TOKEN_')) &&
      typeof value === 'string' &&
      value.trim().length > 0
    ) {
      output = output.replaceAll(value.trim(), '[REDACTED]');
    }
  }
  return output;
}

export async function runCli(
  argv,
  {
    env = process.env,
    fetch = globalThis.fetch,
    apiBaseUrl = DEFAULT_API_BASE_URL,
    dataBaseUrl = DEFAULT_DATA_BASE_URL,
    timeoutMs = 15_000,
    stdout = (line) => process.stdout.write(`${line}\n`),
    stderr = (line) => process.stderr.write(`${line}\n`),
    readFileImpl,
    writeFileImpl,
  } = {},
) {
  try {
    const parsed = parseCliArgs(argv);
    if (parsed.help) {
      stdout(formatUsage());
      return 0;
    }

    const result = await setupRichMenu(parsed, {
      env,
      fetch,
      apiBaseUrl,
      dataBaseUrl,
      timeoutMs,
      readFileImpl,
      writeFileImpl,
    });

    if (result.dryRun) {
      const lines = [
        '[dry-run] LINE API は呼び出していません。',
        `店舗 ID: ${result.tenantId}`,
        `LIFF ID: ${result.liffId} (${result.liffIdSource === 'cli' ? '--liff-id' : `環境変数 ${result.liffIdEnvVar}`})`,
        `トークン環境変数: ${result.tokenEnvVar}`,
        `画像: ${result.imageMeta.format.toUpperCase()} ${result.imageMeta.width}x${result.imageMeta.height} (${result.imageMeta.byteLength} bytes, ${result.imageSource === 'file' ? '指定ファイル' : '自動生成'})`,
        ...(result.outPath ? [`画像保存先: ${result.outPath}`] : []),
        '登録予定のリッチメニュー定義:',
        JSON.stringify(result.richMenu, null, 2),
      ];
      stdout(sanitizeSecrets(lines.join('\n'), env));
      return 0;
    }

    const lines = [
      'リッチメニューの登録と既定設定が完了しました。',
      `店舗 ID: ${result.tenantId}`,
      `LIFF ID: ${result.liffId}`,
      `リッチメニュー ID: ${result.richMenuId}`,
      '既定設定: 全ユーザーの既定リッチメニューに設定済み',
      ...(result.deletedRichMenuIds.length > 0
        ? [`旧リッチメニュー削除: ${result.deletedRichMenuIds.join(', ')}`]
        : []),
      ...(result.outPath ? [`画像保存先: ${result.outPath}`] : []),
    ];
    stdout(sanitizeSecrets(lines.join('\n'), env));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : '不明なエラーが発生しました。';
    stderr(`エラー: ${sanitizeSecrets(message, env)}`);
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
