import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getStaffUserIds } from '../dist/services/staff-auth.js';
import {
  checkTenant,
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

async function startMockLineServer(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });
    handler(req, res, body);
  });
  await new Promise((resolveReady) => server.listen(0, '127.0.0.1', resolveReady));
  t.after(() => server.close());
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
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

test('validates tenant IDs and resolves env/secret/webhook names accurately', () => {
  assert.equal(isValidTenantId('demo-salon'), true);
  assert.equal(isValidTenantId('a'), true);
  assert.equal(isValidTenantId('a' + '0'.repeat(47)), true);
  assert.equal(isValidTenantId('default'), true);

  for (const invalid of ['', 'Demo', '1salon', '-salon', 'salon_a', 'a' + '0'.repeat(48), 'salon a', 'salon\n']) {
    assert.equal(isValidTenantId(invalid), false, `should reject ${JSON.stringify(invalid)}`);
    assert.throws(() => resolveTenantConfigNames(invalid));
  }

  assert.deepEqual(resolveTenantConfigNames('salon-a'), {
    tenantId: 'salon-a',
    isDefault: false,
    secretEnvVar: 'LINE_TENANT_SECRET_SALON_A',
    tokenEnvVar: 'LINE_TENANT_ACCESS_TOKEN_SALON_A',
    staffEnvVar: 'LINE_TENANT_STAFF_USER_IDS_SALON_A',
    secretManagerName: 'line-tenant-secret-salon-a',
    tokenManagerName: 'line-tenant-access-token-salon-a',
    webhookPath: '/webhook/line/salon-a',
  });

  assert.deepEqual(resolveTenantConfigNames('shop-01-tokyo'), {
    tenantId: 'shop-01-tokyo',
    isDefault: false,
    secretEnvVar: 'LINE_TENANT_SECRET_SHOP_01_TOKYO',
    tokenEnvVar: 'LINE_TENANT_ACCESS_TOKEN_SHOP_01_TOKYO',
    staffEnvVar: 'LINE_TENANT_STAFF_USER_IDS_SHOP_01_TOKYO',
    secretManagerName: 'line-tenant-secret-shop-01-tokyo',
    tokenManagerName: 'line-tenant-access-token-shop-01-tokyo',
    webhookPath: '/webhook/line/shop-01-tokyo',
  });

  assert.deepEqual(resolveTenantConfigNames('default'), {
    tenantId: 'default',
    isDefault: true,
    secretEnvVar: 'LINE_CHANNEL_SECRET',
    tokenEnvVar: 'LINE_CHANNEL_ACCESS_TOKEN',
    staffEnvVar: 'LINE_STAFF_USER_IDS',
    secretManagerName: 'line-channel-secret',
    tokenManagerName: 'line-channel-access-token',
    webhookPath: '/webhook/line',
  });

  assert.deepEqual(parseStaffUserIds(' U1 , U2, U2, U3 '), ['U1', 'U2', 'U3']);
  assert.deepEqual(parseStaffUserIds(' , '), []);
});

test('onboard-tenant.sh validates arguments, rejects default and secret CLI flags, and prints help without gcloud', (t) => {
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
  assert.equal(mock.readCalls().length, 0);

  // Reject default, invalid tenant IDs, forbidden secret/token flags, >5 staff IDs, invalid staff IDs
  const invalidInvocations = [
    { args: [], match: /店舗 ID/ },
    { args: ['default'], match: /default/ },
    { args: ['Demo-Salon'], match: /店舗 ID/ },
    { args: ['123-salon'], match: /店舗 ID/ },
    { args: ['salon_a'], match: /店舗 ID/ },
    { args: ['a'.repeat(49)], match: /店舗 ID/ },
    { args: ['demo-salon', '--secret', 'leaked-secret'], match: /コマンド引数で指定できません/ },
    { args: ['demo-salon', '--token=leaked-token'], match: /コマンド引数で指定できません/ },
    { args: ['demo-salon', '--access-token', 'leaked-token'], match: /コマンド引数で指定できません/ },
    { args: ['demo-salon', '--staff-ids-only'], match: /--staff-ids/ },
    { args: ['demo-salon', '--staff-ids', 'U1,U2,U3,U4,U5,U6'], match: /最大 5 名/ },
    { args: ['demo-salon', '--staff-ids', 'U1,,U2'], match: /空の項目/ },
    { args: ['demo-salon', '--staff-ids', 'U1,'], match: /空の項目/ },
    { args: ['demo-salon', '--staff-ids', 'U1|bad'], match: /不正な形式/ },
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

test('onboard-tenant.sh provisions secrets, IAM, Cloud Run refs, staff IDs, webhook URL, and stays safe on re-run', async (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, {
    services: {
      'fixture-public': {
        url: 'https://fixture-public.run.app',
        serviceAccount: 'refill-runtime@fixture-project.iam.gserviceaccount.com',
        env: { APP_ENV: 'staging' },
        secrets: { LINE_TENANT_SECRET_OTHER_SHOP: 'line-tenant-secret-other-shop:4' },
      },
      'refill-staging-smoke': {
        url: 'https://refill-staging-smoke.run.app',
        serviceAccount: 'refill-smoke-worker@fixture-project.iam.gserviceaccount.com',
        env: {
          REFILL_SERVICE_ROLE: 'line-receipt-worker',
          LINE_TENANT_STAFF_USER_IDS_OTHER_SHOP: 'U_OTHER_1',
        },
        secrets: { LINE_TENANT_ACCESS_TOKEN_OTHER_SHOP: 'line-tenant-access-token-other-shop:2' },
      },
    },
    secrets: {},
  });

  const lineApi = await startMockLineServer(t, (req, res) => {
    if (req.method === 'PUT' && req.url === '/v2/bot/channel/webhook/endpoint') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const secretV1 = 'super-secret-channel-value-v1';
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
    LINE_API_BASE_URL: lineApi.baseUrl,
  };

  // First run: full onboarding with 2 staff IDs
  const run1 = await runCommandAsync('bash', [ONBOARD_SCRIPT, 'demo-salon', '--staff-ids', ` ${staffId1} , ${staffId2} `], {
    env,
    input: `${secretV1}\n${tokenV1}\n`,
  });
  assert.equal(run1.status, 0, run1.stderr);

  // Secrets, tokens, and staff IDs must NEVER appear in stdout, stderr, or gcloud args
  const combined1 = `${run1.stdout}\n${run1.stderr}`;
  for (const sensitive of [secretV1, tokenV1, staffId1, staffId2]) {
    assert.equal(combined1.includes(sensitive), false, `sensitive value leaked to output: ${sensitive}`);
  }
  const calls1 = mock.readCalls();
  for (const call of calls1) {
    const joined = call.args.join(' ');
    assert.equal(joined.includes(secretV1), false, 'channel secret must never be passed as CLI arg');
    assert.equal(joined.includes(tokenV1), false, 'access token must never be passed as CLI arg');
  }

  // Output includes webhook URL and next steps (richmenu, check-tenant, manual LINE Developers checks)
  assert.match(run1.stdout, /https:\/\/fixture-public\.run\.app\/webhook\/line\/demo-salon/);
  assert.match(run1.stdout, /setup-richmenu\.mjs --tenant demo-salon/);
  assert.match(run1.stdout, /check-tenant\.mjs demo-salon/);
  assert.match(run1.stdout, /登録件数: 2 名/);
  assert.match(run1.stdout, /Webhook の利用/);

  // Verify mocked GCP state
  const state1 = mock.readState();
  assert.equal(state1.secrets['line-tenant-secret-demo-salon'].replicationPolicy, 'user-managed');
  assert.equal(state1.secrets['line-tenant-secret-demo-salon'].locations, 'asia-northeast1');
  assert.deepEqual(state1.secrets['line-tenant-secret-demo-salon'].versions, [secretV1]);
  assert.deepEqual(state1.secrets['line-tenant-secret-demo-salon'].iam, [
    {
      member: 'serviceAccount:refill-runtime@fixture-project.iam.gserviceaccount.com',
      role: 'roles/secretmanager.secretAccessor',
    },
  ]);

  assert.equal(state1.secrets['line-tenant-access-token-demo-salon'].replicationPolicy, 'user-managed');
  assert.equal(state1.secrets['line-tenant-access-token-demo-salon'].locations, 'asia-northeast1');
  assert.deepEqual(state1.secrets['line-tenant-access-token-demo-salon'].versions, [tokenV1]);
  assert.deepEqual(state1.secrets['line-tenant-access-token-demo-salon'].iam, [
    {
      member: 'serviceAccount:refill-smoke-worker@fixture-project.iam.gserviceaccount.com',
      role: 'roles/secretmanager.secretAccessor',
    },
  ]);

  // Verify numeric pinned versions & other tenant preserved
  assert.equal(
    state1.services['fixture-public'].secrets.LINE_TENANT_SECRET_DEMO_SALON,
    'line-tenant-secret-demo-salon:1',
  );
  assert.equal(
    state1.services['fixture-public'].secrets.LINE_TENANT_SECRET_OTHER_SHOP,
    'line-tenant-secret-other-shop:4',
  );
  assert.equal(
    state1.services['refill-staging-smoke'].secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON,
    'line-tenant-access-token-demo-salon:1',
  );
  assert.equal(
    state1.services['refill-staging-smoke'].secrets.LINE_TENANT_ACCESS_TOKEN_OTHER_SHOP,
    'line-tenant-access-token-other-shop:2',
  );

  // Verify staff-auth.ts reads the stored worker env var identically
  const parsedStaff = getStaffUserIds('demo-salon', state1.services['refill-staging-smoke'].env);
  assert.deepEqual([...parsedStaff], [staffId1, staffId2]);
  assert.equal(state1.services['refill-staging-smoke'].env.LINE_TENANT_STAFF_USER_IDS_OTHER_SHOP, 'U_OTHER_1');

  // Verify LINE Webhook PUT request
  assert.equal(lineApi.requests.length, 1);
  assert.equal(lineApi.requests[0].headers.authorization, `Bearer ${tokenV1}`);
  assert.deepEqual(JSON.parse(lineApi.requests[0].body), {
    endpoint: 'https://fixture-public.run.app/webhook/line/demo-salon',
  });

  // Second run (re-run): rotates secrets to version 2 without deleting other tenants
  const secretV2 = 'super-secret-channel-value-v2';
  const tokenV2 = 'super-secret-access-token-v2';
  const run2 = await runCommandAsync('bash', [ONBOARD_SCRIPT, 'demo-salon'], {
    env,
    input: `${secretV2}\n${tokenV2}\n`,
  });
  assert.equal(run2.status, 0, run2.stderr);

  const state2 = mock.readState();
  assert.deepEqual(state2.secrets['line-tenant-secret-demo-salon'].versions, [secretV1, secretV2]);
  assert.deepEqual(state2.secrets['line-tenant-access-token-demo-salon'].versions, [tokenV1, tokenV2]);
  assert.equal(
    state2.services['fixture-public'].secrets.LINE_TENANT_SECRET_DEMO_SALON,
    'line-tenant-secret-demo-salon:2',
  );
  assert.equal(
    state2.services['refill-staging-smoke'].secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON,
    'line-tenant-access-token-demo-salon:2',
  );
  assert.equal(
    state2.services['fixture-public'].secrets.LINE_TENANT_SECRET_OTHER_SHOP,
    'line-tenant-secret-other-shop:4',
  );
  // Existing staff IDs remain intact when --staff-ids is omitted on re-run
  assert.deepEqual(
    [...getStaffUserIds('demo-salon', state2.services['refill-staging-smoke'].env)],
    [staffId1, staffId2],
  );

  // Third run: --staff-ids-only updates only worker staff IDs and does not call LINE API or Secret Manager
  const staffId3 = 'U_STAFF_DEMO_003';
  const callsBeforeStaffOnly = mock.readCalls().length;
  const lineRequestsBefore = lineApi.requests.length;
  const run3 = await runCommandAsync(
    'bash',
    [ONBOARD_SCRIPT, 'demo-salon', '--staff-ids-only', '--staff-ids', `${staffId1},${staffId3}`],
    { env },
  );
  assert.equal(run3.status, 0, run3.stderr);
  assert.equal(run3.stdout.includes(staffId1), false);
  assert.equal(run3.stdout.includes(staffId3), false);
  assert.match(run3.stdout, /登録件数: 2 名/);
  assert.equal(lineApi.requests.length, lineRequestsBefore, '--staff-ids-only must not call LINE API');

  const newCalls = mock.readCalls().slice(callsBeforeStaffOnly);
  assert.equal(newCalls.length, 1);
  assert.deepEqual(newCalls[0].args.slice(0, 4), ['run', 'services', 'update', 'refill-staging-smoke']);

  const state3 = mock.readState();
  assert.deepEqual(
    [...getStaffUserIds('demo-salon', state3.services['refill-staging-smoke'].env)],
    [staffId1, staffId3],
  );
  assert.equal(state3.services['refill-staging-smoke'].env.LINE_TENANT_STAFF_USER_IDS_OTHER_SHOP, 'U_OTHER_1');
});

test('check-tenant.mjs validates CLI args and reports PASS / FAIL / SKIP with accurate exit codes and secret redaction', async () => {
  // CLI arg validation
  assert.deepEqual(parseCliArgs(['--help']), { help: true });
  assert.deepEqual(parseCliArgs(['demo-salon']), { help: false, tenantId: 'demo-salon' });
  assert.throws(() => parseCliArgs([]), /店舗 ID/);
  assert.throws(() => parseCliArgs(['Bad_Tenant']), /店舗 ID/);
  assert.throws(() => parseCliArgs(['demo-salon', '--secret', 'abc']), /コマンド引数で指定できません/);
  assert.throws(() => parseCliArgs(['demo-salon', '--token=xyz']), /コマンド引数で指定できません/);

  const secret = 'check-secret-value-12345';
  const token = 'check-access-token-67890';
  const staff1 = 'U_CHECK_STAFF_111';
  const staff2 = 'U_CHECK_STAFF_222';
  const publicBase = 'https://staging.example.run.app';
  const lineBase = 'https://api.line.example';

  function makeMockEnv({
    healthStatus = 200,
    healthBody = { status: 'ok' },
    unsignedStatus = 401,
    signedStatus = 200,
    botInfoStatus = 200,
    endpointStatus = 200,
    endpointBody = { endpoint: `${publicBase}/webhook/line/demo-salon`, active: true },
    richMenuStatus = 200,
    richMenuBody = { richMenuId: 'richmenu-abc123' },
    workerStaffEnvValue = `${staff1},${staff2}`,
    hasSecretInSm = true,
    hasTokenInSm = true,
  } = {}) {
    const fetchMock = async (url, init = {}) => {
      const target = String(url);
      if (target === `${publicBase}/health`) {
        return new Response(JSON.stringify(healthBody), { status: healthStatus });
      }
      if (target === `${publicBase}/webhook/line/demo-salon`) {
        const sig = init.headers?.['x-line-signature'];
        if (!sig) {
          return new Response('', { status: unsignedStatus });
        }
        const expectedSig = createHmac('sha256', secret).update(init.body).digest('base64');
        assert.equal(sig, expectedSig);
        return new Response('', { status: signedStatus });
      }
      if (target === `${lineBase}/v2/bot/info`) {
        assert.equal(init.headers?.Authorization, `Bearer ${token}`);
        return new Response(JSON.stringify({ userId: 'U_BOT_INTERNAL_ID', displayName: 'Demo' }), {
          status: botInfoStatus,
        });
      }
      if (target === `${lineBase}/v2/bot/channel/webhook/endpoint`) {
        assert.equal(init.headers?.Authorization, `Bearer ${token}`);
        return new Response(JSON.stringify(endpointBody), { status: endpointStatus });
      }
      if (target === `${lineBase}/v2/bot/user/all/richmenu`) {
        assert.equal(init.headers?.Authorization, `Bearer ${token}`);
        return new Response(JSON.stringify(richMenuBody), { status: richMenuStatus });
      }
      throw new Error(`Unexpected URL: ${target}`);
    };

    const execGcloudMock = async (args) => {
      if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe' && args[3] === 'fixture-public') {
        return `${publicBase}\n`;
      }
      if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe' && args[3] === 'refill-staging-smoke') {
        const envList = workerStaffEnvValue !== null
          ? [{ name: 'LINE_TENANT_STAFF_USER_IDS_DEMO_SALON', value: workerStaffEnvValue }]
          : [];
        return JSON.stringify({
          spec: { template: { spec: { containers: [{ env: envList }] } } },
        });
      }
      if (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'access') {
        const secretArg = args.find((a) => a.startsWith('--secret='));
        if (secretArg === '--secret=line-tenant-secret-demo-salon' && hasSecretInSm) return secret;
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

  // Case 1: All 7 checks PASS -> exit 0, no secret/token/userId leaked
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
    assert.match(text, /設定済み（2 名）/);
    for (const sensitive of [secret, token, staff1, staff2, 'U_BOT_INTERNAL_ID']) {
      assert.equal(text.includes(sensitive), false, `sensitive value leaked: ${sensitive}`);
    }
  }

  // Case 2: Missing staff IDs is warning/SKIP (NOT FAIL), still exits 0
  {
    const out = [];
    const code = await runCli(['demo-salon'], {
      ...makeMockEnv({ workerStaffEnvValue: null }),
      stdout: (line) => out.push(line),
      stderr: () => {},
    });
    assert.equal(code, 0);
    const text = out.join('\n');
    assert.match(text, /\[SKIP\].*警告/);
    assert.match(text, /結果: PASS 6 \/ FAIL 0 \/ SKIP 1/);
  }

  // Case 3: Individual FAIL conditions return exit 1
  const failScenarios = [
    { name: 'health 503', opts: { healthStatus: 503 }, failId: 'health' },
    { name: 'unsigned 200', opts: { unsignedStatus: 200 }, failId: 'webhook_unsigned' },
    { name: 'signed 401', opts: { signedStatus: 401 }, failId: 'webhook_signed' },
    { name: 'bot info 401', opts: { botInfoStatus: 401 }, failId: 'token_info' },
    {
      name: 'endpoint url mismatch',
      opts: { endpointBody: { endpoint: 'https://wrong.example/webhook/line/demo-salon', active: true } },
      failId: 'webhook_endpoint',
    },
    {
      name: 'endpoint inactive',
      opts: { endpointBody: { endpoint: `${publicBase}/webhook/line/demo-salon`, active: false } },
      failId: 'webhook_endpoint',
    },
    { name: 'richmenu 404', opts: { richMenuStatus: 404, richMenuBody: {} }, failId: 'default_richmenu' },
    {
      name: 'unregistered tenant (missing secrets)',
      opts: { hasSecretInSm: false, hasTokenInSm: false, workerStaffEnvValue: null },
      failId: 'webhook_signed',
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
    for (const sensitive of [secret, token, staff1, staff2]) {
      assert.equal(text.includes(sensitive), false, `sensitive leaked in ${scenario.name}`);
    }
  }
});

test('check-tenant.mjs CLI exits non-zero on unregistered tenant without leaking secrets', () => {
  const res = spawnSync(process.execPath, [CHECK_SCRIPT, 'unregistered-test'], {
    env: {
      PATH: process.env.PATH,
      LINE_TENANT_SECRET_OTHER: 'other-secret-should-not-leak',
      LINE_TENANT_ACCESS_TOKEN_OTHER: 'other-token-should-not-leak',
    },
    encoding: 'utf8',
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[FAIL\]/);
  assert.equal(res.stdout.includes('other-secret-should-not-leak'), false);
  assert.equal(res.stdout.includes('other-token-should-not-leak'), false);
});

test('Deploy staging scripts preserve per-tenant secrets and staff env vars on redeploy', (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, {
    services: {
      'fixture-public': {
        url: 'https://fixture-public.run.app',
        serviceAccount: 'refill-runtime@fixture-project.iam.gserviceaccount.com',
        latestRevision: 'fixture-public-00001-abc',
        env: { APP_ENV: 'staging' },
        secrets: {
          LINE_CHANNEL_SECRET: 'line-channel-secret:1',
          LINE_TENANT_SECRET_DEMO_SALON: 'line-tenant-secret-demo-salon:2',
        },
      },
      'refill-staging-smoke': {
        url: 'https://refill-staging-smoke.run.app',
        serviceAccount: 'refill-smoke-worker@fixture-project.iam.gserviceaccount.com',
        env: {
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

  // Confirm per-tenant secrets & staff env vars survived both deploys intact
  const finalState = mock.readState();
  assert.equal(finalState.services['fixture-public'].secrets.LINE_CHANNEL_SECRET, 'line-channel-secret:5');
  assert.equal(
    finalState.services['fixture-public'].secrets.LINE_TENANT_SECRET_DEMO_SALON,
    'line-tenant-secret-demo-salon:2',
  );
  assert.equal(
    finalState.services['refill-staging-smoke'].env.REFILL_SERVICE_ROLE,
    'line-receipt-worker',
  );
  assert.equal(
    finalState.services['refill-staging-smoke'].secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON,
    'line-tenant-access-token-demo-salon:3',
  );
  assert.equal(
    finalState.services['refill-staging-smoke'].env.LINE_TENANT_STAFF_USER_IDS_DEMO_SALON,
    'U_STAFF_1,U_STAFF_2',
  );
  assert.deepEqual(
    [...getStaffUserIds('demo-salon', finalState.services['refill-staging-smoke'].env)],
    ['U_STAFF_1', 'U_STAFF_2'],
  );
});

test('onboard-tenant.sh supports --env prod safely and blocks staging/prod misfires before gcloud', async (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, {
    services: {
      'refill-prod-api': {
        url: 'https://refill-prod-api.run.app',
        serviceAccount: 'refill-runtime@refill-prod-fixture.iam.gserviceaccount.com',
        env: { APP_ENV: 'prod' },
        secrets: { LINE_TENANT_SECRET_EXISTING_SHOP: 'line-tenant-secret-existing-shop:2' },
      },
      'refill-prod-line-worker': {
        url: 'https://refill-prod-line-worker.run.app',
        serviceAccount: 'refill-line-worker@refill-prod-fixture.iam.gserviceaccount.com',
        env: {
          REFILL_SERVICE_ROLE: 'line-receipt-worker',
          APP_ENV: 'prod',
          LINE_TENANT_STAFF_USER_IDS_EXISTING_SHOP: 'U_EXISTING_1',
        },
        secrets: { LINE_TENANT_ACCESS_TOKEN_EXISTING_SHOP: 'line-tenant-access-token-existing-shop:3' },
      },
    },
    secrets: {},
  });

  const lineApi = await startMockLineServer(t, (req, res) => {
    if (req.method === 'PUT' && req.url === '/v2/bot/channel/webhook/endpoint') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const baseEnv = {
    PATH: `${mock.binDir}:${process.env.PATH}`,
    MOCK_GCLOUD_STATE: mock.stateFile,
    MOCK_GCLOUD_CALLS: mock.callsFile,
    LINE_API_BASE_URL: lineApi.baseUrl,
  };

  // Misfire guards: ALL must fail before calling gcloud
  const misfireCases = [
    {
      name: 'invalid --env value',
      args: ['--env', 'production', 'salon-prod'],
      env: { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-fixture', PROD_CLOUD_RUN_SERVICE: 'refill-prod-api', PROD_WORKER_SERVICE: 'refill-prod-line-worker' },
      match: /staging または prod/,
    },
    {
      name: 'implicit staging rejected when PROD_* env vars are set',
      args: ['salon-prod'],
      env: { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-fixture', PROD_CLOUD_RUN_SERVICE: 'refill-prod-api', PROD_WORKER_SERVICE: 'refill-prod-line-worker' },
      match: /誤爆防止.*PROD_\*/,
    },
    {
      name: 'staging rejects prod project name',
      args: ['--env', 'staging', '--project', 'refill-prod-fixture', '--public-service', 'refill-staging-api', 'salon-prod'],
      env: baseEnv,
      match: /誤爆防止.*--env staging/,
    },
    {
      name: 'staging rejects prod public service name',
      args: ['--env', 'staging', '--project', 'refill-staging-fixture', '--public-service', 'refill-prod-api', 'salon-prod'],
      env: baseEnv,
      match: /誤爆防止.*--env staging/,
    },
    {
      name: 'prod rejects staging project name',
      args: ['--env', 'prod', '--project', 'refill-staging-fixture', '--public-service', 'refill-prod-api', '--worker-service', 'refill-prod-line-worker', 'salon-prod'],
      env: baseEnv,
      match: /誤爆防止.*--env prod/,
    },
    {
      name: 'prod rejects smoke worker service name',
      args: ['--env', 'prod', '--project', 'refill-prod-fixture', '--public-service', 'refill-prod-api', '--worker-service', 'refill-staging-smoke', 'salon-prod'],
      env: baseEnv,
      match: /誤爆防止.*--env prod/,
    },
    {
      name: 'prod requires explicit worker service (no refill-staging-smoke fallback)',
      args: ['--env', 'prod', 'salon-prod'],
      env: { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-fixture', PROD_CLOUD_RUN_SERVICE: 'refill-prod-api' },
      match: /PROD_WORKER_SERVICE/,
    },
    {
      name: 'prod requires explicit public service (no STAGING_CLOUD_RUN_SERVICE fallback)',
      args: ['--env', 'prod', 'salon-prod'],
      env: { ...baseEnv, PROD_GCP_PROJECT_ID: 'refill-prod-fixture', PROD_WORKER_SERVICE: 'refill-prod-line-worker', STAGING_CLOUD_RUN_SERVICE: 'refill-staging-api' },
      match: /PROD_CLOUD_RUN_SERVICE/,
    },
    {
      name: 'prod refuses ambiguous GCP_PROJECT_ID when STAGING_* env vars remain',
      args: ['--env', 'prod', 'salon-prod'],
      env: { ...baseEnv, GCP_PROJECT_ID: 'my-shared-name', STAGING_CLOUD_RUN_SERVICE: 'refill-staging-api', PROD_CLOUD_RUN_SERVICE: 'refill-prod-api', PROD_WORKER_SERVICE: 'refill-prod-line-worker' },
      match: /誤爆防止.*staging 用の環境変数/,
    },
    {
      name: 'identical public and worker service names rejected',
      args: ['--env', 'prod', '--project', 'refill-prod-fixture', '--public-service', 'refill-prod-api', '--worker-service', 'refill-prod-api', 'salon-prod'],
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

  // Full prod onboarding succeeds cleanly and keeps existing tenants intact
  const prodSecret = 'prod-secret-value-999';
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
    [ONBOARD_SCRIPT, '--env', 'prod', 'salon-prod', '--staff-ids', prodStaff],
    { env: prodEnv, input: `${prodSecret}\n${prodToken}\n` },
  );
  assert.equal(fullRun.status, 0, fullRun.stderr);
  assert.match(fullRun.stdout, /対象環境: prod/);
  assert.match(fullRun.stdout, /GCP プロジェクト: refill-prod-fixture/);
  assert.match(fullRun.stdout, /https:\/\/refill-prod-api\.run\.app\/webhook\/line\/salon-prod/);
  assert.match(fullRun.stdout, /check-tenant\.mjs --env prod/);
  assert.match(fullRun.stdout, /onboard-tenant\.sh --env prod/);
  for (const sensitive of [prodSecret, prodToken, prodStaff]) {
    assert.equal(`${fullRun.stdout}\n${fullRun.stderr}`.includes(sensitive), false);
  }

  const prodState = mock.readState();
  assert.equal(prodState.services['refill-prod-api'].secrets.LINE_TENANT_SECRET_SALON_PROD, 'line-tenant-secret-salon-prod:1');
  assert.equal(prodState.services['refill-prod-api'].secrets.LINE_TENANT_SECRET_EXISTING_SHOP, 'line-tenant-secret-existing-shop:2');
  assert.equal(
    prodState.services['refill-prod-line-worker'].secrets.LINE_TENANT_ACCESS_TOKEN_SALON_PROD,
    'line-tenant-access-token-salon-prod:1',
  );
  assert.equal(
    prodState.services['refill-prod-line-worker'].secrets.LINE_TENANT_ACCESS_TOKEN_EXISTING_SHOP,
    'line-tenant-access-token-existing-shop:3',
  );
  assert.deepEqual([...getStaffUserIds('salon-prod', prodState.services['refill-prod-line-worker'].env)], [prodStaff]);
  assert.equal(prodState.services['refill-prod-line-worker'].env.LINE_TENANT_STAFF_USER_IDS_EXISTING_SHOP, 'U_EXISTING_1');

  // Verify every gcloud call used the prod project
  for (const call of mock.readCalls()) {
    assert.equal(call.args.includes('--project=refill-prod-fixture'), true, `expected prod project in ${call.args.join(' ')}`);
  }

  // --staff-ids-only in prod mode requires only worker service (not public service)
  const prodStaff2 = 'U_PROD_STAFF_02';
  const staffOnlyRun = await runCommandAsync(
    'bash',
    [
      ONBOARD_SCRIPT,
      '--env=prod',
      '--project=refill-prod-fixture',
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
  assert.deepEqual(
    [...getStaffUserIds('salon-prod', stateAfterStaff.services['refill-prod-line-worker'].env)],
    [prodStaff, prodStaff2],
  );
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
  const secret = 'prod-check-secret-abc';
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
    if (target === `${prodBase}/webhook/line/salon-prod`) {
      const sig = init.headers?.['x-line-signature'];
      if (!sig) return new Response('', { status: 401 });
      const expected = createHmac('sha256', secret).update(init.body).digest('base64');
      assert.equal(sig, expected);
      return new Response('', { status: 200 });
    }
    if (target === `${lineBase}/v2/bot/info`) {
      assert.equal(init.headers?.Authorization, `Bearer ${token}`);
      return new Response(JSON.stringify({ userId: 'U_PROD_BOT' }), { status: 200 });
    }
    if (target === `${lineBase}/v2/bot/channel/webhook/endpoint`) {
      return new Response(JSON.stringify({ endpoint: `${prodBase}/webhook/line/salon-prod`, active: true }), { status: 200 });
    }
    if (target === `${lineBase}/v2/bot/user/all/richmenu`) {
      return new Response(JSON.stringify({ richMenuId: 'richmenu-prod-01' }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${target}`);
  };

  const execGcloudMock = async (args) => {
    gcloudCalls.push(args);
    assert.equal(args.includes('--project=refill-prod-fixture'), true);
    if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe' && args[3] === 'refill-prod-api') {
      return `${prodBase}\n`;
    }
    if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe' && args[3] === 'refill-prod-line-worker') {
      return JSON.stringify({
        spec: {
          template: {
            spec: {
              containers: [{ env: [{ name: 'LINE_TENANT_STAFF_USER_IDS_SALON_PROD', value: staff }] }],
            },
          },
        },
      });
    }
    if (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'access') {
      if (args.includes('--secret=line-tenant-secret-salon-prod')) return secret;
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
  assert.equal(gcloudCalls.length, 4);
  for (const sensitive of [secret, token, staff, 'U_PROD_BOT']) {
    assert.equal(text.includes(sensitive), false, `leaked ${sensitive}`);
  }
});

test('Deploy prod scripts preserve per-tenant secrets and staff env vars on redeploy', (t) => {
  const dir = createTempDir(t);
  const mock = createStatefulMockGcloud(dir, {
    services: {
      'refill-prod-api': {
        url: 'https://refill-prod-api.run.app',
        serviceAccount: 'refill-runtime@refill-prod-fixture.iam.gserviceaccount.com',
        latestRevision: 'refill-prod-api-00001-abc',
        env: { APP_ENV: 'prod' },
        secrets: {
          LINE_CHANNEL_SECRET: 'line-channel-secret:1',
          LINE_TENANT_SECRET_DEMO_SALON: 'line-tenant-secret-demo-salon:2',
        },
      },
      'refill-prod-line-worker': {
        url: 'https://refill-prod-line-worker.run.app',
        serviceAccount: 'refill-line-worker@refill-prod-fixture.iam.gserviceaccount.com',
        env: {
          REFILL_SERVICE_ROLE: 'line-receipt-worker',
          APP_ENV: 'prod',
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

  const finalState = mock.readState();
  assert.equal(finalState.services['refill-prod-api'].env.APP_ENV, 'prod');
  assert.equal(finalState.services['refill-prod-api'].secrets.LINE_CHANNEL_SECRET, 'line-channel-secret:5');
  assert.equal(
    finalState.services['refill-prod-api'].secrets.LINE_TENANT_SECRET_DEMO_SALON,
    'line-tenant-secret-demo-salon:2',
  );
  assert.equal(finalState.services['refill-prod-line-worker'].env.REFILL_SERVICE_ROLE, 'line-receipt-worker');
  assert.equal(finalState.services['refill-prod-line-worker'].env.APP_ENV, 'prod');
  assert.equal(
    finalState.services['refill-prod-line-worker'].secrets.LINE_TENANT_ACCESS_TOKEN_DEMO_SALON,
    'line-tenant-access-token-demo-salon:3',
  );
  assert.deepEqual(
    [...getStaffUserIds('demo-salon', finalState.services['refill-prod-line-worker'].env)],
    ['U_PROD_1', 'U_PROD_2'],
  );
});
