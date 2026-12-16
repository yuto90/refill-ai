#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const YEAR_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])(?![\s\S])/;
const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,29}(?![\s\S])/;

const jstDateFormat = new Intl.DateTimeFormat('sv-SE', {
  dateStyle: 'short',
  timeZone: 'Asia/Tokyo',
});

export function isYearMonth(value) {
  return typeof value === 'string' && YEAR_MONTH_PATTERN.test(value);
}

export function jstYearMonth(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new TypeError('Invalid date');
  }
  return jstDateFormat.format(date).slice(0, 7);
}

export function previousJstYearMonth(now = new Date()) {
  const current = jstYearMonth(now);
  const year = Number(current.slice(0, 4));
  const month = Number(current.slice(5, 7));
  const total = year * 12 + (month - 1) - 1;
  const prevYear = Math.floor(total / 12);
  const prevMonth = ((total % 12) + 12) % 12 + 1;
  return `${String(prevYear).padStart(4, '0')}-${String(prevMonth).padStart(2, '0')}`;
}

export function formatUsage() {
  return [
    '使い方:',
    '  node scripts/monthly-report.mjs --project <GCPプロジェクト> [--month YYYY-MM] [--csv]',
    '  node scripts/monthly-report.mjs -h | --help',
    '',
    '説明:',
    '  Firestore を読み取り専用（ADC: gcloud auth application-default login）で参照し、',
    '  全店舗の月次回復売上レポートを表形式または CSV で出力します。',
    '  出力に氏名・LINE userId・アクセストークン等の個人情報・機密情報は含まれません。',
    '',
    'オプション:',
    '  --project <ID>    GCP プロジェクト ID（省略時は GOOGLE_CLOUD_PROJECT / GCP_PROJECT_ID を参照）',
    '  --month YYYY-MM   対象月（省略時は現在時刻の JST 前月）',
    '  --csv             CSV 形式で出力',
    '  -h, --help        このヘルプを表示',
  ].join('\n');
}

export function parseCliArgs(argv, { env = process.env, now = () => new Date() } = {}) {
  let help = false;
  let projectId = '';
  let month = '';
  let csv = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--csv') {
      csv = true;
      continue;
    }
    if (arg === '--project') {
      if (i + 1 >= argv.length) {
        throw new Error('--project には GCP プロジェクト ID を指定してください。');
      }
      projectId = argv[++i];
      continue;
    }
    if (arg.startsWith('--project=')) {
      projectId = arg.slice('--project='.length);
      continue;
    }
    if (arg === '--month') {
      if (i + 1 >= argv.length) {
        throw new Error('--month には YYYY-MM 形式で対象月を指定してください。');
      }
      month = argv[++i];
      continue;
    }
    if (arg.startsWith('--month=')) {
      month = arg.slice('--month='.length);
      continue;
    }
    throw new Error(`不明な引数です: ${arg}`);
  }

  if (help) {
    return { help: true, projectId: '', month: '', csv: false };
  }

  const resolvedProjectId = (projectId || env.GOOGLE_CLOUD_PROJECT || env.GCP_PROJECT_ID || '').trim();
  if (!resolvedProjectId) {
    throw new Error('--project で GCP プロジェクト ID を指定してください。');
  }
  if (!PROJECT_ID_PATTERN.test(resolvedProjectId)) {
    throw new Error(`GCP プロジェクト ID の形式が不正です: ${resolvedProjectId}`);
  }

  const resolvedMonth = month ? month.trim() : previousJstYearMonth(now());
  if (!isYearMonth(resolvedMonth)) {
    throw new Error(`--month は YYYY-MM 形式で指定してください（指定値: ${resolvedMonth}）。`);
  }

  return {
    help: false,
    projectId: resolvedProjectId,
    month: resolvedMonth,
    csv,
  };
}

export function escapeCsvField(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function resolveDispatchStatus(dispatch) {
  if (!dispatch) return 'unsent';
  if (dispatch.status === 'completed') return 'sent';
  const notifiedCount = Array.isArray(dispatch.notifiedUserIds) ? dispatch.notifiedUserIds.length : 0;
  const failedCount = Array.isArray(dispatch.failedUserIds) ? dispatch.failedUserIds.length : 0;
  if (notifiedCount > 0 || failedCount > 0 || dispatch.status === 'partial') {
    return 'partial';
  }
  return 'unsent';
}

export async function collectMonthlyReportRows({ store, dispatchStore, month }) {
  if (!isYearMonth(month)) {
    throw new TypeError('Invalid month');
  }
  const tenantIds = await store.listTenantIds();
  const rows = [];

  for (const tenantId of tenantIds) {
    const [report, settings, dispatch] = await Promise.all([
      store.getMonthlyReport(tenantId, month),
      store.getReportSettings(tenantId),
      dispatchStore.getDispatch(tenantId, month),
    ]);
    rows.push({
      tenantId,
      month: report.month,
      slotsPosted: report.slotsPosted,
      filled: report.filled,
      fillRate: report.fillRate,
      amountTotalYen: report.amountTotalYen,
      unpricedCount: report.unpricedCount,
      applications: report.applications,
      newCount: report.newCount,
      returningCount: report.returningCount,
      waitlistAdded: report.waitlistAdded,
      monthlyPushEnabled: Boolean(settings?.monthlyPushEnabled),
      dispatchStatus: resolveDispatchStatus(dispatch),
    });
  }

  return rows;
}

function formatDispatchStatusJa(status) {
  if (status === 'sent') return '送信済';
  if (status === 'partial') return '一部送信済';
  return '未送信';
}

function formatFillRateTable(fillRate) {
  return fillRate === null ? '—' : `${Math.round(fillRate * 100)}%`;
}

function displayWidth(text) {
  let width = 0;
  for (const ch of String(text)) {
    const code = ch.codePointAt(0) ?? 0;
    // Wide CJK / full-width characters take 2 columns in monospace terminals.
    width += code >= 0x1100 && (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff01 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    ) ? 2 : 1;
  }
  return width;
}

function padCell(text, targetWidth, alignRight = false) {
  const str = String(text);
  const pad = Math.max(0, targetWidth - displayWidth(str));
  return alignRight ? ' '.repeat(pad) + str : str + ' '.repeat(pad);
}

export function formatReportTable(rows, { month, projectId } = {}) {
  const lines = [];
  if (projectId || month) {
    const meta = [];
    if (projectId) meta.push(`プロジェクト: ${projectId}`);
    if (month) meta.push(`対象月: ${month}`);
    lines.push(meta.join(' / '));
  }

  const headers = [
    { label: '店舗ID', alignRight: false },
    { label: '募集枠', alignRight: true },
    { label: '埋まった枠', alignRight: true },
    { label: '埋まり率', alignRight: true },
    { label: '回復金額', alignRight: true },
    { label: '金額未入力', alignRight: true },
    { label: '応募', alignRight: true },
    { label: '新規', alignRight: true },
    { label: '再来', alignRight: true },
    { label: '待ち登録増', alignRight: true },
    { label: 'Push設定', alignRight: false },
    { label: '送信状態', alignRight: false },
  ];

  const dataRows = rows.map((row) => [
    row.tenantId,
    String(row.slotsPosted),
    String(row.filled),
    formatFillRateTable(row.fillRate),
    `${row.amountTotalYen.toLocaleString('en-US')}円`,
    String(row.unpricedCount),
    String(row.applications),
    String(row.newCount),
    String(row.returningCount),
    `+${row.waitlistAdded}`,
    row.monthlyPushEnabled ? 'ON' : 'OFF',
    formatDispatchStatusJa(row.dispatchStatus),
  ]);

  if (rows.length > 0) {
    const totals = rows.reduce(
      (acc, row) => ({
        slotsPosted: acc.slotsPosted + row.slotsPosted,
        filled: acc.filled + row.filled,
        amountTotalYen: acc.amountTotalYen + row.amountTotalYen,
        unpricedCount: acc.unpricedCount + row.unpricedCount,
        applications: acc.applications + row.applications,
        newCount: acc.newCount + row.newCount,
        returningCount: acc.returningCount + row.returningCount,
        waitlistAdded: acc.waitlistAdded + row.waitlistAdded,
      }),
      {
        slotsPosted: 0,
        filled: 0,
        amountTotalYen: 0,
        unpricedCount: 0,
        applications: 0,
        newCount: 0,
        returningCount: 0,
        waitlistAdded: 0,
      },
    );
    const totalFillRate = totals.slotsPosted === 0 ? null : totals.filled / totals.slotsPosted;
    dataRows.push([
      `合計(${rows.length}店舗)`,
      String(totals.slotsPosted),
      String(totals.filled),
      formatFillRateTable(totalFillRate),
      `${totals.amountTotalYen.toLocaleString('en-US')}円`,
      String(totals.unpricedCount),
      String(totals.applications),
      String(totals.newCount),
      String(totals.returningCount),
      `+${totals.waitlistAdded}`,
      '—',
      '—',
    ]);
  }

  const widths = headers.map((header, index) => {
    let max = displayWidth(header.label);
    for (const cells of dataRows) {
      max = Math.max(max, displayWidth(cells[index]));
    }
    return max;
  });

  const formatLine = (cells) =>
    cells.map((cell, index) => padCell(cell, widths[index], headers[index].alignRight)).join(' | ');
  const separator = widths.map((w) => '-'.repeat(w)).join('-+-');

  lines.push(formatLine(headers.map((h) => h.label)));
  lines.push(separator);

  if (rows.length === 0) {
    lines.push('(対象店舗なし)');
    return lines.join('\n');
  }

  for (let i = 0; i < dataRows.length; i++) {
    if (i === dataRows.length - 1) {
      lines.push(separator);
    }
    lines.push(formatLine(dataRows[i]));
  }

  return lines.join('\n');
}

export const CSV_HEADERS = [
  'tenant_id',
  'month',
  'slots_posted',
  'filled',
  'fill_rate_pct',
  'amount_total_yen',
  'unpriced_count',
  'applications',
  'new_count',
  'returning_count',
  'waitlist_added',
  'monthly_push_enabled',
  'dispatch_status',
];

export function formatReportCsv(rows) {
  const lines = [CSV_HEADERS.map(escapeCsvField).join(',')];
  for (const row of rows) {
    const fillRatePct = row.fillRate === null ? '' : String(Math.round(row.fillRate * 100));
    const fields = [
      row.tenantId,
      row.month,
      row.slotsPosted,
      row.filled,
      fillRatePct,
      row.amountTotalYen,
      row.unpricedCount,
      row.applications,
      row.newCount,
      row.returningCount,
      row.waitlistAdded,
      row.monthlyPushEnabled ? 'ON' : 'OFF',
      row.dispatchStatus,
    ];
    lines.push(fields.map(escapeCsvField).join(','));
  }
  return lines.join('\n');
}

export function createReadOnlyFirestoreFacade(firestore) {
  return {
    collection(path) {
      const col = firestore.collection(path);
      return {
        get: () => col.get(),
        listDocuments: () => col.listDocuments(),
        where: (field, op, value) => ({
          get: () => col.where(field, op, value).get(),
        }),
      };
    },
    doc(path) {
      const ref = firestore.doc(path);
      return {
        get: () => ref.get(),
      };
    },
    runTransaction() {
      throw new Error('Read-only CLI cannot run Firestore write transactions');
    },
  };
}

export async function createDefaultFirestoreReader(projectId) {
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
  const readOnlyFirestore = createReadOnlyFirestoreFacade(firestore);
  const store = adapterModule.createFirestoreAdapter(readOnlyFirestore);
  const dispatchStore = {
    async getDispatch(tenantId, month) {
      const snapshot = await readOnlyFirestore
        .doc(`tenants/${tenantId}/reportDispatches/${month}`)
        .get();
      return snapshot.data();
    },
  };

  return {
    store,
    dispatchStore,
    async close() {
      if (typeof firestore.terminate === 'function') {
        await firestore.terminate();
      }
    },
  };
}

export async function runCli(
  argv,
  {
    env = process.env,
    now = () => new Date(),
    stdout = (line) => process.stdout.write(`${line}\n`),
    stderr = (line) => process.stderr.write(`${line}\n`),
    createReader = createDefaultFirestoreReader,
  } = {},
) {
  let parsed;
  try {
    parsed = parseCliArgs(argv, { env, now });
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

  let reader;
  try {
    reader = await createReader(parsed.projectId);
    const rows = await collectMonthlyReportRows({
      store: reader.store,
      dispatchStore: reader.dispatchStore,
      month: parsed.month,
    });
    const output = parsed.csv
      ? formatReportCsv(rows)
      : formatReportTable(rows, { month: parsed.month, projectId: parsed.projectId });
    stdout(output);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    stderr(`エラー: 月次レポートの取得に失敗しました（${message}）。`);
    return 1;
  } finally {
    if (reader && typeof reader.close === 'function') {
      await reader.close().catch(() => {});
    }
  }
}

const isMain = process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
