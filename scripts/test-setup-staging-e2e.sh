#!/usr/bin/env bash
# Exercise scripts/setup-staging-e2e.sh and .github/workflows/staging-e2e.yml invariants with mocked gcloud/openssl.
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
setup_script="$repo_root/scripts/setup-staging-e2e.sh"
workflow_file="$repo_root/.github/workflows/staging-e2e.yml"

fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT

export MOCK_STATE="$fixture/state.json"
export MOCK_CALLS="$fixture/calls.jsonl"
export MOCK_OPENSSL_COUNTER="$fixture/openssl-counter"
export MOCK_GCLOUD_CONFIG_PROJECT=""
export PATH="$fixture/bin:$PATH"
mkdir -p "$fixture/bin"
printf '{"type":"module"}\n' > "$fixture/bin/package.json"
printf '0\n' > "$MOCK_OPENSSL_COUNTER"

readonly SECRET_V1="11111111111111111111111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
readonly SECRET_V2="22222222222222222222222222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

cat > "$fixture/bin/openssl" <<MOCK
#!/usr/bin/env bash
set -eu
if [[ "\$1 \$2 \$3" != "rand -hex 32" ]]; then
  echo "Unexpected openssl args: \$*" >&2
  exit 1
fi
count=\$(cat "$MOCK_OPENSSL_COUNTER")
count=\$((count + 1))
printf '%s\n' "\$count" > "$MOCK_OPENSSL_COUNTER"
if (( count == 1 )); then
  printf '%s\n' "$SECRET_V1"
else
  printf '%s\n' "$SECRET_V2"
fi
MOCK
chmod +x "$fixture/bin/openssl"

reset_state() {
  cat > "$MOCK_STATE" <<'STATE'
{
  "secrets": {},
  "services": {
    "refill-staging-api": {
      "env": {
        "APP_ENV": "staging",
        "LINE_TENANT_LIFF_ID_SALON_A": "2000000000-SalonALiff",
        "LINE_TENANT_STAFF_USER_IDS_SALON_A": "U_STAFF_A1,U_STAFF_A2"
      },
      "secrets": {
        "LINE_TENANT_ACCESS_TOKEN_SALON_A": "line-tenant-access-token-salon-a:3"
      }
    },
    "refill-staging-smoke": {
      "env": {
        "REFILL_SERVICE_ROLE": "line-receipt-worker",
        "APP_ENV": "staging",
        "LINE_TENANT_LIFF_ID_SALON_A": "2000000000-SalonALiff",
        "LINE_TENANT_STAFF_USER_IDS_SALON_A": "U_STAFF_A1,U_STAFF_A2"
      },
      "secrets": {
        "LINE_TENANT_ACCESS_TOKEN_SALON_A": "line-tenant-access-token-salon-a:3"
      }
    }
  }
}
STATE
  : > "$MOCK_CALLS"
  printf '0\n' > "$MOCK_OPENSSL_COUNTER"
}

cat > "$fixture/bin/gcloud" <<'MOCK'
#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const stateFile = process.env.MOCK_STATE;
const callsFile = process.env.MOCK_CALLS;
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, 'utf8'));

function getFlag(prefix) {
  const found = args.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

function parsePairs(raw) {
  let delimiter = ',';
  let body = raw;
  if (raw.startsWith('^') && raw.indexOf('^', 1) > 1) {
    const end = raw.indexOf('^', 1);
    delimiter = raw.slice(1, end);
    body = raw.slice(end + 1);
  }
  return body.split(delimiter).map((part) => {
    const eq = part.indexOf('=');
    if (eq === -1) throw new Error('Invalid key=value pair: ' + part);
    return [part.slice(0, eq), part.slice(eq + 1)];
  });
}

function save() {
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

let mutating = false;
if (
  (args[0] === 'secrets' && (args[1] === 'create' || args[1] === 'add-iam-policy-binding')) ||
  (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'add') ||
  (args[0] === 'run' && args[1] === 'services' && args[2] === 'update')
) {
  mutating = true;
}

appendFileSync(callsFile, JSON.stringify({ args, mutating }) + '\n');

if (args[0] === 'config' && args[1] === 'get-value' && args[2] === 'project') {
  const val = process.env.MOCK_GCLOUD_CONFIG_PROJECT ?? '';
  if (val) {
    process.stdout.write(val + '\n');
  }
  process.exit(0);
}

if (args[0] === 'projects' && args[1] === 'describe') {
  if (process.env.MOCK_FAIL_PROJECTS_DESCRIBE === '1') {
    process.stderr.write('ERROR: (gcloud.projects.describe) PERMISSION_DENIED\n');
    process.exit(1);
  }
  const num = process.env.MOCK_PROJECT_NUMBER ?? '123456789012';
  process.stdout.write(num + '\n');
  process.exit(0);
}

if (args[0] === 'secrets' && args[1] === 'describe') {
  const name = args[2];
  const project = getFlag('--project=');
  if (process.env.MOCK_DESCRIBE_ERROR_RAW) {
    process.stderr.write(process.env.MOCK_DESCRIBE_ERROR_RAW);
    process.exit(Number(process.env.MOCK_DESCRIBE_ERROR_CODE || '1'));
  }
  if (process.env.MOCK_DESCRIBE_ERROR_MSG) {
    process.stderr.write(process.env.MOCK_DESCRIBE_ERROR_MSG + '\n');
    process.exit(Number(process.env.MOCK_DESCRIBE_ERROR_CODE || '1'));
  }
  if (!state.secrets[name]) {
    const customNf = process.env.MOCK_NOT_FOUND_MSG;
    if (customNf) {
      process.stderr.write(customNf + '\n');
    } else {
      process.stderr.write(`ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/${project}/secrets/${name}] not found.\n`);
    }
    process.exit(1);
  }
  process.stdout.write(`projects/${project}/secrets/${name}\n`);
  process.exit(0);
}

if (args[0] === 'secrets' && args[1] === 'create') {
  const name = args[2];
  if (state.secrets[name]) {
    process.stderr.write(`ALREADY_EXISTS: ${name}\n`);
    process.exit(18);
  }
  state.secrets[name] = {
    project: getFlag('--project='),
    replicationPolicy: getFlag('--replication-policy='),
    locations: getFlag('--locations='),
    versions: [],
    iamBindings: [],
  };
  save();
  process.exit(0);
}

if (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'list') {
  const name = args[3];
  const secret = state.secrets[name];
  if (!secret) {
    process.stderr.write(`NOT_FOUND: ${name}\n`);
    process.exit(1);
  }
  if (process.env.MOCK_FAIL_VERSIONS_LIST === '1') {
    process.stderr.write('ERROR: transient Secret Manager versions list failure\n');
    process.exit(1);
  }
  const project = getFlag('--project=');
  const fmt = getFlag('--format=') ?? '';
  const states = secret.versionStates ?? secret.versions.map(() => 'ENABLED');
  const lines = [];
  for (let i = secret.versions.length - 1; i >= 0; i -= 1) {
    const verNum = i + 1;
    const st = states[i] ?? 'ENABLED';
    const fullName = `projects/${project}/secrets/${name}/versions/${verNum}`;
    if (fmt === 'value(name,state)') {
      lines.push(`${fullName}\t${st}`);
    } else {
      lines.push(fullName);
    }
  }
  if (lines.length > 0) {
    process.stdout.write(lines.join('\n') + '\n');
  }
  process.exit(0);
}

if (args[0] === 'secrets' && args[1] === 'versions' && args[2] === 'add') {
  const name = args[3];
  const secret = state.secrets[name];
  if (!secret) {
    process.stderr.write(`NOT_FOUND: ${name}\n`);
    process.exit(1);
  }
  if (getFlag('--data-file=') !== '-') {
    process.stderr.write('Expected --data-file=- for stdin secret delivery\n');
    process.exit(1);
  }
  const payload = readFileSync(0, 'utf8');
  if (!payload || payload.length < 32) {
    process.stderr.write(`Secret payload too short: ${payload.length}\n`);
    process.exit(1);
  }
  secret.versions.push(payload);
  if (Array.isArray(secret.versionStates)) {
    secret.versionStates.push('ENABLED');
  }
  save();
  process.stdout.write(`projects/${getFlag('--project=')}/secrets/${name}/versions/${secret.versions.length}\n`);
  process.exit(0);
}

if (args[0] === 'secrets' && args[1] === 'add-iam-policy-binding') {
  const name = args[2];
  const secret = state.secrets[name];
  if (!secret) {
    process.stderr.write(`NOT_FOUND: ${name}\n`);
    process.exit(1);
  }
  const member = getFlag('--member=');
  const role = getFlag('--role=');
  const binding = `${role}:${member}`;
  if (!secret.iamBindings.includes(binding)) {
    secret.iamBindings.push(binding);
  }
  save();
  process.exit(0);
}

if (args[0] === 'run' && args[1] === 'services' && args[2] === 'update') {
  const name = args[3];
  const svc = state.services[name];
  if (!svc) {
    process.stderr.write(`Unknown service: ${name}\n`);
    process.exit(1);
  }
  for (const arg of args) {
    for (const forbidden of [
      '--set-env-vars',
      '--clear-env-vars',
      '--remove-env-vars',
      '--set-secrets',
      '--clear-secrets',
      '--remove-secrets',
    ]) {
      if (arg === forbidden || arg.startsWith(forbidden + '=')) {
        process.stderr.write(`Forbidden destructive flag: ${arg}\n`);
        process.exit(1);
      }
    }
  }
  const updateEnv = getFlag('--update-env-vars=');
  if (updateEnv) {
    for (const [k, v] of parsePairs(updateEnv)) {
      svc.env[k] = v;
    }
  }
  const updateSecrets = getFlag('--update-secrets=');
  if (updateSecrets) {
    for (const [k, v] of parsePairs(updateSecrets)) {
      svc.secrets[k] = v;
    }
  }
  save();
  process.exit(0);
}

process.stderr.write('Unhandled mock gcloud call: ' + args.join(' ') + '\n');
process.exit(1);
MOCK
chmod +x "$fixture/bin/gcloud"

assert_zero_mutating_calls() {
  local label=$1
  node --input-type=module -e '
import { readFileSync } from "node:fs";
const label = process.argv[1];
const content = readFileSync(process.env.MOCK_CALLS, "utf8").trim();
if (!content) process.exit(0);
const calls = content.split("\n").map((l) => JSON.parse(l));
const mutating = calls.filter((c) => c.mutating);
if (mutating.length > 0) {
  throw new Error(`${label}: expected 0 mutating gcloud calls, got ${mutating.length}: ${JSON.stringify(mutating)}`);
}
' -- "$label"
}

assert_rejected() {
  local label=$1
  shift
  reset_state
  local out_file="$fixture/reject.out"
  local rc=0
  "$@" >"$out_file" 2>&1 || rc=$?
  if (( rc == 0 )); then
    echo "FAIL [$label]: expected non-zero exit, got 0" >&2
    cat "$out_file" >&2
    exit 1
  fi
  if ! grep -q '^エラー:' "$out_file"; then
    echo "FAIL [$label]: expected script validation error ('エラー:'), got exit $rc:" >&2
    cat "$out_file" >&2
    exit 1
  fi
  assert_zero_mutating_calls "$label"
}

# ---------------------------------------------------------------------------
# 1. Prod and protected-tenant rejection guards (normal and --dry-run)
# ---------------------------------------------------------------------------
for mode in normal dry-run; do
  extra=()
  if [[ "$mode" == 'dry-run' ]]; then
    extra=(--dry-run)
  fi

  assert_rejected "prod project CLI ($mode)" \
    env -u APP_ENV -u GCP_PROJECT_ID -u STAGING_GCP_PROJECT_ID -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-prod-123 --public-service refill-staging-api

  assert_rejected "uppercase PROD project CLI ($mode)" \
    env -u APP_ENV -u GCP_PROJECT_ID -u STAGING_GCP_PROJECT_ID -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project Refill-PROD-999 --public-service refill-staging-api

  assert_rejected "substring prod project env ($mode)" \
    env -u APP_ENV -u STAGING_GCP_PROJECT_ID -u PROD_GCP_PROJECT_ID \
    GCP_PROJECT_ID=myprodproject STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
    bash "$setup_script" "${extra[@]}"

  assert_rejected "prod project from gcloud config ($mode)" \
    env -u APP_ENV -u GCP_PROJECT_ID -u STAGING_GCP_PROJECT_ID -u PROD_GCP_PROJECT_ID \
    MOCK_GCLOUD_CONFIG_PROJECT=refill-prod-config STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
    bash "$setup_script" "${extra[@]}"

  assert_rejected "prod public service CLI ($mode)" \
    env -u APP_ENV -u GCP_PROJECT_ID -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-prod-api

  assert_rejected "prod public service env ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    STAGING_GCP_PROJECT_ID=refill-staging-fixture STAGING_CLOUD_RUN_SERVICE=Refill-Prod-Web \
    bash "$setup_script" "${extra[@]}"

  assert_rejected "prod worker service CLI ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api --worker-service refill-prod-worker

  assert_rejected "prod worker service env ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    STAGING_GCP_PROJECT_ID=refill-staging-fixture STAGING_CLOUD_RUN_SERVICE=refill-staging-api STAGING_WORKER_SERVICE=myProdWorker \
    bash "$setup_script" "${extra[@]}"

  assert_rejected "APP_ENV=prod ($mode)" \
    env -u PROD_GCP_PROJECT_ID APP_ENV=prod \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api

  assert_rejected "APP_ENV='  PROD  ' ($mode)" \
    env -u PROD_GCP_PROJECT_ID APP_ENV='  PROD  ' \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api

  assert_rejected "APP_ENV=production ($mode)" \
    env -u PROD_GCP_PROJECT_ID APP_ENV=production \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api

  assert_rejected "PROD_GCP_PROJECT_ID leak ($mode)" \
    env -u APP_ENV -u STAGING_GCP_PROJECT_ID PROD_GCP_PROJECT_ID=refill-prod-123 GCP_PROJECT_ID=refill-staging-fixture \
    STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
    bash "$setup_script" "${extra[@]}"

  assert_rejected "prod public SA ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api \
      --public-sa refill-prod-runtime@refill-staging-fixture.iam.gserviceaccount.com

  assert_rejected "prod worker SA ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api \
      --worker-sa refill-prod-worker@refill-staging-fixture.iam.gserviceaccount.com

  assert_rejected "E2E_ALLOWED_TENANTS=default ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID E2E_ALLOWED_TENANTS=default \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api

  assert_rejected "E2E_ALLOWED_TENANTS=demo-salon ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID E2E_ALLOWED_TENANTS=demo-salon \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api

  assert_rejected "E2E_ALLOWED_TENANTS includes demo-salon ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID E2E_ALLOWED_TENANTS='e2e-test-salon,demo-salon' \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api

  assert_rejected "E2E_ALLOWED_TENANTS includes uppercase DEFAULT ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID E2E_ALLOWED_TENANTS='e2e-test-salon,DEFAULT' \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api

  assert_rejected "--allowed-tenants demo-salon ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api --allowed-tenants demo-salon

  assert_rejected "--tenant default ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api --tenant default

  assert_rejected "CLI secret flag rejected ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api --secret foo

  assert_rejected "identical public and worker service ($mode)" \
    env -u APP_ENV -u PROD_GCP_PROJECT_ID \
    bash "$setup_script" "${extra[@]}" --project refill-staging-fixture --public-service refill-staging-api --worker-service refill-staging-api
done
echo "PASS: all prod & protected-tenant guards rejected (normal and --dry-run)"

# ---------------------------------------------------------------------------
# 2. --dry-run: exits 0, zero mutating gcloud calls, safe masked output
# ---------------------------------------------------------------------------
reset_state
dry_out="$fixture/dry-run.out"
env -u APP_ENV -u PROD_GCP_PROJECT_ID \
  STAGING_GCP_PROJECT_ID=refill-staging-fixture \
  STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
  bash "$setup_script" --dry-run >"$dry_out" 2>&1

assert_zero_mutating_calls "dry-run"
grep -q 'e2e-auth-secret' "$dry_out"
grep -q 'gcloud run services update refill-staging-api' "$dry_out"
grep -q 'gcloud run services update refill-staging-smoke' "$dry_out"
grep -q -- '--update-secrets=E2E_AUTH_SECRET=e2e-auth-secret:latest' "$dry_out"
grep -q -- '--update-env-vars=\^@\^E2E_ALLOWED_TENANTS=e2e-test-salon@LINE_TENANT_LIFF_ID_E2E_TEST_SALON=2000000000-E2eTestSalon@LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON=Ue2e_staff_1,Ue2e_staff_2' "$dry_out"
grep -q 'serviceAccount:refill-runtime@refill-staging-fixture.iam.gserviceaccount.com' "$dry_out"
grep -q 'serviceAccount:refill-smoke-worker@refill-staging-fixture.iam.gserviceaccount.com' "$dry_out"
if grep -Fq "$SECRET_V1" "$dry_out" || grep -Fq "$SECRET_V2" "$dry_out"; then
  echo "FAIL: plaintext secret leaked in --dry-run output" >&2
  exit 1
fi
if grep -q 'LINE_TENANT_ACCESS_TOKEN_E2E_TEST_SALON' "$dry_out"; then
  echo "FAIL: --dry-run must not set LINE_TENANT_ACCESS_TOKEN_E2E_TEST_SALON" >&2
  exit 1
fi
echo "PASS: --dry-run safe preview with 0 mutating calls"

# ---------------------------------------------------------------------------
# 3. First run (Secret missing): creates secret, adds version via stdin, grants IAM, updates both services
# ---------------------------------------------------------------------------
reset_state
run1_out="$fixture/run1.out"
env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
  STAGING_GCP_PROJECT_ID=refill-staging-fixture \
  STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
  bash "$setup_script" >"$run1_out" 2>&1

if grep -Fq "$SECRET_V1" "$run1_out" || grep -Fq "$SECRET_V2" "$run1_out"; then
  echo "FAIL: plaintext secret leaked in run1 stdout/stderr" >&2
  exit 1
fi
if grep -Fq "$SECRET_V1" "$MOCK_CALLS" || grep -Fq "$SECRET_V2" "$MOCK_CALLS"; then
  echo "FAIL: plaintext secret passed on gcloud command line" >&2
  exit 1
fi

node --input-type=module -e '
import { readFileSync } from "node:fs";
const secretV1 = process.argv[1];
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const calls = readFileSync(process.env.MOCK_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const sec = state.secrets["e2e-auth-secret"];
if (!sec) throw new Error("e2e-auth-secret was not created");
if (sec.project !== "refill-staging-fixture") throw new Error("secret project mismatch");
if (sec.replicationPolicy !== "user-managed") throw new Error("unexpected replicationPolicy");
if (sec.locations !== "asia-northeast1") throw new Error("unexpected secret location");
if (sec.versions.length !== 1 || sec.versions[0] !== secretV1) {
  throw new Error("expected 1 secret version matching SECRET_V1");
}
const expectedBindings = [
  "roles/secretmanager.secretAccessor:serviceAccount:refill-runtime@refill-staging-fixture.iam.gserviceaccount.com",
  "roles/secretmanager.secretAccessor:serviceAccount:refill-smoke-worker@refill-staging-fixture.iam.gserviceaccount.com",
];
for (const b of expectedBindings) {
  if (!sec.iamBindings.includes(b)) {
    throw new Error("missing IAM binding: " + b);
  }
}

for (const svcName of ["refill-staging-api", "refill-staging-smoke"]) {
  const svc = state.services[svcName];
  if (svc.secrets.E2E_AUTH_SECRET !== "e2e-auth-secret:latest") {
    throw new Error(`${svcName}: missing E2E_AUTH_SECRET secret ref`);
  }
  if ("LINE_TENANT_ACCESS_TOKEN_E2E_TEST_SALON" in svc.secrets || "LINE_TENANT_ACCESS_TOKEN_E2E_TEST_SALON" in svc.env) {
    throw new Error(`${svcName}: must not configure LINE_TENANT_ACCESS_TOKEN_E2E_TEST_SALON`);
  }
  if (svc.env.E2E_ALLOWED_TENANTS !== "e2e-test-salon") {
    throw new Error(`${svcName}: E2E_ALLOWED_TENANTS mismatch: ${svc.env.E2E_ALLOWED_TENANTS}`);
  }
  if (svc.env.LINE_TENANT_LIFF_ID_E2E_TEST_SALON !== "2000000000-E2eTestSalon") {
    throw new Error(`${svcName}: LIFF ID mismatch`);
  }
  if (svc.env.LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON !== "Ue2e_staff_1,Ue2e_staff_2") {
    throw new Error(`${svcName}: staff IDs comma preservation failed: ${svc.env.LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON}`);
  }
  // Pre-existing tenant config must survive untouched.
  if (svc.env.LINE_TENANT_LIFF_ID_SALON_A !== "2000000000-SalonALiff") {
    throw new Error(`${svcName}: existing SALON_A LIFF ID wiped`);
  }
  if (svc.env.LINE_TENANT_STAFF_USER_IDS_SALON_A !== "U_STAFF_A1,U_STAFF_A2") {
    throw new Error(`${svcName}: existing SALON_A staff IDs wiped`);
  }
  if (svc.secrets.LINE_TENANT_ACCESS_TOKEN_SALON_A !== "line-tenant-access-token-salon-a:3") {
    throw new Error(`${svcName}: existing SALON_A secret wiped`);
  }
}

const createCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "create");
const versionAddCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "versions" && c.args[2] === "add");
if (createCalls.length !== 1) throw new Error(`expected 1 secrets create call, got ${createCalls.length}`);
if (versionAddCalls.length !== 1) throw new Error(`expected 1 secrets versions add call, got ${versionAddCalls.length}`);
' "$SECRET_V1"
echo "PASS: first run created secret, granted SA IAM, and updated both Cloud Run services safely"

# ---------------------------------------------------------------------------
# 4. Second run (Secret exists, NO --rotate): idempotent, no create/add version
# ---------------------------------------------------------------------------
: > "$MOCK_CALLS"
run2_out="$fixture/run2.out"
env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
  STAGING_GCP_PROJECT_ID=refill-staging-fixture \
  STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
  bash "$setup_script" >"$run2_out" 2>&1

node --input-type=module -e '
import { readFileSync } from "node:fs";
const secretV1 = process.argv[1];
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const calls = readFileSync(process.env.MOCK_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const createCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "create");
const versionAddCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "versions" && c.args[2] === "add");
if (createCalls.length !== 0) throw new Error(`expected 0 secrets create calls on rerun, got ${createCalls.length}`);
if (versionAddCalls.length !== 0) throw new Error(`expected 0 secrets versions add calls on rerun, got ${versionAddCalls.length}`);

const sec = state.secrets["e2e-auth-secret"];
if (sec.versions.length !== 1 || sec.versions[0] !== secretV1) {
  throw new Error("existing secret version was unexpectedly modified on idempotent rerun");
}
' "$SECRET_V1"
echo "PASS: second run without --rotate preserved existing secret (idempotent)"

# ---------------------------------------------------------------------------
# 5. Third run (Secret exists, WITH --rotate): adds new version without recreating secret
# ---------------------------------------------------------------------------
: > "$MOCK_CALLS"
run3_out="$fixture/run3.out"
env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
  STAGING_GCP_PROJECT_ID=refill-staging-fixture \
  STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
  bash "$setup_script" --rotate >"$run3_out" 2>&1

if grep -Fq "$SECRET_V2" "$run3_out" || grep -Fq "$SECRET_V2" "$MOCK_CALLS"; then
  echo "FAIL: rotated secret leaked in stdout/stderr or gcloud argv" >&2
  exit 1
fi

node --input-type=module -e '
import { readFileSync } from "node:fs";
const [secretV1, secretV2] = process.argv.slice(1);
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const calls = readFileSync(process.env.MOCK_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));

const createCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "create");
const versionAddCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "versions" && c.args[2] === "add");
if (createCalls.length !== 0) throw new Error(`expected 0 secrets create calls on --rotate, got ${createCalls.length}`);
if (versionAddCalls.length !== 1) throw new Error(`expected 1 secrets versions add call on --rotate, got ${versionAddCalls.length}`);

const sec = state.secrets["e2e-auth-secret"];
if (sec.versions.length !== 2 || sec.versions[0] !== secretV1 || sec.versions[1] !== secretV2) {
  throw new Error("expected rotated secret to append SECRET_V2 as version 2");
}
' "$SECRET_V1" "$SECRET_V2"
echo "PASS: --rotate appended new secret version via stdin without leaking"

# ---------------------------------------------------------------------------
# 5b. Empty existing secret (0 enabled versions, no --rotate): adds initial version without recreate
# ---------------------------------------------------------------------------
reset_state
node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
state.secrets["e2e-auth-secret"] = {
  project: "refill-staging-fixture",
  replicationPolicy: "user-managed",
  locations: "asia-northeast1",
  versions: [],
  iamBindings: [],
};
writeFileSync(process.env.MOCK_STATE, JSON.stringify(state, null, 2));
'
env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
  STAGING_GCP_PROJECT_ID=refill-staging-fixture \
  STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
  bash "$setup_script" >/dev/null
node --input-type=module -e '
import { readFileSync } from "node:fs";
const secretV1 = process.argv[1];
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const calls = readFileSync(process.env.MOCK_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const createCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "create");
const versionAddCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "versions" && c.args[2] === "add");
if (createCalls.length !== 0) throw new Error(`expected 0 secrets create calls, got ${createCalls.length}`);
if (versionAddCalls.length !== 1) throw new Error(`expected 1 secrets versions add call for empty secret, got ${versionAddCalls.length}`);
const sec = state.secrets["e2e-auth-secret"];
if (sec.versions.length !== 1 || sec.versions[0] !== secretV1) {
  throw new Error("expected empty secret to receive initial version SECRET_V1");
}
' -- "$SECRET_V1"
echo "PASS: empty existing secret recovered with initial version without recreate"

# ---------------------------------------------------------------------------
# 5c. Transient failure on gcloud secrets versions list: MUST fail non-zero and NEVER call versions add
# ---------------------------------------------------------------------------
for mode in no-rotate rotate; do
  reset_state
  node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const secretV1 = process.argv[1];
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
state.secrets["e2e-auth-secret"] = {
  project: "refill-staging-fixture",
  replicationPolicy: "user-managed",
  locations: "asia-northeast1",
  versions: [secretV1],
  iamBindings: [],
};
writeFileSync(process.env.MOCK_STATE, JSON.stringify(state, null, 2));
' -- "$SECRET_V1"

  extra=()
  if [[ "$mode" == 'rotate' ]]; then
    extra=(--rotate)
  fi
  fail_out="$fixture/versions-list-fail-${mode}.out"
  rc=0
  env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
    MOCK_FAIL_VERSIONS_LIST=1 \
    STAGING_GCP_PROJECT_ID=refill-staging-fixture \
    STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
    bash "$setup_script" "${extra[@]}" >"$fail_out" 2>&1 || rc=$?
  if (( rc == 0 )); then
    echo "FAIL [versions list error ($mode)]: expected non-zero exit, got 0" >&2
    cat "$fail_out" >&2
    exit 1
  fi
  if ! grep -q '^エラー:' "$fail_out"; then
    echo "FAIL [versions list error ($mode)]: expected explicit error message, got:" >&2
    cat "$fail_out" >&2
    exit 1
  fi
  assert_zero_mutating_calls "versions list error ($mode)"
  node --input-type=module -e '
import { readFileSync } from "node:fs";
const secretV1 = process.argv[1];
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const calls = readFileSync(process.env.MOCK_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const versionAddCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "versions" && c.args[2] === "add");
if (versionAddCalls.length !== 0) {
  throw new Error(`expected 0 secrets versions add calls when versions list fails, got ${versionAddCalls.length}`);
}
const sec = state.secrets["e2e-auth-secret"];
if (sec.versions.length !== 1 || sec.versions[0] !== secretV1) {
  throw new Error("existing secret versions must remain untouched after versions list failure");
}
' -- "$SECRET_V1"
done
echo "PASS: gcloud secrets versions list failure aborts without calling versions add (both without and with --rotate)"

# ---------------------------------------------------------------------------
# 5d. Latest version DISABLED while earlier version ENABLED:
#     without --rotate -> MUST abort non-zero with 0 mutating calls (no versions add / IAM / Cloud Run)
#     with --rotate    -> MUST add new ENABLED version and update IAM + Cloud Run
# ---------------------------------------------------------------------------
reset_state
node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const [secretV1, secretV2] = process.argv.slice(1);
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
state.secrets["e2e-auth-secret"] = {
  project: "refill-staging-fixture",
  replicationPolicy: "user-managed",
  locations: "asia-northeast1",
  versions: [secretV1, secretV2],
  versionStates: ["ENABLED", "DISABLED"],
  iamBindings: [],
};
writeFileSync(process.env.MOCK_STATE, JSON.stringify(state, null, 2));
' -- "$SECRET_V1" "$SECRET_V2"

disabled_out="$fixture/latest-disabled.out"
rc=0
env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
  STAGING_GCP_PROJECT_ID=refill-staging-fixture \
  STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
  bash "$setup_script" >"$disabled_out" 2>&1 || rc=$?
if (( rc == 0 )); then
  echo "FAIL [latest version DISABLED without --rotate]: expected non-zero exit, got 0" >&2
  cat "$disabled_out" >&2
  exit 1
fi
grep -q '^エラー:' "$disabled_out"
grep -q 'DISABLED' "$disabled_out"
grep -q -- '--rotate' "$disabled_out"
assert_zero_mutating_calls "latest version DISABLED without --rotate"
node --input-type=module -e '
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const sec = state.secrets["e2e-auth-secret"];
if (sec.versions.length !== 2) throw new Error("versions must not change when latest is DISABLED without --rotate");
if (sec.iamBindings.length !== 0) throw new Error("IAM bindings must not be modified before latest version state check");
for (const svcName of ["refill-staging-api", "refill-staging-smoke"]) {
  if ("E2E_AUTH_SECRET" in state.services[svcName].secrets) {
    throw new Error(`${svcName}: Cloud Run must not be updated when latest secret version is DISABLED`);
  }
}
'

: > "$MOCK_CALLS"
env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
  STAGING_GCP_PROJECT_ID=refill-staging-fixture \
  STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
  bash "$setup_script" --rotate >/dev/null
node --input-type=module -e '
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const sec = state.secrets["e2e-auth-secret"];
if (sec.versions.length !== 3 || sec.versionStates[2] !== "ENABLED") {
  throw new Error("expected --rotate to add ENABLED version 3 when v2 was DISABLED");
}
for (const svcName of ["refill-staging-api", "refill-staging-smoke"]) {
  if (state.services[svcName].secrets.E2E_AUTH_SECRET !== "e2e-auth-secret:latest") {
    throw new Error(`${svcName}: missing E2E_AUTH_SECRET after --rotate`);
  }
}
'
echo "PASS: non-ENABLED latest version aborts with 0 mutations without --rotate, and recovers with --rotate"

# ---------------------------------------------------------------------------
# 5e. Non-secret-NOT_FOUND gcloud secrets describe failures (including messages containing "not found"):
#     MUST NOT call secrets create, MUST preserve original exit code and stderr (normal & --rotate)
# ---------------------------------------------------------------------------
describe_error_cases=(
  "unavail|17|ERROR: (gcloud.secrets.describe) UNAVAILABLE: transient backend outage|UNAVAILABLE"
  "unavail-not-found|17|ERROR: (gcloud.secrets.describe) UNAVAILABLE: upstream endpoint not found|upstream endpoint not found"
  "cred-not-found|1|Failed to load credential file: [/tmp/missing.json]. File /tmp/missing.json was not found.|Failed to load credential file"
  "other-project-not-found|1|ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/other-staging-project/secrets/e2e-auth-secret] not found.|other-staging-project"
  "other-project-number-not-found|17|ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/999999999999/secrets/e2e-auth-secret] not found.|projects/999999999999/secrets/e2e-auth-secret"
  "other-project-number-auth-suffix|17|ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/999999999999/secrets/e2e-auth-secret] not found. This command is authenticated as user@example.com which is the active account specified by the [core/account] property.|projects/999999999999/secrets/e2e-auth-secret"
  "unavail-embedded-not-found|17|ERROR: (gcloud.secrets.describe) UNAVAILABLE: upstream returned NOT_FOUND: Secret [e2e-auth-secret] not found.|upstream returned NOT_FOUND"
  "word-boundary-foundry|1|ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [e2e-auth-secret] not foundry.|not foundry."
  $'multiline-unavail|17|ERROR: (gcloud.secrets.describe) UNAVAILABLE: upstream returned:\nNOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found. This command is authenticated with an access token from the CLOUDSDK_AUTH_ACCESS_TOKEN environment variable.|UNAVAILABLE: upstream returned:'
  $'multiline-perm-denied|17|ERROR: (gcloud.secrets.describe) PERMISSION_DENIED: caller lacks permission:\nNOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found.|PERMISSION_DENIED: caller lacks permission:'
  $'multiline-wrong-proj-num|17|ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/999999999999/secrets/e2e-auth-secret] not found.\nERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found.|projects/999999999999/secrets/e2e-auth-secret'
  $'no-error-prefix-unavail|17|UNAVAILABLE: upstream proxy failed\nERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found.|UNAVAILABLE: upstream proxy failed'
  $'no-error-prefix-perm|17|HTTP 403 / PERMISSION_DENIED: forbidden\nERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found.|HTTP 403 / PERMISSION_DENIED: forbidden'
  $'no-error-prefix-wrong-proj-num|17|NOT_FOUND: Secret [projects/999999999999/secrets/e2e-auth-secret] not found.\nERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found.|projects/999999999999/secrets/e2e-auth-secret'
)

for case_spec in "${describe_error_cases[@]}"; do
  case_id="${case_spec%%|*}"
  rest="${case_spec#*|}"
  expected_rc="${rest%%|*}"
  rest="${rest#*|}"
  err_msg="${rest%|*}"
  expected_snippet="${rest##*|}"
  for mode in no-rotate rotate; do
    reset_state
    node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const secretV1 = process.argv[1];
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
state.secrets["e2e-auth-secret"] = {
  project: "refill-staging-fixture",
  replicationPolicy: "user-managed",
  locations: "asia-northeast1",
  versions: [secretV1],
  versionStates: ["ENABLED"],
  iamBindings: [],
};
writeFileSync(process.env.MOCK_STATE, JSON.stringify(state, null, 2));
' -- "$SECRET_V1"

    extra=()
    if [[ "$mode" == 'rotate' ]]; then
      extra=(--rotate)
    fi
    err_out="$fixture/describe-${case_id}-${mode}.out"
    rc=0
    env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
      MOCK_PROJECT_NUMBER=123456789012 \
      MOCK_DESCRIBE_ERROR_MSG="$err_msg" \
      MOCK_DESCRIBE_ERROR_CODE="$expected_rc" \
      STAGING_GCP_PROJECT_ID=refill-staging-fixture \
      STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
      bash "$setup_script" "${extra[@]}" >"$err_out" 2>&1 || rc=$?
    if (( rc != expected_rc )); then
      echo "FAIL [describe ${case_id} (${mode})]: expected original exit code ${expected_rc}, got ${rc}" >&2
      cat "$err_out" >&2
      exit 1
    fi
    while IFS= read -r expected_line; do
      if ! grep -Fq -- "$expected_line" "$err_out"; then
        echo "FAIL [describe ${case_id} (${mode})]: original error line was not preserved: ${expected_line}" >&2
        cat "$err_out" >&2
        exit 1
      fi
    done <<< "$err_msg"
    assert_zero_mutating_calls "describe ${case_id} (${mode})"
    node --input-type=module -e '
import { readFileSync } from "node:fs";
const calls = readFileSync(process.env.MOCK_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const createCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "create");
if (createCalls.length !== 0) {
  throw new Error(`expected 0 secrets create calls on describe error, got ${createCalls.length}`);
}
'
  done
done
echo "PASS: non-secret-NOT_FOUND gcloud secrets describe errors (incl. credential/endpoint/other-project-number) preserve exit code & stderr with 0 create calls"

# Also verify numeric project NOT_FOUND aborts safely when gcloud projects describe fails.
for mode in no-rotate rotate; do
  reset_state
  extra=()
  if [[ "$mode" == 'rotate' ]]; then
    extra=(--rotate)
  fi
  proj_fail_out="$fixture/projects-describe-fail-${mode}.out"
  proj_fail_msg='ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found.'
  rc=0
  env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
    MOCK_FAIL_PROJECTS_DESCRIBE=1 \
    MOCK_DESCRIBE_ERROR_MSG="$proj_fail_msg" \
    MOCK_DESCRIBE_ERROR_CODE=17 \
    STAGING_GCP_PROJECT_ID=refill-staging-fixture \
    STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
    bash "$setup_script" "${extra[@]}" >"$proj_fail_out" 2>&1 || rc=$?
  if (( rc != 17 )); then
    echo "FAIL [projects describe failure ($mode)]: expected exit 17, got $rc" >&2
    cat "$proj_fail_out" >&2
    exit 1
  fi
  grep -Fq "$proj_fail_msg" "$proj_fail_out"
  assert_zero_mutating_calls "projects describe failure ($mode)"
done

# Verify trailing blank line (\n\n) in gcloud secrets describe stderr is preserved byte-for-byte.
for mode in no-rotate rotate; do
  reset_state
  extra=()
  if [[ "$mode" == 'rotate' ]]; then
    extra=(--rotate)
  fi
  raw_out="$fixture/describe-trailing-nl-${mode}.out"
  raw_stderr=$'ERROR: (gcloud.secrets.describe) UNAVAILABLE: trailing blank line\n\n'
  rc=0
  env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
    MOCK_DESCRIBE_ERROR_RAW="$raw_stderr" \
    MOCK_DESCRIBE_ERROR_CODE=17 \
    STAGING_GCP_PROJECT_ID=refill-staging-fixture \
    STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
    bash "$setup_script" "${extra[@]}" >"$raw_out" 2>&1 || rc=$?
  if (( rc != 17 )); then
    echo "FAIL [trailing blank line ($mode)]: expected exit 17, got $rc" >&2
    cat "$raw_out" >&2
    exit 1
  fi
  node --input-type=module -e '
import { readFileSync } from "node:fs";
const [outPath, expectedPrefix] = process.argv.slice(1);
const actual = readFileSync(outPath, "utf8");
if (!actual.startsWith(expectedPrefix)) {
  throw new Error(`Trailing blank line was stripped from stderr. Actual prefix: ${JSON.stringify(actual.slice(0, expectedPrefix.length + 20))}`);
}
' -- "$raw_out" "$raw_stderr"
  assert_zero_mutating_calls "trailing blank line ($mode)"
done
echo "PASS: trailing blank lines in gcloud secrets describe stderr are preserved verbatim"

# ---------------------------------------------------------------------------
# 5f. Positive target-secret NOT_FOUND formats (project ID, project number, short name) all create cleanly
# ---------------------------------------------------------------------------
positive_not_found_msgs=(
  "ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/refill-staging-fixture/secrets/e2e-auth-secret] not found."
  "ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found."
  "ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found. This command is authenticated with an access token from the CLOUDSDK_AUTH_ACCESS_TOKEN environment variable."
  "ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found. This command is authenticated as user@example.com which is the active account specified by the [core/account] property."
  $'WARNING: Some unrelated gcloud warning before error.\nERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [projects/123456789012/secrets/e2e-auth-secret] not found. This command is authenticated with an access token from the CLOUDSDK_AUTH_ACCESS_TOKEN environment variable.'
  "ERROR: (gcloud.secrets.describe) NOT_FOUND: Secret [e2e-auth-secret] not found."
  "NOT_FOUND: Secret [e2e-auth-secret] was not found"
)
for nf_msg in "${positive_not_found_msgs[@]}"; do
  for mode in no-rotate rotate; do
    reset_state
    extra=()
    if [[ "$mode" == 'rotate' ]]; then
      extra=(--rotate)
    fi
    env -u PROD_GCP_PROJECT_ID APP_ENV=staging \
      MOCK_PROJECT_NUMBER=123456789012 \
      MOCK_NOT_FOUND_MSG="$nf_msg" \
      STAGING_GCP_PROJECT_ID=refill-staging-fixture \
      STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
      bash "$setup_script" "${extra[@]}" >/dev/null
    node --input-type=module -e '
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const calls = readFileSync(process.env.MOCK_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const createCalls = calls.filter((c) => c.args[0] === "secrets" && c.args[1] === "create");
if (createCalls.length !== 1) throw new Error(`expected 1 secrets create call, got ${createCalls.length}`);
if (!state.secrets["e2e-auth-secret"] || state.secrets["e2e-auth-secret"].versions.length !== 1) {
  throw new Error("expected secret to be created with 1 version for valid NOT_FOUND format");
}
'
  done
done
echo "PASS: valid target-secret NOT_FOUND formats (incl. real gcloud auth suffixes, normal & --rotate) create secret cleanly"

# ---------------------------------------------------------------------------
# 6. Project resolution from gcloud config + custom SA overrides
# ---------------------------------------------------------------------------
reset_state
env -u APP_ENV -u GCP_PROJECT_ID -u STAGING_GCP_PROJECT_ID -u PROD_GCP_PROJECT_ID \
  MOCK_GCLOUD_CONFIG_PROJECT=refill-staging-fixture \
  STAGING_CLOUD_RUN_SERVICE=refill-staging-api \
  bash "$setup_script" \
    --public-sa custom-public@refill-staging-fixture.iam.gserviceaccount.com \
    --worker-sa custom-worker@refill-staging-fixture.iam.gserviceaccount.com >/dev/null

node --input-type=module -e '
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.MOCK_STATE, "utf8"));
const sec = state.secrets["e2e-auth-secret"];
for (const member of [
  "roles/secretmanager.secretAccessor:serviceAccount:custom-public@refill-staging-fixture.iam.gserviceaccount.com",
  "roles/secretmanager.secretAccessor:serviceAccount:custom-worker@refill-staging-fixture.iam.gserviceaccount.com",
]) {
  if (!sec.iamBindings.includes(member)) {
    throw new Error("missing custom SA IAM binding: " + member);
  }
}
'
echo "PASS: gcloud config staging project resolution and custom SA overrides"

# ---------------------------------------------------------------------------
# 7. Static safety checks on setup-staging-e2e.sh and staging-e2e.yml
# ---------------------------------------------------------------------------
if grep -Eq -- '--(set|clear|remove)-env-vars|--(set|clear|remove)-secrets' "$setup_script"; then
  echo "FAIL: setup-staging-e2e.sh must not use destructive Cloud Run flags" >&2
  exit 1
fi

if [[ -f "$workflow_file" ]] && command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' >/dev/null 2>&1; then
  python3 - "$workflow_file" <<'PY'
import sys, yaml
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    raw = f.read()
doc = yaml.safe_load(raw)
triggers = doc.get('on', doc.get(True))
assert isinstance(triggers, dict), 'workflow triggers must be a mapping'
assert 'workflow_run' not in triggers, 'staging-e2e.yml must not use workflow_run (staging env restricts branch to staging)'
wf_call = triggers.get('workflow_call', {})
assert isinstance(wf_call, dict), 'workflow_call trigger must be defined'
call_inputs = wf_call.get('inputs', {})
assert call_inputs.get('expected_revision', {}).get('required') is True, 'workflow_call.inputs.expected_revision must be required'
assert call_inputs.get('expected_revision', {}).get('type') == 'string'
for opt in ('base_url', 'checkout_ref', 'require_staging_flow'):
    assert opt in call_inputs, f'workflow_call.inputs must define {opt}'
dispatch_inputs = triggers.get('workflow_dispatch', {}).get('inputs', {})
assert 'require_staging_flow' in dispatch_inputs, 'workflow_dispatch must define require_staging_flow input'
assert dispatch_inputs['require_staging_flow'].get('type') == 'boolean'
assert dispatch_inputs['require_staging_flow'].get('default') is False
assert 'base_url' in dispatch_inputs, 'workflow_dispatch must define base_url input'
assert 'expected_revision' in dispatch_inputs, 'workflow_dispatch must define expected_revision input'
assert doc.get('permissions') == {'contents': 'read'}, 'top-level permissions must be minimal {contents: read}'
assert 'concurrency' not in doc, 'top-level concurrency must be absent to avoid deadlock with job-level concurrency'
jobs = doc.get('jobs', {})
assert len(jobs) == 1, 'expected single serialized job'
job = next(iter(jobs.values()))
assert job.get('environment') == 'staging', 'job must target environment: staging only'
job_conc = job.get('concurrency', {})
assert job_conc.get('group') == 'staging-e2e', 'job-level concurrency group must be staging-e2e'
assert job_conc.get('cancel-in-progress') is False, 'job-level concurrency cancel-in-progress must be false'
assert job_conc.get('queue') == 'max', 'job-level concurrency must set queue: max so manual dispatch does not cancel queued auto E2E'
assert job.get('permissions') == {'contents': 'read'}, 'job permissions must be minimal {contents: read}'
assert 'prod' not in str(job.get('environment', '')).lower()
assert 'environment: prod' not in raw, 'workflow must never reference prod environment'
assert 'PROD_' not in raw, 'workflow must never reference PROD_* variables/secrets'
assert '::warning::Revision comparison:' not in raw, 'revision mismatch must fail hard rather than warn'
assert '--retry' not in raw, 'staging-e2e.yml must not use curl --retry'
assert 'PLAYWRIGHT_HTML_OPEN: never' in raw, 'must set PLAYWRIGHT_HTML_OPEN: never'
assert 'PLAYWRIGHT_HTML_OUTPUT_DIR: playwright-report/lp' in raw, 'LP E2E must output HTML report to playwright-report/lp'
assert 'PLAYWRIGHT_HTML_OUTPUT_DIR: playwright-report/staging' in raw, 'staging E2E must output HTML report to playwright-report/staging'
assert 'npm run e2e:lp -- --reporter=list,html' in raw, 'LP E2E must pass --reporter=list,html'
assert 'npm run e2e:staging -- --reporter=list,html' in raw, 'staging E2E must pass --reporter=list,html'
PY
  echo "PASS: .github/workflows/staging-e2e.yml YAML & safety invariants"
fi

echo "ALL SETUP-STAGING-E2E TESTS PASSED"
