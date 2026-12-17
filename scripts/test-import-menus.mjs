import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  createFirestoreAdapter,
  createInMemoryFirestoreAdapter,
  InitialMenuImportError,
} from '../dist/data/firestore-adapter.js';
import { createLiffAdminApi } from '../dist/routes/liff-admin-api.js';
import {
  createDefaultTenantExistenceChecker,
  formatUsage,
  loadAndValidateMenusFile,
  MAX_INITIAL_MENU_IMPORT_COUNT,
  parseCliArgs,
  resolveProjectId,
  runCli,
  validateMenusData,
} from './import-menus.mjs';

const execFileAsync = promisify(execFile);

function createMockFirestore({ failOnCreateCall = null, failOnCommit = false } = {}) {
  const records = new Map();
  let createCalls = 0;

  function makeSnapshot(path) {
    const exists = records.has(path);
    return {
      exists,
      data: () => (exists ? structuredClone(records.get(path)) : undefined),
    };
  }

  function listCollection(path) {
    const prefix = `${path}/`;
    const docs = [];
    for (const [key, value] of records.entries()) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
        docs.push({
          id: key.slice(prefix.length),
          data: () => structuredClone(value),
        });
      }
    }
    return { docs };
  }

  return {
    records,
    seedDoc(path, data) {
      records.set(path, structuredClone(data));
    },
    collection(path) {
      return {
        async get() {
          return listCollection(path);
        },
        async listDocuments() {
          const ids = new Set();
          const prefix = `${path}/`;
          for (const key of records.keys()) {
            if (!key.startsWith(prefix)) continue;
            const rest = key.slice(prefix.length);
            const slash = rest.indexOf('/');
            ids.add(slash === -1 ? rest : rest.slice(0, slash));
          }
          return [...ids].map((id) => ({ id }));
        },
        where(field, _op, value) {
          return {
            async get() {
              const all = listCollection(path);
              return {
                docs: all.docs.filter((doc) => doc.data()?.[field] === value),
              };
            },
          };
        },
      };
    },
    doc(path) {
      return {
        path,
        async get() {
          return makeSnapshot(path);
        },
        async create(data) {
          if (records.has(path)) throw new Error('Document already exists');
          records.set(path, structuredClone(data));
        },
      };
    },
    async runTransaction(operation) {
      const staged = [];
      const tx = {
        async get(refOrCol) {
          if (typeof refOrCol.path === 'string') {
            return makeSnapshot(refOrCol.path);
          }
          return refOrCol.get();
        },
        create(ref, data) {
          createCalls += 1;
          if (failOnCreateCall !== null && createCalls === failOnCreateCall) {
            throw new Error(`Simulated failure on create #${createCalls}`);
          }
          if (records.has(ref.path) || staged.some((entry) => entry.path === ref.path)) {
            throw new Error('Document already exists');
          }
          staged.push({ op: 'create', path: ref.path, data: structuredClone(data) });
        },
        set(ref, data) {
          staged.push({ op: 'set', path: ref.path, data: structuredClone(data) });
        },
        update(ref, data) {
          staged.push({ op: 'update', path: ref.path, data: structuredClone(data) });
        },
        delete(ref) {
          staged.push({ op: 'delete', path: ref.path });
        },
      };

      const result = await operation(tx);
      if (failOnCommit) {
        throw new Error('Simulated transaction commit failure');
      }
      for (const entry of staged) {
        if (entry.op === 'delete') records.delete(entry.path);
        else records.set(entry.path, entry.data);
      }
      return result;
    },
  };
}

function captureIo() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    stdout: (line) => out.push(String(line)),
    stderr: (line) => err.push(String(line)),
  };
}

test('CLI arg parsing supports --env staging/prod, --project, --yes, --help and rejects invalid/missing/--force args', () => {
  const stgEnv = { STAGING_GCP_PROJECT_ID: 'refill-staging-001' };
  const prodEnv = { PROD_GCP_PROJECT_ID: 'refill-prod-001' };

  const parsedStaging = parseCliArgs(
    ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json'],
    { env: stgEnv },
  );
  assert.deepEqual(parsedStaging, {
    help: false,
    env: 'staging',
    projectId: 'refill-staging-001',
    store: 'demo-salon',
    file: 'menu.json',
    yes: false,
  });

  const parsedProd = parseCliArgs(
    ['--env=prod', '--store=salon-prod', '--file=./menus.json', '--yes'],
    { env: prodEnv },
  );
  assert.deepEqual(parsedProd, {
    help: false,
    env: 'prod',
    projectId: 'refill-prod-001',
    store: 'salon-prod',
    file: './menus.json',
    yes: true,
  });

  // Explicit --project overrides env
  const overridden = parseCliArgs(
    ['--env', 'staging', '--project', 'refill-stg-override', '--store', 'demo-salon', '--file', 'menu.json'],
    { env: {} },
  );
  assert.equal(overridden.projectId, 'refill-stg-override');

  // --help / -h returns help: true even without other flags
  assert.equal(parseCliArgs(['--help'], { env: {} }).help, true);
  assert.equal(parseCliArgs(['-h'], { env: {} }).help, true);

  // Missing --env
  assert.throws(
    () => parseCliArgs(['--store', 'demo-salon', '--file', 'menu.json'], { env: stgEnv }),
    /--env を必須指定/,
  );

  // Invalid --env
  assert.throws(
    () => parseCliArgs(['--env', 'dev', '--store', 'demo-salon', '--file', 'menu.json'], { env: stgEnv }),
    /staging または prod/,
  );

  // Missing --store / invalid --store
  assert.throws(
    () => parseCliArgs(['--env', 'staging', '--file', 'menu.json'], { env: stgEnv }),
    /--store/,
  );
  assert.throws(
    () => parseCliArgs(['--env', 'staging', '--store', 'INVALID_STORE', '--file', 'menu.json'], { env: stgEnv }),
    /店舗 ID が不正/,
  );

  // Missing --file
  assert.throws(
    () => parseCliArgs(['--env', 'staging', '--store', 'demo-salon'], { env: stgEnv }),
    /--file/,
  );

  // --force and overwrite options are forbidden
  for (const flag of ['--force', '-f', '--overwrite', '--force=true']) {
    assert.throws(
      () =>
        parseCliArgs(
          ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json', flag],
          { env: stgEnv },
        ),
      /上書きオプションはサポートしていません/,
    );
  }

  // Unknown flags and positional args are rejected
  assert.throws(
    () =>
      parseCliArgs(
        ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json', '--unknown'],
        { env: stgEnv },
      ),
    /不明なオプション/,
  );
  assert.throws(
    () =>
      parseCliArgs(
        ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json', 'extra'],
        { env: stgEnv },
      ),
    /不明な引数/,
  );

  // Cross-environment safety guards
  assert.throws(
    () => resolveProjectId({ targetEnv: 'staging', projectId: 'refill-prod-001', env: {} }),
    /誤爆防止/,
  );
  assert.throws(
    () => resolveProjectId({ targetEnv: 'prod', projectId: 'refill-staging-001', env: {} }),
    /誤爆防止/,
  );
  assert.throws(
    () =>
      resolveProjectId({
        targetEnv: 'prod',
        env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001', GCP_PROJECT_ID: 'refill-common-001' },
      }),
    /誤爆防止/,
  );
  assert.throws(
    () =>
      resolveProjectId({
        targetEnv: 'staging',
        env: { PROD_GCP_PROJECT_ID: 'refill-prod-001', GCP_PROJECT_ID: 'refill-common-001' },
      }),
    /誤爆防止/,
  );
});

test('--help exits with code 0 and prints usage (in-process and direct CLI execution)', async () => {
  const io = captureIo();
  const code = await runCli(['--help'], { stdout: io.stdout, stderr: io.stderr });
  assert.equal(code, 0);
  assert.equal(io.err.length, 0);
  assert.equal(io.out.join('\n'), formatUsage());
  assert.match(io.out.join('\n'), /--env <staging\|prod>/);
  assert.match(io.out.join('\n'), /--store <店舗ID>/);
  assert.match(io.out.join('\n'), /--file <パス>/);

  const { stdout } = await execFileAsync('node', ['scripts/import-menus.mjs', '--help']);
  assert.match(stdout, /初回メニューを一括登録します/);

  // Invalid CLI invocation via runCli exits non-zero and prints usage
  for (const badArgv of [
    ['--store', 'demo-salon', '--file', 'menu.json'],
    ['--env', 'invalid', '--store', 'demo-salon', '--file', 'menu.json'],
    ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json', '--force'],
  ]) {
    const badIo = captureIo();
    const badCode = await runCli(badArgv, {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      stdout: badIo.stdout,
      stderr: badIo.stderr,
    });
    assert.equal(badCode, 1);
    assert.match(badIo.err.join('\n'), /エラー:/);
    assert.match(badIo.err.join('\n'), /使い方:/);
  }
});

test('1. imports menus into a 0-menu store (priced + unpriced), sets active: true, omits priceYen when unspecified, and renders via Admin LIFF API', async () => {
  const store = createInMemoryFirestoreAdapter();
  const io = captureIo();
  const prompts = [];
  const jsonText = JSON.stringify([
    { name: '  まつげパーマ  ', durationMinutes: 60, priceYen: 6600 },
    { name: '眉 Wax', durationMinutes: 30 },
    { name: '無料カウンセリング', durationMinutes: 15, priceYen: 0 },
  ]);

  const code = await runCli(
    ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json'],
    {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      readFile: async () => jsonText,
      createContext: async ({ projectId, targetEnv }) => {
        assert.equal(projectId, 'refill-staging-001');
        assert.equal(targetEnv, 'staging');
        return {
          store,
          checkTenantExists: async (tenantId) => tenantId === 'demo-salon',
        };
      },
      promptConfirm: async (question) => {
        prompts.push(question);
        return 'y';
      },
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );

  assert.equal(code, 0);
  assert.equal(io.err.length, 0);
  assert.equal(prompts.length, 1);

  const stdoutText = io.out.join('\n');
  assert.match(stdoutText, /環境: staging（GCP プロジェクト: refill-staging-001）/);
  assert.match(stdoutText, /店舗 ID: demo-salon/);
  assert.match(stdoutText, /現在の登録メニュー件数: 0件/);
  assert.match(stdoutText, /1\. まつげパーマ \/ 60分 \/ 6,600円/);
  assert.match(stdoutText, /2\. 眉 Wax \/ 30分 \/ 単価なし/);
  assert.match(stdoutText, /3\. 無料カウンセリング \/ 15分 \/ 0円/);
  assert.match(stdoutText, /完了: 3 件のメニューを登録しました/);

  // Verify Firestore stored schema directly
  const stored = await store.listMenus('demo-salon');
  assert.equal(stored.length, 3);
  assert.deepEqual(stored[0], {
    id: 'menu-001',
    name: 'まつげパーマ',
    durationMinutes: 60,
    active: true,
    priceYen: 6600,
  });
  assert.deepEqual(stored[1], {
    id: 'menu-002',
    name: '眉 Wax',
    durationMinutes: 30,
    active: true,
  });
  assert.equal('priceYen' in stored[1], false, 'unpriced menu must omit priceYen key');
  assert.deepEqual(stored[2], {
    id: 'menu-003',
    name: '無料カウンセリング',
    durationMinutes: 15,
    active: true,
    priceYen: 0,
  });

  // Verify existing Admin LIFF API reads and serializes the imported menus cleanly
  const adminApp = createLiffAdminApi({
    getStore: () => store,
    env: {
      LINE_TENANT_LIFF_ID_DEMO_SALON: '2000000001-DemoSalon',
      LINE_TENANT_STAFF_USER_IDS_DEMO_SALON: 'Ustaff001',
    },
    verifyToken: async () => ({ ok: true, userId: 'Ustaff001' }),
  });
  const res = await adminApp.request('http://localhost/api/liff/demo-salon/admin/menus', {
    headers: { Authorization: 'Bearer valid-token' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, {
    menus: [
      { id: 'menu-001', name: 'まつげパーマ', durationMinutes: 60, active: true, priceYen: 6600 },
      { id: 'menu-002', name: '眉 Wax', durationMinutes: 30, active: true },
      { id: 'menu-003', name: '無料カウンセリング', durationMinutes: 15, active: true, priceYen: 0 },
    ],
  });
});

test('2. rejects store that already has 1+ menus (before prompt AND on concurrent write race) without modifying existing menus', async () => {
  const store = createInMemoryFirestoreAdapter();
  await store.createMenu('demo-salon', 'menu-existing', {
    name: '既存メニュー',
    durationMinutes: 60,
    active: true,
    priceYen: 5000,
  });

  const io = captureIo();
  let prompted = false;
  const code = await runCli(
    ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json'],
    {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      readFile: async () => JSON.stringify([{ name: '新規メニュー', durationMinutes: 30 }]),
      createContext: async () => ({
        store,
        checkTenantExists: async () => true,
      }),
      promptConfirm: async () => {
        prompted = true;
        return 'y';
      },
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );

  assert.equal(code, 1);
  assert.equal(prompted, false);
  assert.match(io.err.join('\n'), /初回専用です。追加・修正は管理画面から行ってください/);
  assert.match(io.err.join('\n'), /1件/);

  const remaining = await store.listMenus('demo-salon');
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].name, '既存メニュー');

  // Race condition: menu added while user is viewing confirmation prompt -> rejected inside transaction
  const raceStore = createInMemoryFirestoreAdapter();
  const raceIo = captureIo();
  const raceCode = await runCli(
    ['--env', 'staging', '--store', 'race-salon', '--file', 'menu.json'],
    {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      readFile: async () => JSON.stringify([{ name: '一括メニュー', durationMinutes: 45 }]),
      createContext: async () => ({
        store: raceStore,
        checkTenantExists: async () => true,
      }),
      promptConfirm: async () => {
        await raceStore.createMenu('race-salon', 'menu-concurrent', {
          name: '同時追加メニュー',
          durationMinutes: 30,
          active: true,
        });
        return 'y';
      },
      stdout: raceIo.stdout,
      stderr: raceIo.stderr,
    },
  );

  assert.equal(raceCode, 1);
  assert.match(raceIo.err.join('\n'), /初回専用です。追加・修正は管理画面から行ってください/);
  const afterRace = await raceStore.listMenus('race-salon');
  assert.equal(afterRace.length, 1);
  assert.equal(afterRace[0].name, '同時追加メニュー');
});

test('3. validates all invalid input cases with row numbers and reasons, and registers 0 items', async () => {
  // Comprehensive invalid items checked in one pass (all row errors reported together)
  const invalidPayload = [
    { name: '   ', durationMinutes: 60 }, // row 1: empty name
    { name: 'あ'.repeat(41), durationMinutes: 60 }, // row 2: name > 40 chars
    { name: '欠落所要時間' }, // row 3: missing durationMinutes
    { name: '短すぎ', durationMinutes: 14 }, // row 4: duration < 15
    { name: '長すぎ', durationMinutes: 481 }, // row 5: duration > 480
    { name: '小数時間', durationMinutes: 45.5 }, // row 6: float duration
    { name: '文字時間', durationMinutes: '60' }, // row 7: string duration
    { name: 'ヌル時間', durationMinutes: null }, // row 8: null duration
    { name: '負の単価', durationMinutes: 30, priceYen: -1 }, // row 9: negative price
    { name: '小数単価', durationMinutes: 30, priceYen: 1000.5 }, // row 10: float price
    { name: '上限超単価', durationMinutes: 30, priceYen: 1_000_001 }, // row 11: price > 1,000,000
    { name: '文字単価', durationMinutes: 30, priceYen: '5000' }, // row 12: string price
    { name: 'ヌル単価', durationMinutes: 30, priceYen: null }, // row 13: null price
    { name: '重複メニュー', durationMinutes: 30 }, // row 14: valid first occurrence
    { name: ' 重複メニュー ', durationMinutes: 45 }, // row 15: duplicate after trim
    null, // row 16: non-object
    ['not', 'object'], // row 17: array item
  ];

  const result = validateMenusData(invalidPayload);
  assert.equal(result.ok, false);
  assert.equal(result.menus.length, 0);

  const errorByRow = new Map();
  for (const err of result.errors) {
    const list = errorByRow.get(err.row) ?? [];
    list.push(err.reason);
    errorByRow.set(err.row, list);
  }

  for (const row of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 17]) {
    assert.ok(errorByRow.has(row), `Expected validation error on row ${row}`);
  }
  assert.equal(errorByRow.has(14), false, 'Row 14 first occurrence should not error');
  assert.match(errorByRow.get(15)[0], /14 行目と重複/);

  // CLI rejects invalid payload without touching store at all
  let contextCreated = false;
  const io = captureIo();
  const code = await runCli(
    ['--env', 'staging', '--store', 'demo-salon', '--file', 'invalid.json', '--yes'],
    {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      readFile: async () => JSON.stringify(invalidPayload),
      createContext: async () => {
        contextCreated = true;
        throw new Error('should not connect to Firestore on validation failure');
      },
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 1);
  assert.equal(contextCreated, false);
  assert.match(io.err.join('\n'), /1 行目:/);
  assert.match(io.err.join('\n'), /15 行目:/);
  assert.match(io.err.join('\n'), /17 行目:/);

  // Empty array
  const emptyRes = validateMenusData([]);
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.errors[0].reason, /空です/);

  // Non-array top level
  const objRes = validateMenusData({ name: 'カット', durationMinutes: 60 });
  assert.equal(objRes.ok, false);
  assert.match(objRes.errors[0].reason, /配列/);

  // > 500 items (Firestore transaction limit)
  const tooMany = Array.from({ length: MAX_INITIAL_MENU_IMPORT_COUNT + 1 }, (_, i) => ({
    name: `メニュー${i + 1}`,
    durationMinutes: 30,
  }));
  const tooManyRes = validateMenusData(tooMany);
  assert.equal(tooManyRes.ok, false);
  assert.match(tooManyRes.errors[0].reason, /最大 500 件/);

  // Invalid JSON syntax & missing file on real filesystem
  const tmpDir = await mkdtemp(join(tmpdir(), 'refill-import-menus-test-'));
  try {
    const brokenFile = join(tmpDir, 'broken.json');
    await writeFile(brokenFile, '[{ "name": "broken" ', 'utf8');
    const brokenIo = captureIo();
    const brokenCode = await runCli(
      ['--env', 'staging', '--store', 'demo-salon', '--file', brokenFile, '--yes'],
      {
        env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
        stdout: brokenIo.stdout,
        stderr: brokenIo.stderr,
      },
    );
    assert.equal(brokenCode, 1);
    assert.match(brokenIo.err.join('\n'), /JSON の解析に失敗/);

    const missingFile = join(tmpDir, 'does-not-exist.json');
    const missingIo = captureIo();
    const missingCode = await runCli(
      ['--env', 'staging', '--store', 'demo-salon', '--file', missingFile, '--yes'],
      {
        env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
        stdout: missingIo.stdout,
        stderr: missingIo.stderr,
      },
    );
    assert.equal(missingCode, 1);
    assert.match(missingIo.err.join('\n'), /ファイルを読み込めませんでした/);

    // UTF-8 BOM JSON file loads cleanly
    const bomFile = join(tmpDir, 'bom.json');
    await writeFile(bomFile, `\uFEFF${JSON.stringify([{ name: 'カット', durationMinutes: 60 }])}`, 'utf8');
    const bomValidated = await loadAndValidateMenusFile(bomFile);
    assert.equal(bomValidated.ok, true);
    assert.equal(bomValidated.menus.length, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('4. rejects nonexistent store ID in CLI, tenant existence checker, and Firestore adapter', async () => {
  const store = createInMemoryFirestoreAdapter();
  const io = captureIo();
  const code = await runCli(
    ['--env', 'staging', '--store', 'unknown-salon', '--file', 'menu.json', '--yes'],
    {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      readFile: async () => JSON.stringify([{ name: 'カット', durationMinutes: 60 }]),
      createContext: async () => ({
        store,
        checkTenantExists: async () => false,
      }),
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 1);
  assert.match(io.err.join('\n'), /unknown-salon/);
  assert.match(io.err.join('\n'), /存在しません/);
  assert.equal((await store.listMenus('unknown-salon')).length, 0);

  // Direct adapter call rejects unknown tenant
  await assert.rejects(
    store.importInitialMenus('unknown-salon', [{ name: 'カット', durationMinutes: 60 }]),
    (err) => err instanceof InitialMenuImportError && err.code === 'tenant_not_found',
  );

  // Default tenant existence checker:
  // (a) Firestore tenants/{id} doc exists -> true without calling gcloud
  const fsWithDoc = createMockFirestore();
  fsWithDoc.seedDoc('tenants/doc-salon', { createdAt: '2026-01-01' });
  let gcloudCalled = false;
  const checkerDoc = createDefaultTenantExistenceChecker({
    firestore: fsWithDoc,
    store: createFirestoreAdapter(fsWithDoc),
    projectId: 'refill-staging-001',
    targetEnv: 'staging',
    execGcloud: async () => {
      gcloudCalled = true;
      return '';
    },
  });
  assert.equal(await checkerDoc('doc-salon'), true);
  assert.equal(gcloudCalled, false);

  // (b) Brand-new onboarded store (0 Firestore docs) -> found via Secret Manager
  const emptyFs = createMockFirestore();
  const gcloudCalls = [];
  const checkerOnboarded = createDefaultTenantExistenceChecker({
    firestore: emptyFs,
    store: createFirestoreAdapter(emptyFs),
    projectId: 'refill-staging-001',
    targetEnv: 'staging',
    execGcloud: async (args) => {
      gcloudCalls.push(args);
      if (args[0] === 'secrets' && args[2] === 'line-tenant-access-token-new-salon') {
        return 'projects/refill-staging-001/secrets/line-tenant-access-token-new-salon\n';
      }
      const err = new Error('NOT_FOUND');
      err.stderr = 'ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret not found';
      throw err;
    },
  });
  assert.equal(await checkerOnboarded('new-salon'), true);
  assert.equal(await checkerOnboarded('typo-salon'), false);
  assert.equal(gcloudCalls.length, 2);

  // (c) Fallback to Cloud Run env var LINE_TENANT_LIFF_ID_<UPPER> when Secret Manager returns NOT_FOUND
  const checkerCloudRun = createDefaultTenantExistenceChecker({
    firestore: emptyFs,
    store: createFirestoreAdapter(emptyFs),
    projectId: 'refill-staging-001',
    targetEnv: 'staging',
    env: { STAGING_CLOUD_RUN_SERVICE: 'refill-staging-api' },
    execGcloud: async (args) => {
      if (args[0] === 'secrets') {
        const err = new Error('NOT_FOUND');
        err.stderr = 'NOT_FOUND';
        throw err;
      }
      if (args[0] === 'run') {
        return JSON.stringify({
          spec: {
            template: {
              spec: {
                containers: [
                  { env: [{ name: 'LINE_TENANT_LIFF_ID_ENV_ONLY', value: '2000000001-EnvOnly' }] },
                ],
              },
            },
          },
        });
      }
      throw new Error('unexpected');
    },
  });
  assert.equal(await checkerCloudRun('env-only'), true);
  assert.equal(await checkerCloudRun('missing-everywhere'), false);

  // (d) Permission/auth error from gcloud throws rather than falsely returning true or silent false
  const checkerAuthErr = createDefaultTenantExistenceChecker({
    firestore: emptyFs,
    store: createFirestoreAdapter(emptyFs),
    projectId: 'refill-staging-001',
    targetEnv: 'staging',
    execGcloud: async () => {
      const err = new Error('PERMISSION_DENIED');
      err.stderr = 'ERROR: PERMISSION_DENIED';
      throw err;
    },
  });
  await assert.rejects(checkerAuthErr('some-salon'), /存在確認に失敗しました/);
});

test('5. ignores unknown keys (needs_review, source_text, etc.) from stored data and prints warnings', async () => {
  const store = createInMemoryFirestoreAdapter();
  const io = captureIo();
  const payload = [
    {
      name: 'まつげパーマ',
      durationMinutes: 60,
      priceYen: 6600,
      needs_review: true,
      source_text: '【人気No.1】まつげパーマ 60分 ¥6,600',
    },
    {
      name: '眉 Wax',
      durationMinutes: 30,
      note: '確認済み',
    },
  ];

  const code = await runCli(
    ['--env', 'prod', '--store', 'salon-prod', '--file', 'draft.json', '--yes'],
    {
      env: { PROD_GCP_PROJECT_ID: 'refill-prod-001' },
      readFile: async () => JSON.stringify(payload),
      createContext: async ({ projectId, targetEnv }) => {
        assert.equal(projectId, 'refill-prod-001');
        assert.equal(targetEnv, 'prod');
        return {
          store,
          checkTenantExists: async () => true,
        };
      },
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );

  assert.equal(code, 0);
  const outText = io.out.join('\n');
  assert.match(outText, /警告/);
  assert.match(outText, /1 行目: 未知のキーを無視しました（needs_review, source_text）/);
  assert.match(outText, /2 行目: 未知のキーを無視しました（note）/);

  const stored = await store.listMenus('salon-prod');
  assert.equal(stored.length, 2);
  assert.deepEqual(Object.keys(stored[0]).sort(), ['active', 'durationMinutes', 'id', 'name', 'priceYen']);
  assert.deepEqual(Object.keys(stored[1]).sort(), ['active', 'durationMinutes', 'id', 'name']);
});

test('6. confirmation prompt cancels on anything other than y/Y, registers on y/Y, and skips prompt with --yes', async () => {
  const sampleJson = JSON.stringify([{ name: 'カット', durationMinutes: 60, priceYen: 5500 }]);

  for (const answer of ['n', 'N', '', '   ', 'yes', 'YES', 'ok']) {
    const store = createInMemoryFirestoreAdapter();
    const io = captureIo();
    const code = await runCli(
      ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json'],
      {
        env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
        readFile: async () => sampleJson,
        createContext: async () => ({
          store,
          checkTenantExists: async () => true,
        }),
        promptConfirm: async () => answer,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    assert.equal(code, 0, `Cancel on "${answer}" should exit cleanly`);
    assert.match(io.out.join('\n'), /キャンセルしました/);
    assert.equal((await store.listMenus('demo-salon')).length, 0, `Must not register on "${answer}"`);
  }

  // Accepts 'Y' with surrounding whitespace
  const storeUpper = createInMemoryFirestoreAdapter();
  const ioUpper = captureIo();
  const codeUpper = await runCli(
    ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json'],
    {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      readFile: async () => sampleJson,
      createContext: async () => ({
        store: storeUpper,
        checkTenantExists: async () => true,
      }),
      promptConfirm: async () => '  Y  ',
      stdout: ioUpper.stdout,
      stderr: ioUpper.stderr,
    },
  );
  assert.equal(codeUpper, 0);
  assert.equal((await storeUpper.listMenus('demo-salon')).length, 1);

  // --yes skips prompt completely
  const storeYes = createInMemoryFirestoreAdapter();
  const ioYes = captureIo();
  let promptCalled = false;
  const codeYes = await runCli(
    ['--env', 'staging', '--store', 'demo-salon', '--file', 'menu.json', '--yes'],
    {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      readFile: async () => sampleJson,
      createContext: async () => ({
        store: storeYes,
        checkTenantExists: async () => true,
      }),
      promptConfirm: async () => {
        promptCalled = true;
        return 'n';
      },
      stdout: ioYes.stdout,
      stderr: ioYes.stderr,
    },
  );
  assert.equal(codeYes, 0);
  assert.equal(promptCalled, false);
  assert.equal((await storeYes.listMenus('demo-salon')).length, 1);
});

test('7. atomicity: failure partway through write or on commit leaves 0 menus persisted', async () => {
  const menus = [
    { name: 'メニュー1', durationMinutes: 30, priceYen: 3000 },
    { name: 'メニュー2', durationMinutes: 60, priceYen: 6000 },
    { name: 'メニュー3', durationMinutes: 90 },
  ];

  // Fail on the 2nd create inside the transaction
  const fsFailMid = createMockFirestore({ failOnCreateCall: 2 });
  fsFailMid.seedDoc('tenants/salon-atomic', {});
  const adapterFailMid = createFirestoreAdapter(fsFailMid);

  await assert.rejects(
    adapterFailMid.importInitialMenus('salon-atomic', menus),
    /Simulated failure on create #2/,
  );
  assert.equal((await adapterFailMid.listMenus('salon-atomic')).length, 0);

  // Fail on transaction commit after all 3 creates were staged
  const fsFailCommit = createMockFirestore({ failOnCommit: true });
  fsFailCommit.seedDoc('tenants/salon-commit', {});
  const adapterFailCommit = createFirestoreAdapter(fsFailCommit);

  const io = captureIo();
  const code = await runCli(
    ['--env', 'staging', '--store', 'salon-commit', '--file', 'menu.json', '--yes'],
    {
      env: { STAGING_GCP_PROJECT_ID: 'refill-staging-001' },
      readFile: async () => JSON.stringify(menus),
      createContext: async () => ({
        store: adapterFailCommit,
        checkTenantExists: async () => true,
      }),
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 1);
  assert.match(io.err.join('\n'), /一括登録に失敗しました/);
  assert.equal((await adapterFailCommit.listMenus('salon-commit')).length, 0);

  // Adapter also enforces 500-write transaction limit directly
  const fsLimit = createMockFirestore();
  fsLimit.seedDoc('tenants/salon-limit', {});
  const adapterLimit = createFirestoreAdapter(fsLimit);
  const overLimit = Array.from({ length: 501 }, (_, i) => ({
    name: `メニュー${i + 1}`,
    durationMinutes: 30,
  }));
  await assert.rejects(
    adapterLimit.importInitialMenus('salon-limit', overLimit),
    (err) => err instanceof InitialMenuImportError && err.code === 'too_many_menus',
  );
  assert.equal((await adapterLimit.listMenus('salon-limit')).length, 0);

  // InMemory adapter: store that exists in Firestore via settings (0 menus) succeeds without tenantExists option
  const inMem = createInMemoryFirestoreAdapter();
  await inMem.setReportSettings('salon-existing-fs', { monthlyPushEnabled: true });
  const imported = await inMem.importInitialMenus('salon-existing-fs', [
    { name: 'カット', durationMinutes: 60, priceYen: 5500 },
    { name: 'カラー', durationMinutes: 90 },
  ]);
  assert.equal(imported.length, 2);
  assert.equal(imported[0].active, true);
  assert.equal('priceYen' in imported[1], false);

  // Direct adapter validation errors
  await assert.rejects(
    inMem.importInitialMenus('salon-existing-fs', []),
    (err) => err instanceof InitialMenuImportError && err.code === 'empty_menus',
  );
  await assert.rejects(
    inMem.importInitialMenus('salon-existing-fs', [{ name: '追加', durationMinutes: 30 }]),
    (err) => err instanceof InitialMenuImportError && err.code === 'menus_already_exist' && err.existingCount === 2,
  );
  await assert.rejects(
    inMem.importInitialMenus('salon-existing-fs', [{ name: '重複', durationMinutes: 30 }, { name: '重複', durationMinutes: 60 }]),
    (err) => err instanceof InitialMenuImportError && err.code === 'invalid_menu',
  );
});
