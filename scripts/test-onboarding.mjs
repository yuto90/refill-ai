import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveLiffConfig } from '../dist/services/liff-config.js';
import { getStaffUserIds } from '../dist/services/staff-auth.js';
import {
  checkTenant,
  isValidLiffId,
  isValidTenantId,
  parseCliArgs,
  parseStaffUserIds,
  resolveTargetConfig,
  resolveTenantConfigNames,
  runCli,
} from './check-tenant.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ONBOARD_SCRIPT = join(REPO_ROOT, 'scripts', 'onboard-tenant.sh');
const CHECK_SCRIPT = join(REPO_ROOT, 'scripts', 'check-tenant.mjs');
const DEPLOY_PUBLIC_SCRIPT = join(REPO_ROOT, 'scripts', 'deploy-staging.sh');
const DEPLOY_WORKER_SCRIPT = join(REPO_ROOT, 'scripts', 'deploy-staging-worker.sh');
const DEPLOY_PROD_PUBLIC_SCRIPT = join(REPO_ROOT, 'scripts', 'deploy-prod.sh');
const DEPLOY_PROD_WORKER_SCRIPT = join(REPO_ROOT, 'scripts', 'deploy-prod-worker.sh');

function createTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'refill-onboarding-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createStatefulMockGcloud(dir, initialState) {
  const stateFile = join(dir, 'gcloud-state.json');
  const callsFile = join(dir, 'gcloud-calls.jsonl');
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(initialState, null, 2));
  writeFileSync(callsFile, '');

  const mockScript = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const stateFile = process.env.MOCK_GCLOUD_STATE;
const callsFile = process.env.MOCK_GCLOUD_CALLS;
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, 'utf8'));

let stdinData = '';
if (!process.stdin.isTTY) {
  try {
    stdinData = readFileSync(0, 'utf8');
  } catch {
    stdinData = '';
  }
}

appendFileSync(callsFile, JSON.stringify({ args, stdinLength: stdinData.length }) + '\\n');

function getFlag(prefix) {
  const found = args.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

function parseDelimitedPairs(raw) {
  let delimiter = ',';
  let body = raw;
  if (raw.startsWith('^') && raw.indexOf('^', 1) > 1) {
    const end = raw.indexOf('^', 1);
    delimiter = raw.slice(1, end);
    body = raw.slice(end + 1);
  }
  const pairs = [];
  for (const part of body.split(delimiter)) {
    const eq = part.indexOf('=');
    if (eq === -1) {
      throw new Error('Malformed key=value pair: ' + part);
    }
    pairs.push([part.slice(0, eq), part.slice(eq + 1)]);
  }
  return pairs;
}

function save() {
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

try {
  if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe') {
    const name = args[3];
    const svc = state.services[name];
    if (!svc) process.exit(1);
    const fmt = getFlag('--format=');
    if (fmt === 'value(status.url)') {
      process.stdout.write((svc.url || '') + '\\n');
    } else if (fmt === 'value(spec.template.spec.serviceAccountName)') {
      process.stdout.write((svc.serviceAccount || '') + '\\n');
    } else if (fmt === 'value(status.latestReadyRevisionName)') {
      process.stdout.write((svc.latestRevision || name + '-00001-abc') + '\\n');
    } else if (fmt === 'json') {
      const envEntries = Object.entries(svc.env || {}).map(([k, v]) => ({ name: k, value: v }));
      process.stdout.write(JSON.stringify({
        status: { url: svc.url },
        spec: {
          template: {
            spec: {
              serviceAccountName: svc.serviceAccount,
              containers: [{ env: envEntries }],
            },
          },
        },
      }) + '\\n');
    } else {
      process.stdout.write(name + '\\n');
    }
    process.exit(0);
  }

  if (args[0] === 'run' && args[1] === 'revisions' && args[2] === 'describe') {
    const fmt = getFlag('--format=');
    if (fmt === 'value(status.imageDigest)') {
      process.stdout.write('asia-northeast1-docker.pkg.dev/fixture/app/img@sha256:' + 'a'.repeat(64) + '\\n');
      process.exit(0);
    }
  }

  if (args[0] === 'run' && ((args[1] === 'services' && args[2] === 'update') || args[1] === 'deploy')) {
    const name = args[1] === 'deploy' ? args[2] : args[3];
    const svc = state.services[name] || { env: {}, secrets: {} };
    state.services[name] = svc;

    // Simulate real Cloud Run semantics: --set-* / --clear-* wipe existing values, --update-* merges.
    if (args.some((a) => a === '--clear-env-vars' || a.startsWith('--set-env-vars='))) {
      svc.env = {};
    }
    if (args.some((a) => a === '--clear-secrets' || a.startsWith('--set-secrets='))) {
      svc.secrets = {};
    }
    const updateEnv = getFlag('--update-env-vars=');
    if (updateEnv) {
      for (const [k, v] of parseDelimitedPairs(updateEnv)) {
        svc.env[k] = v;
      }
    }
    const updateSecrets = getFlag('--update-secrets=');
    if (updateSecrets) {
      for (const [k, v] of parseDelimitedPairs(updateSecrets)) {
        svc.secrets[k] = v;
      }
    }
    save();
    if (args[1] === 'deploy') {
      const fmt = getFlag('--format=');
      if (fmt === 'value(status.latestCreatedRevisionName)') {
        process.stdout.write(name + '-00002-xyz\\n');
      }
    }
    process.exit(0);
  }

  if (args[0] === 'secrets' && args[1] === 'describe') {
    const name = args[2];
    if (!state.secrets[name]) process.exit(1);
    process.stdout.write(name + '\\n');
    process.exit(0);
  }

  if (args[0] === 'secrets' && args[1] === 'create') {
    const name = args[2];
    if (state.secrets[name]) process.exit(1);
    state.secrets[name] = {
      replicationPolicy: getFlag('--replication-policy='),
      locations: getFlag('--locations='),
      versions: [],
      iam: [],
    };
    save();
    process.exit(0);
  }

  if (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'add') {
    const name = args[3];
    const secret = state.secrets[name];
    if (!secret) process.exit(1);
    if (!args.includes('--data-file=-')) {
      process.stderr.write('Expected --data-file=-\\n');
      process.exit(1);
    }
    secret.versions.push(stdinData);
    save();
    const versionNum = secret.versions.length;
    process.stdout.write('projects/123456/secrets/' + name + '/versions/' + versionNum + '\\n');
    process.exit(0);
  }

  if (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'access') {
    const version = args[3];
    const name = getFlag('--secret=');
    const secret = state.secrets[name];
    if (!secret || secret.versions.length === 0) process.exit(1);
    const val = version === 'latest'
      ? secret.versions[secret.versions.length - 1]
      : secret.versions[Number(version) - 1];
    if (val === undefined) process.exit(1);
    process.stdout.write(val);
    process.exit(0);
  }

  if (args[0] === 'secrets' && args[1] === 'add-iam-policy-binding') {
    const name = args[2];
    const secret = state.secrets[name];
    if (!secret) process.exit(1);
    secret.iam.push({
      member: getFlag('--member='),
      role: getFlag('--role='),
    });
    save();
    process.exit(0);
  }

  process.stderr.write('Unhandled mock gcloud args: ' + args.join(' ') + '\\n');
  process.exit(1);
} catch (error) {
  process.stderr.write(String(error) + '\\n');
  process.exit(1);
}
`;

  const gcloudPath = join(binDir, 'gcloud');
  writeFileSync(gcloudPath, mockScript);
  chmodSync(gcloudPath, 0o755);

  // Stub curl to fail immediately if onboard-tenant.sh unexpectedly calls LINE Webhook API.
  const curlStubPath = join(binDir, 'curl');
  writeFileSync(curlStubPath, '#!/usr/bin/env bash\necho "UNEXPECTED_CURL_INVOCATION" >&2\nexit 99\n');
  chmodSync(curlStubPath, 0o755);

  return {
    binDir,
    stateFile,
    callsFile,
    readState: () => JSON.parse(readFileSync(stateFile, 'utf8')),
    readCalls: () =>
      readFileSync(callsFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

function runCommandAsync(command, args, { env, input } = {}) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (status) => {
      resolveResult({
        status,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function renderMockLiffHtml(tenantId, liffId) {
  return [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    '<head><meta charset="utf-8"><title>キャンセル待ち | refill-ai</title></head>',
    '<body>',
    `  <div id="liff-app" class="app-shell" data-tenant-id="${tenantId}" data-liff-id="${liffId}" data-api-base="/api/liff/${tenantId}"></div>`,
    '</body>',
    '</html>',
  ].join('\n');
}

test('validates tenant IDs, LIFF IDs, and resolves LIFF env/secret/path names accurately', () => {
  assert.equal(isValidTenantId('demo-salon'), true);
  assert.equal(isValidTenantId('a'), true);
  assert.equal(isValidTenantId('a' + '0'.repeat(47)), true);
  assert.equal(isValidTenantId('default'), true);

  for (const invalid of ['', 'Demo', '1salon', '-salon', 'salon_a', 'a' + '0'.repeat(48), 'salon a', 'salon\n']) {
    assert.equal(isValidTenantId(invalid), false, `should reject ${JSON.stringify(invalid)}`);
    assert.throws(() => resolveTenantConfigNames(invalid));
  }

  assert.equal(isValidLiffId('2000000000-AbCdEfGh'), true);
  assert.equal(isValidLiffId('1-a'), true);
  for (const invalidLiff of [
    '',
    '2000000000',
    '2000000000-',
    '-AbCdEfGh',
    'abc-AbCdEfGh',
    '2000000000-Ab_Cd',
    '2000000000-Ab-Cd',
    '2000000000-AbCd EfGh',
    'https://liff.line.me/2000000000-AbCdEfGh',
    '2000000000-AbCdEfGh\n',
  ]) {
    assert.equal(isValidLiffId(invalidLiff), false, `should reject LIFF ID ${JSON.stringify(invalidLiff)}`);
  }

  assert.deepEqual(resolveTenantConfigNames('salon-a'), {
    tenantId: 'salon-a',
    isDefault: false,
    tokenEnvVar: 'LINE_TENANT_ACCESS_TOKEN_SALON_A',
    liffIdEnvVar: 'LINE_TENANT_LIFF_ID_SALON_A',
    staffEnvVar: 'LINE_TENANT_STAFF_USER_IDS_SALON_A',
    tokenManagerName: 'line-tenant-access-token-salon-a',
    liffPath: '/liff/salon-a',
    liffMePath: '/api/liff/salon-a/me',
  });

  assert.deepEqual(resolveTenantConfigNames('shop-01-tokyo'), {
    tenantId: 'shop-01-tokyo',
    isDefault: false,
    tokenEnvVar: 'LINE_TENANT_ACCESS_TOKEN_SHOP_01_TOKYO',
    liffIdEnvVar: 'LINE_TENANT_LIFF_ID_SHOP_01_TOKYO',
    staffEnvVar: 'LINE_TENANT_STAFF_USER_IDS_SHOP_01_TOKYO',
    tokenManagerName: 'line-tenant-access-token-shop-01-tokyo',
    liffPath: '/liff/shop-01-tokyo',
    liffMePath: '/api/liff/shop-01-tokyo/me',
  });

  assert.deepEqual(resolveTenantConfigNames('default'), {
    tenantId: 'default',
    isDefault: true,
    tokenEnvVar: 'LINE_CHANNEL_ACCESS_TOKEN',
    liffIdEnvVar: 'LINE_LIFF_ID',
    staffEnvVar: 'LINE_STAFF_USER_IDS',
    tokenManagerName: 'line-channel-access-token',
    liffPath: '/liff/default',
    liffMePath: '/api/liff/default/me',
  });

  assert.deepEqual(parseStaffUserIds(' U1 , U2, U2, U3 '), ['U1', 'U2', 'U3']);
  assert.deepEqual(parseStaffUserIds(' , '), []);
});

test('onboard-tenant.sh validates arguments, --liff-id, rejects default and secret CLI flags, and prints help without gcloud', (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, { services: {}, secrets: {} });
  const env = {
    ...process.env,
    PATH: `${mock.binDir}:${process.env.PATH}`,
    MOCK_GCLOUD_STATE: mock.stateFile,
    MOCK_GCLOUD_CALLS: mock.callsFile,
    GCP_PROJECT_ID: 'fixture-project',
    STAGING_CLOUD_RUN_SERVICE: 'fixture-public',
  };

  // --help succeeds without invoking gcloud
  const helpRes = spawnSync('bash', [ONBOARD_SCRIPT, '--help'], { env, encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /scripts\/onboard-tenant\.sh/);
  assert.match(helpRes.stdout, /--liff-id/);
  assert.match(helpRes.stdout, /チャネルシークレット.*不要/);
  assert.equal(mock.readCalls().length, 0);

  const validLiff = '2000000000-DemoLiff01';
  const invalidInvocations = [
    { args: [], match: /店舗 ID/ },
    { args: ['--liff-id', validLiff, 'default'], match: /default/ },
    { args: ['--liff-id', validLiff, 'Demo-Salon'], match: /店舗 ID/ },
    { args: ['--liff-id', validLiff, '123-salon'], match: /店舗 ID/ },
    { args: ['--liff-id', validLiff, 'salon_a'], match: /店舗 ID/ },
    { args: ['--liff-id', validLiff, 'a'.repeat(49)], match: /店舗 ID/ },
    { args: ['demo-salon'], match: /--liff-id/ },
    { args: ['demo-salon', '--liff-id'], match: /--liff-id には/ },
    { args: ['demo-salon', '--liff-id', 'invalid-liff'], match: /--liff-id の形式が不正/ },
    { args: ['demo-salon', '--liff-id=2000000000-'], match: /--liff-id の形式が不正/ },
    { args: ['demo-salon', '--liff-id=2000000000-Ab_Cd'], match: /--liff-id の形式が不正/ },
    { args: ['demo-salon', '--liff-id=https://liff.line.me/2000000000-AbCd'], match: /--liff-id の形式が不正/ },
    { args: ['demo-salon', '--secret', 'leaked-secret'], match: /コマンド引数で指定できません/ },
    { args: ['demo-salon', '--channel-secret=leaked-secret'], match: /コマンド引数で指定できません/ },
    { args: ['demo-salon', '--token=leaked-token'], match: /コマンド引数で指定できません/ },
    { args: ['demo-salon', '--access-token', 'leaked-token'], match: /コマンド引数で指定できません/ },
    { args: ['demo-salon', '--staff-ids-only'], match: /--staff-ids/ },
    { args: ['demo-salon', '--staff-ids-only', '--staff-ids', 'U1', '--liff-id', validLiff], match: /併用できません/ },
    { args: ['--liff-id', validLiff, 'demo-salon', '--staff-ids', 'U1,U2,U3,U4,U5,U6'], match: /最大 5 名/ },
    { args: ['--liff-id', validLiff, 'demo-salon', '--staff-ids', 'U1,,U2'], match: /空の項目/ },
    { args: ['--liff-id', validLiff, 'demo-salon', '--staff-ids', 'U1,'], match: /空の項目/ },
    { args: ['--liff-id', validLiff, 'demo-salon', '--staff-ids', 'U1|bad'], match: /不正な形式/ },
  ];

  for (const { args, match } of invalidInvocations) {
    const res = spawnSync('bash', [ONBOARD_SCRIPT, ...args], { env, encoding: 'utf8' });
    assert.notEqual(res.status, 0, `expected failure for args: ${args.join(' ')}`);
    assert.match(res.stderr, match, `stderr mismatch for args: ${args.join(' ')}`);
    assert.equal(res.stdout.includes('leaked-secret'), false);
    assert.equal(res.stderr.includes('leaked-secret'), false);
    assert.equal(res.stdout.includes('leaked-token'), false);
    assert.equal(res.stderr.includes('leaked-token'), false);
    assert.equal(res.stderr.includes('U1|bad'), false);
  }
  assert.equal(mock.readCalls().length, 0, 'gcloud must not be called on argument validation failure');
});

test('onboard-tenant.sh provisions access token, dual-service IAM/LIFF ID/staff IDs without channel secret or webhook API, and stays safe on re-run', async (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, {
    services: {
      'fixture-public': {
        url: 'https://fixture-public.run.app',
        serviceAccount: 'refill-runtime@fixture-project.iam.gserviceaccount.com',
        env: {
          APP_ENV: 'staging',
          LINE_TENANT_LIFF_ID_OTHER_SHOP: '2000000099-OtherShop01',
          LINE_TENANT_STAFF_USER_IDS_OTHER_SHOP: 'U_OTHER_1',
        },
        secrets: { LINE_TENANT_ACCESS_TOKEN_OTHER_SHOP: 'line-tenant-access-token-other-shop:4' },
      },
      'refill-staging-smoke': {
        url: 'https://refill-staging-smoke.run.app',
        serviceAccount: 'refill-smoke-worker@fixture-project.iam.gserviceaccount.com',
        env: {
          REFILL_SERVICE_ROLE: 'line-receipt-worker',
          LINE_TENANT_LIFF_ID_OTHER_SHOP: '2000000099-OtherShop01',
          LINE_TENANT_STAFF_USER_IDS_OTHER_SHOP: 'U_OTHER_1',
        },
        secrets: { LINE_TENANT_ACCESS_TOKEN_OTHER_SHOP: 'line-tenant-access-token-other-shop:4' },
      },
    },
    secrets: {},
  });

  const liffIdV1 = '2000000000-DemoSalon01';
  const tokenV1 = 'super-secret-access-token-v1';
  const staffId1 = 'U_STAFF_DEMO_001';
  const staffId2 = 'U_STAFF_DEMO_002';

  const env = {
    ...process.env,
    PATH: `${mock.binDir}:${process.env.PATH}`,
    MOCK_GCLOUD_STATE: mock.stateFile,
    MOCK_GCLOUD_CALLS: mock.callsFile,
    GCP_PROJECT_ID: 'fixture-project',
    GCP_REGION: 'asia-northeast1',
    STAGING_CLOUD_RUN_SERVICE: 'fixture-public',
    STAGING_WORKER_SERVICE: 'refill-staging-smoke',
  };

  // First run: full LIFF onboarding with 2 staff IDs (reads only 1 line: access token; never calls curl)
  const run1 = await runCommandAsync(
    'bash',
    [ONBOARD_SCRIPT, '--liff-id', liffIdV1, 'demo-salon', '--staff-ids', ` ${staffId1} , ${staffId2} `],
    { env, input: `${tokenV1}\n` },
  );
  assert.equal(run1.status, 0, run1.stderr);

  // Tokens and staff IDs must NEVER appear in stdout, stderr, or gcloud args
  const combined1 = `${run1.stdout}\n${run1.stderr}`;
  for (const sensitive of [tokenV1, staffId1, staffId2]) {
    assert.equal(combined1.includes(sensitive), false, `sensitive value leaked to output: ${sensitive}`);
  }
  const calls1 = mock.readCalls();
  for (const call of calls1) {
    const joined = call.args.join(' ');
    assert.equal(joined.includes(tokenV1), false, 'access token must never be passed as CLI arg');
    assert.equal(joined.includes('line-tenant-secret-'), false, 'channel secret must never be provisioned');
    assert.equal(joined.includes('LINE_TENANT_SECRET_'), false, 'channel secret env var must never be set');
  }

  // Output includes LIFF endpoint URL, LIFF URL, and next steps (no webhook URL)
  assert.match(run1.stdout, /https:\/\/fixture-public\.run\.app\/liff\/demo-salon/);
  assert.match(run1.stdout, /https:\/\/liff\.line\.me\/2000000000-DemoSalon01/);
  assert.match(run1.stdout, /setup-richmenu\.mjs --tenant demo-salon --liff-id 2000000000-DemoSalon01/);
  assert.match(run1.stdout, /check-tenant\.mjs demo-salon/);
  assert.match(run1.stdout, /件数: 2 名/);
  assert.equal(run1.stdout.includes('/webhook/line'), false);

  // Verify mocked GCP state: ONLY access token secret created, IAM granted to BOTH public and worker SAs
  const state1 = mock.readState();
  assert.deepEqual(Object.keys(state1.secrets), ['line-tenant-access-token-demo-salon']);
  assert.equal(state1.secrets['line-tenant-access-token-demo-salon'].replicationPolicy, 'user-managed');
  assert.equal(state1.secrets['line-tenant-access-token-demo-salon'].locations, 'asia-northeast1');
  assert.deepEqual(state1.secrets['line-tenant-access-token-demo-salon'].versions, [tokenV1]);
  assert.deepEqual(state1.secrets['line-tenant-access-token-demo-salon'].iam, [
    {
      member: 'serviceAccount:refill-runtime@fixture-project.iam.gserviceaccount.com',
      role: 'roles/secretmanager.secretAccessor',
    },
    {
      member: 'serviceAccount:refill-smoke-worker@fixture-project.iam.gserviceaccount.com',
      role: 'roles/secretmanager.secretAccessor',
    },
  ]);

  // Verify BOTH public and worker services have token ref, LIFF ID, and staff IDs, with other tenant preserved
  for (const serviceName of ['fixture-public', 'refill-staging-smoke']) {
    const svc = state1.services[serviceName];
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON, 'line-tenant-access-token-demo-salon:1');
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_OTHER_SHOP, 'line-tenant-access-token-other-shop:4');
    assert.equal(svc.secrets.LINE_TENANT_SECRET_DEMO_SALON, undefined);
    assert.equal(svc.env.LINE_TENANT_LIFF_ID_DEMO_SALON, liffIdV1);
    assert.equal(svc.env.LINE_TENANT_LIFF_ID_OTHER_SHOP, '2000000099-OtherShop01');
    assert.deepEqual(resolveLiffConfig('demo-salon', svc.env), {
      tenantId: 'demo-salon',
      liffId: liffIdV1,
      loginChannelId: '2000000000',
    });
    assert.deepEqual([...getStaffUserIds('demo-salon', svc.env)], [staffId1, staffId2]);
    assert.equal(svc.env.LINE_TENANT_STAFF_USER_IDS_OTHER_SHOP, 'U_OTHER_1');
  }

  // Second run (re-run): rotates token to version 2 & updates LIFF ID on both services without deleting staff IDs or other tenants
  const liffIdV2 = '2000000000-DemoSalon02';
  const tokenV2 = 'super-secret-access-token-v2';
  const run2 = await runCommandAsync('bash', [ONBOARD_SCRIPT, `--liff-id=${liffIdV2}`, 'demo-salon'], {
    env,
    input: `${tokenV2}\n`,
  });
  assert.equal(run2.status, 0, run2.stderr);

  const state2 = mock.readState();
  assert.deepEqual(state2.secrets['line-tenant-access-token-demo-salon'].versions, [tokenV1, tokenV2]);
  for (const serviceName of ['fixture-public', 'refill-staging-smoke']) {
    const svc = state2.services[serviceName];
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON, 'line-tenant-access-token-demo-salon:2');
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_OTHER_SHOP, 'line-tenant-access-token-other-shop:4');
    assert.equal(svc.env.LINE_TENANT_LIFF_ID_DEMO_SALON, liffIdV2);
    // Existing staff IDs remain intact when --staff-ids is omitted on re-run
    assert.deepEqual([...getStaffUserIds('demo-salon', svc.env)], [staffId1, staffId2]);
  }

  // Third run: --staff-ids-only updates BOTH public & worker staff IDs and does not touch Secret Manager or LIFF ID
  const staffId3 = 'U_STAFF_DEMO_003';
  const callsBeforeStaffOnly = mock.readCalls().length;
  const run3 = await runCommandAsync(
    'bash',
    [ONBOARD_SCRIPT, 'demo-salon', '--staff-ids-only', '--staff-ids', `${staffId1},${staffId3}`],
    { env },
  );
  assert.equal(run3.status, 0, run3.stderr);
  assert.equal(run3.stdout.includes(staffId1), false);
  assert.equal(run3.stdout.includes(staffId3), false);
  assert.match(run3.stdout, /登録件数: 2 名/);

  const newCalls = mock.readCalls().slice(callsBeforeStaffOnly);
  assert.equal(newCalls.length, 2);
  assert.deepEqual(newCalls[0].args.slice(0, 4), ['run', 'services', 'update', 'fixture-public']);
  assert.deepEqual(newCalls[1].args.slice(0, 4), ['run', 'services', 'update', 'refill-staging-smoke']);

  const state3 = mock.readState();
  for (const serviceName of ['fixture-public', 'refill-staging-smoke']) {
    const svc = state3.services[serviceName];
    assert.deepEqual([...getStaffUserIds('demo-salon', svc.env)], [staffId1, staffId3]);
    assert.equal(svc.env.LINE_TENANT_LIFF_ID_DEMO_SALON, liffIdV2);
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON, 'line-tenant-access-token-demo-salon:2');
    assert.equal(svc.env.LINE_TENANT_STAFF_USER_IDS_OTHER_SHOP, 'U_OTHER_1');
  }
});

test('onboard-tenant.sh supports --env prod safely and blocks staging/prod misfires before gcloud', async (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, {
    services: {
      'refill-prod-api': {
        url: 'https://refill-prod-api.run.app',
        serviceAccount: 'refill-runtime@refill-prod-fixture.iam.gserviceaccount.com',
        env: {
          APP_ENV: 'prod',
          LINE_TENANT_LIFF_ID_EXISTING_SHOP: '2000000010-Existing01',
          LINE_TENANT_STAFF_USER_IDS_EXISTING_SHOP: 'U_EXISTING_1',
        },
        secrets: { LINE_TENANT_ACCESS_TOKEN_EXISTING_SHOP: 'line-tenant-access-token-existing-shop:3' },
      },
      'refill-prod-line-worker': {
        url: 'https://refill-prod-line-worker.run.app',
        serviceAccount: 'refill-line-worker@refill-prod-fixture.iam.gserviceaccount.com',
        env: {
          REFILL_SERVICE_ROLE: 'line-receipt-worker',
          APP_ENV: 'prod',
          LINE_TENANT_LIFF_ID_EXISTING_SHOP: '2000000010-Existing01',
          LINE_TENANT_STAFF_USER_IDS_EXISTING_SHOP: 'U_EXISTING_1',
        },
        secrets: { LINE_TENANT_ACCESS_TOKEN_EXISTING_SHOP: 'line-tenant-access-token-existing-shop:3' },
      },
    },
    secrets: {},
  });

  const baseEnv = {
    PATH: `${mock.binDir}:${process.env.PATH}`,
    MOCK_GCLOUD_STATE: mock.stateFile,
    MOCK_GCLOUD_CALLS: mock.callsFile,
  };
  const prodLiffId = '2000000020-ProdSalon1';

  // Misfire guards: ALL must fail before calling gcloud
  const misfireCases = [
    {
      name: 'invalid --env value',
      args: ['--env', 'production', '--liff-id', prodLiffId, 'salon-prod'],
      env: { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-fixture', PROD_CLOUD_RUN_SERVICE: 'refill-prod-api', PROD_WORKER_SERVICE: 'refill-prod-line-worker' },
      match: /staging または prod/,
    },
    {
      name: 'implicit staging rejected when PROD_* env vars are set',
      args: ['--liff-id', prodLiffId, 'salon-prod'],
      env: { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-fixture', PROD_CLOUD_RUN_SERVICE: 'refill-prod-api', PROD_WORKER_SERVICE: 'refill-prod-line-worker' },
      match: /誤爆防止.*PROD_\*/,
    },
    {
      name: 'staging rejects prod project name',
      args: ['--env', 'staging', '--project', 'refill-prod-fixture', '--public-service', 'refill-staging-api', '--liff-id', prodLiffId, 'salon-prod'],
      env: baseEnv,
      match: /誤爆防止.*--env staging/,
    },
    {
      name: 'staging rejects prod public service name',
      args: ['--env', 'staging', '--project', 'refill-staging-fixture', '--public-service', 'refill-prod-api', '--liff-id', prodLiffId, 'salon-prod'],
      env: baseEnv,
      match: /誤爆防止.*--env staging/,
    },
    {
      name: 'prod rejects staging project name',
      args: ['--env', 'prod', '--project', 'refill-staging-fixture', '--public-service', 'refill-prod-api', '--worker-service', 'refill-prod-line-worker', '--liff-id', prodLiffId, 'salon-prod'],
      env: baseEnv,
      match: /誤爆防止.*--env prod/,
    },
    {
      name: 'prod rejects smoke worker service name',
      args: ['--env', 'prod', '--project', 'refill-prod-fixture', '--public-service', 'refill-prod-api', '--worker-service', 'refill-staging-smoke', '--liff-id', prodLiffId, 'salon-prod'],
      env: baseEnv,
      match: /誤爆防止.*--env prod/,
    },
    {
      name: 'prod requires explicit worker service (no refill-staging-smoke fallback)',
      args: ['--env', 'prod', '--liff-id', prodLiffId, 'salon-prod'],
      env: { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-fixture', PROD_CLOUD_RUN_SERVICE: 'refill-prod-api' },
      match: /PROD_WORKER_SERVICE/,
    },
    {
      name: 'prod requires explicit public service (no STAGING_CLOUD_RUN_SERVICE fallback)',
      args: ['--env', 'prod', '--liff-id', prodLiffId, 'salon-prod'],
      env: { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-fixture', PROD_WORKER_SERVICE: 'refill-prod-line-worker', STAGING_CLOUD_RUN_SERVICE: 'refill-staging-api' },
      match: /PROD_CLOUD_RUN_SERVICE/,
    },
    {
      name: 'prod --staff-ids-only also requires explicit public service',
      args: ['--env', 'prod', '--project', 'refill-prod-fixture', '--worker-service', 'refill-prod-line-worker', 'salon-prod', '--staff-ids-only', '--staff-ids', 'U_PROD_STAFF_01'],
      env: baseEnv,
      match: /PROD_CLOUD_RUN_SERVICE/,
    },
    {
      name: 'prod refuses ambiguous GCP_PROJECT_ID when STAGING_* env vars remain',
      args: ['--env', 'prod', '--liff-id', prodLiffId, 'salon-prod'],
      env: { ...baseEnv, GCP_PROJECT_ID: 'my-shared-name', STAGING_CLOUD_RUN_SERVICE: 'refill-staging-api', PROD_CLOUD_RUN_SERVICE: 'refill-prod-api', PROD_WORKER_SERVICE: 'refill-prod-line-worker' },
      match: /誤爆防止.*staging 用の環境変数/,
    },
    {
      name: 'identical public and worker service names rejected',
      args: ['--env', 'prod', '--project', 'refill-prod-fixture', '--public-service', 'refill-prod-api', '--worker-service', 'refill-prod-api', '--liff-id', prodLiffId, 'salon-prod'],
      env: baseEnv,
      match: /同じ値は指定できません/,
    },
  ];

  for (const scenario of misfireCases) {
    const res = spawnSync('bash', [ONBOARD_SCRIPT, ...scenario.args], { env: scenario.env, encoding: 'utf8' });
    assert.notEqual(res.status, 0, `expected failure for ${scenario.name}`);
    assert.match(res.stderr, scenario.match, `stderr mismatch for ${scenario.name}: ${res.stderr}`);
  }
  assert.equal(mock.readCalls().length, 0, 'gcloud must not be called on any misfire rejection');

  // Full prod onboarding succeeds cleanly and configures BOTH public and worker services
  const prodToken = 'prod-token-value-888';
  const prodStaff = 'U_PROD_STAFF_01';
  const prodEnv = {
    ...baseEnv,
    PROD_GCP_PROJECT_ID: 'refill-prod-fixture',
    PROD_CLOUD_RUN_SERVICE: 'refill-prod-api',
    PROD_WORKER_SERVICE: 'refill-prod-line-worker',
    // Even if leftover staging env vars exist in shell, explicit PROD_GCP_PROJECT_ID + --env prod targets prod only.
    STAGING_CLOUD_RUN_SERVICE: 'refill-staging-api',
    STAGING_WORKER_SERVICE: 'refill-staging-smoke',
  };

  const fullRun = await runCommandAsync(
    'bash',
    [ONBOARD_SCRIPT, '--env', 'prod', '--liff-id', prodLiffId, 'salon-prod', '--staff-ids', prodStaff],
    { env: prodEnv, input: `${prodToken}\n` },
  );
  assert.equal(fullRun.status, 0, fullRun.stderr);
  assert.match(fullRun.stdout, /対象環境: prod/);
  assert.match(fullRun.stdout, /GCP プロジェクト: refill-prod-fixture/);
  assert.match(fullRun.stdout, /https:\/\/refill-prod-api\.run\.app\/liff\/salon-prod/);
  assert.match(fullRun.stdout, /https:\/\/liff\.line\.me\/2000000020-ProdSalon1/);
  assert.match(fullRun.stdout, /check-tenant\.mjs --env prod/);
  assert.match(fullRun.stdout, /onboard-tenant\.sh --env prod/);
  for (const sensitive of [prodToken, prodStaff]) {
    assert.equal(`${fullRun.stdout}\n${fullRun.stderr}`.includes(sensitive), false);
  }

  const prodState = mock.readState();
  assert.deepEqual(Object.keys(prodState.secrets), ['line-tenant-access-token-salon-prod']);
  assert.deepEqual(prodState.secrets['line-tenant-access-token-salon-prod'].iam, [
    {
      member: 'serviceAccount:refill-runtime@refill-prod-fixture.iam.gserviceaccount.com',
      role: 'roles/secretmanager.secretAccessor',
    },
    {
      member: 'serviceAccount:refill-line-worker@refill-prod-fixture.iam.gserviceaccount.com',
      role: 'roles/secretmanager.secretAccessor',
    },
  ]);

  for (const serviceName of ['refill-prod-api', 'refill-prod-line-worker']) {
    const svc = prodState.services[serviceName];
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_SALON_PROD, 'line-tenant-access-token-salon-prod:1');
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_EXISTING_SHOP, 'line-tenant-access-token-existing-shop:3');
    assert.equal(svc.env.LINE_TENANT_LIFF_ID_SALON_PROD, prodLiffId);
    assert.equal(svc.env.LINE_TENANT_LIFF_ID_EXISTING_SHOP, '2000000010-Existing01');
    assert.deepEqual([...getStaffUserIds('salon-prod', svc.env)], [prodStaff]);
    assert.equal(svc.env.LINE_TENANT_STAFF_USER_IDS_EXISTING_SHOP, 'U_EXISTING_1');
  }

  // Verify every gcloud call used the prod project
  for (const call of mock.readCalls()) {
    assert.equal(call.args.includes('--project=refill-prod-fixture'), true, `expected prod project in ${call.args.join(' ')}`);
  }

  // --staff-ids-only in prod mode updates BOTH public and worker services
  const prodStaff2 = 'U_PROD_STAFF_02';
  const staffOnlyRun = await runCommandAsync(
    'bash',
    [
      ONBOARD_SCRIPT,
      '--env=prod',
      '--project=refill-prod-fixture',
      '--public-service=refill-prod-api',
      '--worker-service=refill-prod-line-worker',
      'salon-prod',
      '--staff-ids-only',
      '--staff-ids',
      `${prodStaff},${prodStaff2}`,
    ],
    { env: baseEnv },
  );
  assert.equal(staffOnlyRun.status, 0, staffOnlyRun.stderr);
  assert.match(staffOnlyRun.stdout, /対象環境: prod/);
  assert.match(staffOnlyRun.stdout, /check-tenant\.mjs --env prod/);
  assert.equal(staffOnlyRun.stdout.includes(prodStaff2), false);

  const stateAfterStaff = mock.readState();
  for (const serviceName of ['refill-prod-api', 'refill-prod-line-worker']) {
    assert.deepEqual(
      [...getStaffUserIds('salon-prod', stateAfterStaff.services[serviceName].env)],
      [prodStaff, prodStaff2],
    );
  }
});

test('check-tenant.mjs validates CLI args and reports 7 LIFF checks (PASS / FAIL / SKIP) with secret redaction', async () => {
  // CLI arg validation
  assert.deepEqual(parseCliArgs(['--help']), { help: true });
  assert.deepEqual(parseCliArgs(['demo-salon']), { help: false, tenantId: 'demo-salon' });
  assert.throws(() => parseCliArgs([]), /店舗 ID/);
  assert.throws(() => parseCliArgs(['Bad_Tenant']), /店舗 ID/);
  assert.throws(() => parseCliArgs(['demo-salon', '--secret', 'abc']), /コマンド引数で指定できません/);
  assert.throws(() => parseCliArgs(['demo-salon', '--token=xyz']), /コマンド引数で指定できません/);

  const liffId = '2000000000-DemoSalon01';
  const token = 'check-access-token-67890';
  const staff1 = 'U_CHECK_STAFF_111';
  const staff2 = 'U_CHECK_STAFF_222';
  const staffOther = 'U_CHECK_STAFF_999';
  const publicBase = 'https://staging.example.run.app';
  const lineBase = 'https://api.line.example';

  function makeMockEnv({
    healthStatus = 200,
    healthBody = { status: 'ok' },
    liffPageStatus = 200,
    liffPageContentType = 'text/html; charset=utf-8',
    liffPageHtml = renderMockLiffHtml('demo-salon', liffId),
    liffMeStatus = 401,
    botInfoStatus = 200,
    defaultRichMenuStatus = 200,
    defaultRichMenuBody = { richMenuId: 'richmenu-abc123' },
    richMenuDetailStatus = 200,
    richMenuDetailBody = {
      richMenuId: 'richmenu-abc123',
      name: 'refill-ai:demo-salon',
      size: { width: 2500, height: 843 },
      areas: [
        {
          bounds: { x: 0, y: 0, width: 2500, height: 843 },
          action: { type: 'uri', label: 'キャンセル待ち', uri: `https://liff.line.me/${liffId}?tab=register` },
        },
      ],
    },
    publicLiffEnvValue = liffId,
    workerLiffEnvValue = liffId,
    publicStaffEnvValue = `${staff1},${staff2}`,
    workerStaffEnvValue = `${staff1},${staff2}`,
    hasTokenInSm = true,
    failPublicDescribe = false,
    failWorkerDescribe = false,
  } = {}) {
    const fetchMock = async (url, init = {}) => {
      const target = String(url);
      if (target === `${publicBase}/health`) {
        return new Response(JSON.stringify(healthBody), {
          status: healthStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (target === `${publicBase}/liff/demo-salon`) {
        return new Response(liffPageHtml, {
          status: liffPageStatus,
          headers: { 'Content-Type': liffPageContentType },
        });
      }
      if (target === `${publicBase}/api/liff/demo-salon/me`) {
        assert.equal(init.headers?.Authorization, undefined, 'check 3 must send unauthenticated request');
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: liffMeStatus });
      }
      if (target === `${lineBase}/v2/bot/info`) {
        assert.equal(init.headers?.Authorization, `Bearer ${token}`);
        return new Response(JSON.stringify({ userId: 'U_BOT_INTERNAL_ID', displayName: 'Demo' }), {
          status: botInfoStatus,
        });
      }
      if (target === `${lineBase}/v2/bot/user/all/richmenu`) {
        assert.equal(init.headers?.Authorization, `Bearer ${token}`);
        return new Response(JSON.stringify(defaultRichMenuBody), { status: defaultRichMenuStatus });
      }
      if (target === `${lineBase}/v2/bot/richmenu/richmenu-abc123`) {
        assert.equal(init.headers?.Authorization, `Bearer ${token}`);
        return new Response(JSON.stringify(richMenuDetailBody), { status: richMenuDetailStatus });
      }
      throw new Error(`Unexpected URL: ${target}`);
    };

    const execGcloudMock = async (args) => {
      if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe' && args[3] === 'fixture-public') {
        if (failPublicDescribe) throw new Error('DESCRIBE_PUBLIC_FAILED');
        const envList = [];
        if (publicLiffEnvValue !== null) {
          envList.push({ name: 'LINE_TENANT_LIFF_ID_DEMO_SALON', value: publicLiffEnvValue });
        }
        if (publicStaffEnvValue !== null) {
          envList.push({ name: 'LINE_TENANT_STAFF_USER_IDS_DEMO_SALON', value: publicStaffEnvValue });
        }
        return JSON.stringify({
          status: { url: publicBase },
          spec: { template: { spec: { containers: [{ env: envList }] } } },
        });
      }
      if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe' && args[3] === 'refill-staging-smoke') {
        if (failWorkerDescribe) throw new Error('DESCRIBE_WORKER_FAILED');
        const envList = [];
        if (workerLiffEnvValue !== null) {
          envList.push({ name: 'LINE_TENANT_LIFF_ID_DEMO_SALON', value: workerLiffEnvValue });
        }
        if (workerStaffEnvValue !== null) {
          envList.push({ name: 'LINE_TENANT_STAFF_USER_IDS_DEMO_SALON', value: workerStaffEnvValue });
        }
        return JSON.stringify({
          status: { url: 'https://refill-staging-smoke.example.run.app' },
          spec: { template: { spec: { containers: [{ env: envList }] } } },
        });
      }
      if (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'access') {
        const secretArg = args.find((a) => a.startsWith('--secret='));
        if (secretArg === '--secret=line-tenant-access-token-demo-salon' && hasTokenInSm) return token;
        throw new Error('NOT_FOUND');
      }
      throw new Error(`Unexpected gcloud args: ${args.join(' ')}`);
    };

    return {
      env: {
        GCP_PROJECT_ID: 'fixture-project',
        GCP_REGION: 'asia-northeast1',
        STAGING_CLOUD_RUN_SERVICE: 'fixture-public',
        STAGING_WORKER_SERVICE: 'refill-staging-smoke',
        LINE_API_BASE_URL: lineBase,
      },
      fetch: fetchMock,
      execGcloud: execGcloudMock,
    };
  }

  // Case 1: All 7 checks PASS -> exit 0, no token/staffId/botUserId leaked
  {
    const out = [];
    const err = [];
    const code = await runCli(['demo-salon'], {
      ...makeMockEnv(),
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    assert.equal(code, 0);
    assert.equal(err.length, 0);
    const text = out.join('\n');
    assert.match(text, /結果: PASS 7 \/ FAIL 0 \/ SKIP 0/);
    assert.match(text, /公開・ワーカー双方で設定・一致（2 名）/);
    assert.match(text, /URI 型 LIFF URL 確認済み \(richmenu-abc123, 1 エリア\)/);
    for (const sensitive of [token, staff1, staff2, 'U_BOT_INTERNAL_ID']) {
      assert.equal(text.includes(sensitive), false, `sensitive value leaked: ${sensitive}`);
    }
  }

  // Case 2: Optional rich menu (404) and unset staff IDs are SKIP (warnings), still exits 0
  {
    const out = [];
    const code = await runCli(['demo-salon'], {
      ...makeMockEnv({
        defaultRichMenuStatus: 404,
        defaultRichMenuBody: {},
        publicStaffEnvValue: null,
        workerStaffEnvValue: null,
      }),
      stdout: (line) => out.push(line),
      stderr: () => {},
    });
    assert.equal(code, 0);
    const text = out.join('\n');
    assert.match(text, /\[SKIP\] 5\. 既定リッチメニュー設定確認.*警告/);
    assert.match(text, /\[SKIP\] 7\. 公開＆ワーカー LINE_TENANT_STAFF_USER_IDS_DEMO_SALON.*警告/);
    assert.match(text, /結果: PASS 5 \/ FAIL 0 \/ SKIP 2/);
  }

  // Case 3: Custom store rich menu with mixed actions including a matching LIFF URI button passes
  {
    const report = await checkTenant(
      'demo-salon',
      makeMockEnv({
        richMenuDetailBody: {
          richMenuId: 'richmenu-abc123',
          name: 'custom-salon-menu',
          areas: [
            { action: { type: 'message', text: '営業時間' } },
            { action: { type: 'uri', uri: `https://liff.line.me/${liffId}?tab=register` } },
          ],
        },
      }),
    );
    assert.equal(report.hasFailures, false);
    assert.equal(report.results.find((r) => r.id === 'default_richmenu')?.status, 'PASS');
  }

  // Case 3b: Custom 1-button store rich menu pointing directly to the tenant LIFF URL passes
  {
    const report = await checkTenant(
      'demo-salon',
      makeMockEnv({
        richMenuDetailBody: {
          richMenuId: 'richmenu-abc123',
          name: 'custom-1btn-menu',
          size: { width: 2500, height: 843 },
          areas: [
            {
              bounds: { x: 0, y: 0, width: 2500, height: 843 },
              action: { type: 'uri', label: 'キャンセル待ち', uri: `https://liff.line.me/${liffId}?tab=register` },
            },
          ],
        },
      }),
    );
    assert.equal(report.hasFailures, false);
    const richMenuResult = report.results.find((r) => r.id === 'default_richmenu');
    assert.equal(richMenuResult?.status, 'PASS');
    assert.match(richMenuResult?.reason ?? '', /1 エリア/);
  }

  // Case 4: Individual FAIL scenarios return exit 1 without leaking secrets
  const failScenarios = [
    { name: 'health 503', opts: { healthStatus: 503 }, failId: 'health' },
    { name: 'liff page 404', opts: { liffPageStatus: 404, liffPageHtml: 'Not Found' }, failId: 'liff_page' },
    { name: 'liff page non-html', opts: { liffPageContentType: 'application/json', liffPageHtml: '{}' }, failId: 'liff_page' },
    { name: 'liff page missing data-liff-id', opts: { liffPageHtml: '<html><body>hello</body></html>' }, failId: 'liff_page' },
    {
      name: 'liff page embedded LIFF ID mismatch',
      opts: { liffPageHtml: renderMockLiffHtml('demo-salon', '2000000099-WrongId01') },
      failId: 'liff_page',
    },
    {
      name: 'liff page embedded tenant ID mismatch',
      opts: { liffPageHtml: renderMockLiffHtml('other-salon', liffId) },
      failId: 'liff_page',
    },
    { name: 'liff me returns 200 instead of 401', opts: { liffMeStatus: 200 }, failId: 'liff_me_unauth' },
    { name: 'liff me returns 404 instead of 401', opts: { liffMeStatus: 404 }, failId: 'liff_me_unauth' },
    { name: 'bot info 401', opts: { botInfoStatus: 401 }, failId: 'token_info' },
    { name: 'missing access token', opts: { hasTokenInSm: false }, failId: 'token_info' },
    {
      name: 'managed richmenu still uses legacy message action',
      opts: {
        richMenuDetailBody: {
          richMenuId: 'richmenu-abc123',
          name: 'refill-ai:demo-salon',
          areas: [{ action: { type: 'message', text: 'キャンセル待ち' } }],
        },
      },
      failId: 'default_richmenu',
    },
    {
      name: 'custom richmenu has non-LIFF URI only',
      opts: {
        richMenuDetailBody: {
          richMenuId: 'richmenu-abc123',
          name: 'custom-salon-menu',
          areas: [{ action: { type: 'uri', uri: 'https://example.com/reserve' } }],
        },
      },
      failId: 'default_richmenu',
    },
    {
      name: 'richmenu LIFF URI points to different LIFF ID',
      opts: {
        richMenuDetailBody: {
          richMenuId: 'richmenu-abc123',
          name: 'refill-ai:demo-salon',
          areas: [{ action: { type: 'uri', uri: 'https://liff.line.me/2000000099-WrongLiff?tab=register' } }],
        },
      },
      failId: 'default_richmenu',
    },
    {
      name: 'LIFF ID missing on both services',
      opts: { publicLiffEnvValue: null, workerLiffEnvValue: null },
      failId: 'liff_id_config',
    },
    {
      name: 'LIFF ID missing on worker only',
      opts: { workerLiffEnvValue: null },
      failId: 'liff_id_config',
    },
    {
      name: 'LIFF ID mismatch between public and worker',
      opts: { workerLiffEnvValue: '2000000099-OtherLiff1' },
      failId: 'liff_id_config',
    },
    {
      name: 'staff IDs set on public only (worker empty)',
      opts: { workerStaffEnvValue: null },
      failId: 'staff_ids_config',
    },
    {
      name: 'staff IDs set on worker only (public empty)',
      opts: { publicStaffEnvValue: null },
      failId: 'staff_ids_config',
    },
    {
      name: 'staff IDs mismatch between public and worker',
      opts: { publicStaffEnvValue: `${staff1},${staff2}`, workerStaffEnvValue: `${staff1},${staffOther}` },
      failId: 'staff_ids_config',
    },
    {
      name: 'worker describe failure fails LIFF ID config',
      opts: { failWorkerDescribe: true },
      failId: 'liff_id_config',
    },
  ];

  for (const scenario of failScenarios) {
    const mockDeps = makeMockEnv(scenario.opts);
    const report = await checkTenant('demo-salon', mockDeps);
    assert.equal(report.hasFailures, true, `expected failure for ${scenario.name}`);
    const item = report.results.find((r) => r.id === scenario.failId);
    assert.equal(item?.status, 'FAIL', `expected ${scenario.failId} to FAIL in ${scenario.name}`);

    const out = [];
    const code = await runCli(['demo-salon'], {
      ...mockDeps,
      stdout: (line) => out.push(line),
      stderr: () => {},
    });
    assert.equal(code, 1, `expected exit code 1 for ${scenario.name}`);
    const text = out.join('\n');
    for (const sensitive of [token, staff1, staff2, staffOther]) {
      assert.equal(text.includes(sensitive), false, `sensitive leaked in ${scenario.name}: ${sensitive}`);
    }
  }
});

test('check-tenant.mjs CLI exits non-zero on unregistered tenant without leaking secrets', () => {
  const res = spawnSync(process.execPath, [CHECK_SCRIPT, 'unregistered-test'], {
    env: {
      PATH: process.env.PATH,
      LINE_TENANT_SECRET_OTHER: 'other-secret-should-not-leak',
      LINE_TENANT_ACCESS_TOKEN_OTHER: 'other-token-should-not-leak',
      LINE_TENANT_STAFF_USER_IDS_OTHER: 'U_OTHER_STAFF_LEAK_CHECK',
    },
    encoding: 'utf8',
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[FAIL\]/);
  assert.equal(res.stdout.includes('other-secret-should-not-leak'), false);
  assert.equal(res.stdout.includes('other-token-should-not-leak'), false);
  assert.equal(res.stdout.includes('U_OTHER_STAFF_LEAK_CHECK'), false);
});

test('check-tenant.mjs supports --env prod, explicit target flags, and misfire guards', async () => {
  assert.deepEqual(
    parseCliArgs([
      '--env',
      'prod',
      '--project',
      'refill-prod-fixture',
      '--region=asia-northeast1',
      '--public-service',
      'refill-prod-api',
      '--worker-service=refill-prod-line-worker',
      '--base-url',
      'https://refill-prod-api.run.app',
      'salon-prod',
    ]),
    {
      help: false,
      tenantId: 'salon-prod',
      env: 'prod',
      project: 'refill-prod-fixture',
      region: 'asia-northeast1',
      publicService: 'refill-prod-api',
      workerService: 'refill-prod-line-worker',
      baseUrl: 'https://refill-prod-api.run.app',
    },
  );
  assert.throws(() => parseCliArgs(['--env', 'production', 'salon-prod']), /staging または prod/);
  assert.throws(() => parseCliArgs(['--env']), /値を指定/);

  // Misfire guards on resolveTargetConfig
  assert.throws(
    () => resolveTargetConfig({ env: { PROD_GCP_PROJECT_ID: 'refill-prod-fixture' } }),
    /誤爆防止.*PROD_\*/,
  );
  assert.throws(
    () => resolveTargetConfig({ targetEnv: 'staging', projectId: 'refill-prod-fixture', env: {} }),
    /誤爆防止.*--env staging/,
  );
  assert.throws(
    () =>
      resolveTargetConfig({
        targetEnv: 'prod',
        projectId: 'refill-staging-fixture',
        publicService: 'refill-prod-api',
        workerService: 'refill-prod-line-worker',
        env: {},
      }),
    /誤爆防止.*--env prod/,
  );
  assert.throws(
    () =>
      resolveTargetConfig({
        targetEnv: 'prod',
        projectId: 'refill-prod-fixture',
        publicService: 'refill-prod-api',
        workerService: 'refill-staging-smoke',
        env: {},
      }),
    /誤爆防止.*--env prod/,
  );
  assert.throws(
    () =>
      resolveTargetConfig({
        targetEnv: 'prod',
        projectId: 'refill-prod-fixture',
        publicService: 'refill-prod-api',
        env: {},
      }),
    /PROD_WORKER_SERVICE/,
  );
  assert.throws(
    () =>
      resolveTargetConfig({
        targetEnv: 'prod',
        projectId: 'refill-prod-fixture',
        workerService: 'refill-prod-line-worker',
        env: {},
      }),
    /PROD_CLOUD_RUN_SERVICE/,
  );
  assert.throws(
    () =>
      resolveTargetConfig({
        targetEnv: 'prod',
        env: {
          GCP_PROJECT_ID: 'ambiguous-project',
          STAGING_CLOUD_RUN_SERVICE: 'refill-staging-api',
          PROD_CLOUD_RUN_SERVICE: 'refill-prod-api',
          PROD_WORKER_SERVICE: 'refill-prod-line-worker',
        },
      }),
    /誤爆防止.*staging 用の環境変数/,
  );
  assert.throws(
    () =>
      resolveTargetConfig({
        targetEnv: 'prod',
        projectId: 'refill-prod-fixture',
        publicService: 'refill-prod-api',
        workerService: 'refill-prod-api',
        env: {},
      }),
    /同じ値は指定できません/,
  );

  // Full 7/7 PASS against mocked prod environment
  const prodLiffId = '2000000020-ProdSalon1';
  const token = 'prod-check-token-xyz';
  const staff = 'U_PROD_CHECK_STAFF_1';
  const prodBase = 'https://refill-prod-api.example.run.app';
  const lineBase = 'https://api.line.example';
  const gcloudCalls = [];

  const fetchMock = async (url, init = {}) => {
    const target = String(url);
    if (target === `${prodBase}/health`) {
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    }
    if (target === `${prodBase}/liff/salon-prod`) {
      return new Response(renderMockLiffHtml('salon-prod', prodLiffId), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (target === `${prodBase}/api/liff/salon-prod/me`) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    if (target === `${lineBase}/v2/bot/info`) {
      assert.equal(init.headers?.Authorization, `Bearer ${token}`);
      return new Response(JSON.stringify({ userId: 'U_PROD_BOT' }), { status: 200 });
    }
    if (target === `${lineBase}/v2/bot/user/all/richmenu`) {
      return new Response(JSON.stringify({ richMenuId: 'richmenu-prod-01' }), { status: 200 });
    }
    if (target === `${lineBase}/v2/bot/richmenu/richmenu-prod-01`) {
      return new Response(
        JSON.stringify({
          richMenuId: 'richmenu-prod-01',
          name: 'refill-ai:salon-prod',
          size: { width: 2500, height: 843 },
          areas: [
            {
              bounds: { x: 0, y: 0, width: 2500, height: 843 },
              action: { type: 'uri', label: 'キャンセル待ち', uri: `https://liff.line.me/${prodLiffId}?tab=register` },
            },
          ],
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL: ${target}`);
  };

  const execGcloudMock = async (args) => {
    gcloudCalls.push(args);
    assert.equal(args.includes('--project=refill-prod-fixture'), true);
    if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe' && args[3] === 'refill-prod-api') {
      return JSON.stringify({
        status: { url: prodBase },
        spec: {
          template: {
            spec: {
              containers: [
                {
                  env: [
                    { name: 'LINE_TENANT_LIFF_ID_SALON_PROD', value: prodLiffId },
                    { name: 'LINE_TENANT_STAFF_USER_IDS_SALON_PROD', value: staff },
                  ],
                },
              ],
            },
          },
        },
      });
    }
    if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe' && args[3] === 'refill-prod-line-worker') {
      return JSON.stringify({
        status: { url: 'https://refill-prod-line-worker.example.run.app' },
        spec: {
          template: {
            spec: {
              containers: [
                {
                  env: [
                    { name: 'LINE_TENANT_LIFF_ID_SALON_PROD', value: prodLiffId },
                    { name: 'LINE_TENANT_STAFF_USER_IDS_SALON_PROD', value: staff },
                  ],
                },
              ],
            },
          },
        },
      });
    }
    if (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'access') {
      if (args.includes('--secret=line-tenant-access-token-salon-prod')) return token;
    }
    throw new Error(`Unexpected gcloud args: ${args.join(' ')}`);
  };

  const out = [];
  const err = [];
  const code = await runCli(['--env', 'prod', 'salon-prod'], {
    env: {
      PROD_GCP_PROJECT_ID: 'refill-prod-fixture',
      PROD_CLOUD_RUN_SERVICE: 'refill-prod-api',
      PROD_WORKER_SERVICE: 'refill-prod-line-worker',
      STAGING_CLOUD_RUN_SERVICE: 'refill-staging-api',
      STAGING_WORKER_SERVICE: 'refill-staging-smoke',
      LINE_API_BASE_URL: lineBase,
    },
    fetch: fetchMock,
    execGcloud: execGcloudMock,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  assert.equal(code, 0, err.join('\n'));
  assert.equal(err.length, 0);
  const text = out.join('\n');
  assert.match(text, /店舗疎通確認: salon-prod \(環境: prod\)/);
  assert.match(text, /結果: PASS 7 \/ FAIL 0 \/ SKIP 0/);
  assert.equal(gcloudCalls.length, 3);
  for (const sensitive of [token, staff, 'U_PROD_BOT']) {
    assert.equal(text.includes(sensitive), false, `leaked ${sensitive}`);
  }
});

test('Deploy staging scripts preserve per-tenant secrets, LIFF ID, and staff env vars on redeploy', (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, {
    services: {
      'fixture-public': {
        url: 'https://fixture-public.run.app',
        serviceAccount: 'refill-runtime@fixture-project.iam.gserviceaccount.com',
        latestRevision: 'fixture-public-00001-abc',
        env: {
          APP_ENV: 'staging',
          LINE_TENANT_LIFF_ID_DEMO_SALON: '2000000000-DemoSalon01',
          LINE_TENANT_STAFF_USER_IDS_DEMO_SALON: 'U_STAFF_1,U_STAFF_2',
        },
        secrets: {
          LINE_TENANT_ACCESS_TOKEN_DEMO_SALON: 'line-tenant-access-token-demo-salon:3',
        },
      },
      'refill-staging-smoke': {
        url: 'https://refill-staging-smoke.run.app',
        serviceAccount: 'refill-smoke-worker@fixture-project.iam.gserviceaccount.com',
        env: {
          LINE_TENANT_LIFF_ID_DEMO_SALON: '2000000000-DemoSalon01',
          LINE_TENANT_STAFF_USER_IDS_DEMO_SALON: 'U_STAFF_1,U_STAFF_2',
        },
        secrets: {
          LINE_TENANT_ACCESS_TOKEN_DEMO_SALON: 'line-tenant-access-token-demo-salon:3',
        },
      },
    },
    secrets: {},
  });

  // Add mock terraform executable
  const tfPath = join(mock.binDir, 'terraform');
  writeFileSync(tfPath, '#!/usr/bin/env bash\nexit 0\n');
  chmodSync(tfPath, 0o755);

  // Create minimal git repo for deploy-staging.sh
  const repoDir = join(dir, 'repo');
  const runnerTemp = join(dir, 'runner-temp');
  const githubOutput = join(dir, 'github-output');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), '{}\n');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'fixture'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: repoDir });
  execFileSync('git', ['add', 'package.json'], { cwd: repoDir });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd: repoDir });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const deployEnv = {
    ...process.env,
    PATH: `${mock.binDir}:${process.env.PATH}`,
    MOCK_GCLOUD_STATE: mock.stateFile,
    MOCK_GCLOUD_CALLS: mock.callsFile,
    RUNNER_TEMP: runnerTemp,
    GITHUB_SHA: sha,
    GITHUB_OUTPUT: githubOutput,
    GCP_PROJECT_ID: 'fixture-project',
    GCP_REGION: 'asia-northeast1',
    STAGING_CLOUD_RUN_SERVICE: 'fixture-public',
    LINE_TASK_QUEUE: 'refill-staging-smoke',
    LINE_WORKER_URL: 'https://refill-staging-smoke.run.app',
    LINE_TASK_SERVICE_ACCOUNT: 'refill-smoke-dispatch@fixture-project.iam.gserviceaccount.com',
    STAGING_LINE_SECRET_VERSION: '5',
  };

  const publicDeploy = spawnSync('bash', [DEPLOY_PUBLIC_SCRIPT], {
    cwd: repoDir,
    env: deployEnv,
    encoding: 'utf8',
  });
  assert.equal(publicDeploy.status, 0, publicDeploy.stderr);

  const workerDeploy = spawnSync('bash', [DEPLOY_WORKER_SCRIPT], {
    cwd: repoDir,
    env: deployEnv,
    encoding: 'utf8',
  });
  assert.equal(workerDeploy.status, 0, workerDeploy.stderr);

  // Confirm no destructive flags were used in any gcloud call
  const destructiveFlags = [
    '--set-env-vars',
    '--clear-env-vars',
    '--remove-env-vars',
    '--set-secrets',
    '--clear-secrets',
    '--remove-secrets',
  ];
  for (const call of mock.readCalls()) {
    for (const arg of call.args) {
      for (const flag of destructiveFlags) {
        assert.equal(arg === flag || arg.startsWith(`${flag}=`), false, `destructive flag used: ${arg}`);
      }
    }
  }

  // Confirm per-tenant token secret, LIFF ID, and staff env vars survived both deploys intact
  const finalState = mock.readState();
  assert.equal(
    finalState.services['refill-staging-smoke'].env.REFILL_SERVICE_ROLE,
    'line-receipt-worker',
  );
  for (const serviceName of ['fixture-public', 'refill-staging-smoke']) {
    const svc = finalState.services[serviceName];
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON, 'line-tenant-access-token-demo-salon:3');
    assert.equal(svc.env.LINE_TENANT_LIFF_ID_DEMO_SALON, '2000000000-DemoSalon01');
    assert.equal(svc.env.LINE_TENANT_STAFF_USER_IDS_DEMO_SALON, 'U_STAFF_1,U_STAFF_2');
    assert.deepEqual([...getStaffUserIds('demo-salon', svc.env)], ['U_STAFF_1', 'U_STAFF_2']);
  }
});

test('Deploy prod scripts preserve per-tenant secrets, LIFF ID, and staff env vars on redeploy', (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, {
    services: {
      'refill-prod-api': {
        url: 'https://refill-prod-api.run.app',
        serviceAccount: 'refill-runtime@refill-prod-fixture.iam.gserviceaccount.com',
        latestRevision: 'refill-prod-api-00001-abc',
        env: {
          APP_ENV: 'prod',
          LINE_TENANT_LIFF_ID_DEMO_SALON: '2000000020-ProdDemo01',
          LINE_TENANT_STAFF_USER_IDS_DEMO_SALON: 'U_PROD_1,U_PROD_2',
        },
        secrets: {
          LINE_TENANT_ACCESS_TOKEN_DEMO_SALON: 'line-tenant-access-token-demo-salon:3',
        },
      },
      'refill-prod-line-worker': {
        url: 'https://refill-prod-line-worker.run.app',
        serviceAccount: 'refill-line-worker@refill-prod-fixture.iam.gserviceaccount.com',
        env: {
          REFILL_SERVICE_ROLE: 'line-receipt-worker',
          APP_ENV: 'prod',
          LINE_TENANT_LIFF_ID_DEMO_SALON: '2000000020-ProdDemo01',
          LINE_TENANT_STAFF_USER_IDS_DEMO_SALON: 'U_PROD_1,U_PROD_2',
        },
        secrets: {
          LINE_TENANT_ACCESS_TOKEN_DEMO_SALON: 'line-tenant-access-token-demo-salon:3',
        },
      },
    },
    secrets: {},
  });

  const repoDir = join(dir, 'repo');
  const runnerTemp = join(dir, 'runner-temp');
  const githubOutput = join(dir, 'github-output');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), '{}\n');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'fixture'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: repoDir });
  execFileSync('git', ['add', 'package.json'], { cwd: repoDir });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'], { cwd: repoDir });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

  const deployEnv = {
    ...process.env,
    PATH: `${mock.binDir}:${process.env.PATH}`,
    MOCK_GCLOUD_STATE: mock.stateFile,
    MOCK_GCLOUD_CALLS: mock.callsFile,
    RUNNER_TEMP: runnerTemp,
    GITHUB_SHA: sha,
    GITHUB_OUTPUT: githubOutput,
    GCP_PROJECT_ID: 'refill-prod-fixture',
    GCP_REGION: 'asia-northeast1',
    PROD_CLOUD_RUN_SERVICE: 'refill-prod-api',
    PROD_WORKER_SERVICE: 'refill-prod-line-worker',
    LINE_WORKER_URL: 'https://refill-prod-line-worker.run.app',
    PROD_LINE_SECRET_VERSION: '5',
  };

  const publicDeploy = spawnSync('bash', [DEPLOY_PROD_PUBLIC_SCRIPT], {
    cwd: repoDir,
    env: deployEnv,
    encoding: 'utf8',
  });
  assert.equal(publicDeploy.status, 0, publicDeploy.stderr);

  const workerDeploy = spawnSync('bash', [DEPLOY_PROD_WORKER_SCRIPT], {
    cwd: repoDir,
    env: { ...deployEnv, PUBLIC_REVISION: 'refill-prod-api-00002-xyz' },
    encoding: 'utf8',
  });
  assert.equal(workerDeploy.status, 0, workerDeploy.stderr);

  // Confirm no destructive flags were used in any gcloud call
  const destructiveFlags = [
    '--set-env-vars',
    '--clear-env-vars',
    '--remove-env-vars',
    '--set-secrets',
    '--clear-secrets',
    '--remove-secrets',
  ];
  for (const call of mock.readCalls()) {
    for (const arg of call.args) {
      for (const flag of destructiveFlags) {
        assert.equal(arg === flag || arg.startsWith(`${flag}=`), false, `destructive flag used: ${arg}`);
      }
    }
  }

  const finalState = mock.readState();
  assert.equal(finalState.services['refill-prod-api'].env.APP_ENV, 'prod');
  assert.equal(finalState.services['refill-prod-line-worker'].env.REFILL_SERVICE_ROLE, 'line-receipt-worker');
  assert.equal(finalState.services['refill-prod-line-worker'].env.APP_ENV, 'prod');
  for (const serviceName of ['refill-prod-api', 'refill-prod-line-worker']) {
    const svc = finalState.services[serviceName];
    assert.equal(svc.secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON, 'line-tenant-access-token-demo-salon:3');
    assert.equal(svc.env.LINE_TENANT_LIFF_ID_DEMO_SALON, '2000000020-ProdDemo01');
    assert.deepEqual([...getStaffUserIds('demo-salon', svc.env)], ['U_PROD_1', 'U_PROD_2']);
  }
});
