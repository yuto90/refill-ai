#!/usr/bin/env bash
# Exercise prod deploy scripts and workflow invariants locally with mocked gcloud (no cloud credentials).
set -euo pipefail

repo_root=$(cd "$(dirname "$0")/.." && pwd)
deploy_public="$repo_root/scripts/deploy-prod.sh"
deploy_worker="$repo_root/scripts/deploy-prod-worker.sh"
workflow_file="$repo_root/.github/workflows/deploy-prod.yml"

fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT

export RUNNER_TEMP="$fixture/tmp"
export MOCK_GCLOUD_STATE="$fixture/state.json"
export MOCK_GCLOUD_CALLS="$fixture/calls.jsonl"
export PATH="$fixture/bin:$PATH"
mkdir -p "$fixture/bin" "$fixture/repo" "$RUNNER_TEMP"
printf '{"type":"module"}\n' > "$fixture/bin/package.json"

readonly DIGEST="asia-northeast1-docker.pkg.dev/refill-prod-fixture/cloud-run-source-deploy/refill-prod-api@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

cat > "$MOCK_GCLOUD_STATE" <<EOF
{
  "services": {
    "refill-prod-api": {
      "latestRevision": "refill-prod-api-00001-aaa",
      "env": {
        "APP_ENV": "prod",
        "CUSTOM_EXISTING_VAR": "keep-me",
        "LINE_TENANT_LIFF_ID_SALON_A": "2000000000-SalonALiff",
        "LINE_TENANT_LOGIN_CHANNEL_ID_SALON_A": "2000000000",
        "LINE_TENANT_STAFF_USER_IDS_SALON_A": "U_STAFF_A1,U_STAFF_A2"
      },
      "secrets": {
        "LINE_TENANT_ACCESS_TOKEN_SALON_A": "line-tenant-access-token-salon-a:3",
        "LINE_TENANT_ACCESS_TOKEN_SHOP_01": "line-tenant-access-token-shop-01:5"
      }
    },
    "refill-prod-worker": {
      "latestRevision": "refill-prod-worker-00001-aaa",
      "env": {
        "REFILL_SERVICE_ROLE": "line-receipt-worker",
        "LINE_TENANT_LIFF_ID_SALON_A": "2000000000-SalonALiff",
        "LINE_TENANT_STAFF_USER_IDS_SALON_A": "U_STAFF_A1,U_STAFF_A2",
        "LINE_STAFF_USER_IDS": "U_STAFF_DEFAULT",
        "REFILL_STAFF_USER_IDS": "U_LEGACY_STAFF_1",
        "REFILL_NOTIFY_LIMIT": "5"
      },
      "secrets": {
        "LINE_TENANT_ACCESS_TOKEN_SALON_A": "line-tenant-access-token-salon-a:3",
        "LINE_TENANT_ACCESS_TOKEN_SHOP_01": "line-tenant-access-token-shop-01:5"
      }
    }
  },
  "revisions": {
    "refill-prod-api-00001-aaa": "$DIGEST",
    "refill-prod-api-00002-bbb": "$DIGEST"
  }
}
EOF
: > "$MOCK_GCLOUD_CALLS"

cat > "$fixture/bin/gcloud" <<'MOCK'
#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const stateFile = process.env.MOCK_GCLOUD_STATE;
const callsFile = process.env.MOCK_GCLOUD_CALLS;
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, 'utf8'));

appendFileSync(callsFile, JSON.stringify({ args }) + '\n');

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
    if (eq === -1) throw new Error('Invalid pair: ' + part);
    return [part.slice(0, eq), part.slice(eq + 1)];
  });
}

function save() {
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

if (args[0] === 'run' && args[1] === 'services' && args[2] === 'describe') {
  const name = args[3];
  const svc = state.services[name];
  if (!svc) process.exit(1);
  const fmt = getFlag('--format=');
  if (fmt === 'value(status.latestReadyRevisionName)') {
    process.stdout.write(svc.latestRevision + '\n');
    process.exit(0);
  }
  process.exit(1);
}

if (args[0] === 'run' && args[1] === 'revisions' && args[2] === 'describe') {
  const rev = args[3];
  const fmt = getFlag('--format=');
  if (fmt === 'value(status.imageDigest)') {
    if (process.env.MOCK_BAD_IMAGE === '1') {
      process.stdout.write('asia-northeast1-docker.pkg.dev/refill-prod-fixture/app/img:latest\n');
      process.exit(0);
    }
    const digest = state.revisions[rev];
    if (!digest) process.exit(1);
    process.stdout.write(digest + '\n');
    process.exit(0);
  }
  process.exit(1);
}

if (args[0] === 'run' && args[1] === 'deploy') {
  const name = args[2];
  const svc = state.services[name];
  if (!svc) {
    process.stderr.write(`Unknown service: ${name}\n`);
    process.exit(1);
  }

  // Enforce no destructive or secret-mutating flags ever reach Cloud Run.
  for (const arg of args) {
    for (const forbidden of [
      '--set-env-vars',
      '--clear-env-vars',
      '--remove-env-vars',
      '--set-secrets',
      '--update-secrets',
      '--clear-secrets',
      '--remove-secrets',
      '--allow-unauthenticated',
    ]) {
      if (arg === forbidden || arg.startsWith(forbidden + '=')) {
        process.stderr.write(`Forbidden flag: ${arg}\n`);
        process.exit(1);
      }
    }
    if (arg.includes('LINE_CHANNEL_SECRET')) {
      process.stderr.write(`Forbidden secret reference: ${arg}\n`);
      process.exit(1);
    }
  }

  const src = getFlag('--source=');
  if (src) {
    if (!existsSync(join(src, 'package.json'))) {
      process.stderr.write('Missing package.json in staged source\n');
      process.exit(1);
    }
    if (existsSync(join(src, 'gha-creds-test.json')) || existsSync(join(src, '.git'))) {
      process.stderr.write('Untracked/secret files leaked into staged source\n');
      process.exit(1);
    }
  }

  const image = getFlag('--image=');
  if (image) {
    svc.image = image;
  }
  svc.serviceAccount = getFlag('--service-account=');
  svc.ingress = getFlag('--ingress=');
  svc.invokerIamCheck = args.includes('--invoker-iam-check');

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

  if (process.env.FAIL_AT === 'deploy') {
    process.exit(1);
  }

  const nextRev = name + '-00002-bbb';
  svc.latestRevision = nextRev;
  save();
  process.stdout.write(nextRev + '\n');
  process.exit(0);
}

process.stderr.write('Unhandled mock gcloud call: ' + args.join(' ') + '\n');
process.exit(1);
MOCK
chmod +x "$fixture/bin/gcloud"

# Provide a failing terraform stub to prove deploy-prod.sh never auto-runs terraform apply.
cat > "$fixture/bin/terraform" <<'MOCK'
#!/usr/bin/env bash
echo "ERROR: deploy-prod.sh must not invoke terraform automatically" >&2
exit 99
MOCK
chmod +x "$fixture/bin/terraform"

cd "$fixture/repo"
git init -q
git config user.name fixture
git config user.email fixture@example.invalid
git -c commit.gpgsign=false commit -q --allow-empty -m empty

export GCP_PROJECT_ID=refill-prod-fixture
export GCP_REGION=asia-northeast1
export PROD_CLOUD_RUN_SERVICE=refill-prod-api
export PROD_WORKER_SERVICE=refill-prod-worker
export LINE_WORKER_URL=https://refill-prod-worker-xyz.a.run.app
export GITHUB_OUTPUT="$fixture/github-output"
export GITHUB_SHA
GITHUB_SHA=$(git rev-parse HEAD)

# 1. Missing package.json / Dockerfile must fail before any gcloud call.
: > "$MOCK_GCLOUD_CALLS"
if bash "$deploy_public" >/dev/null 2>&1; then
  echo 'FAIL: missing application source was accepted' >&2
  exit 1
fi
[[ ! -s "$MOCK_GCLOUD_CALLS" ]]

# Commit minimal app + create untracked credential file that must NOT be staged.
echo '{}' > package.json
git add package.json
git -c commit.gpgsign=false commit -qm 'Add package.json'
GITHUB_SHA=$(git rev-parse HEAD)
touch gha-creds-test.json

# 2. Validation guards fail before any gcloud call.
for bad_url in 'http://refill-prod-worker.run.app' 'https://refill-prod-worker.run.app/path' 'https://bad,comma.run.app'; do
  : > "$MOCK_GCLOUD_CALLS"
  if LINE_WORKER_URL="$bad_url" bash "$deploy_public" >/dev/null 2>&1; then
    echo "FAIL: invalid LINE_WORKER_URL '$bad_url' was accepted" >&2
    exit 1
  fi
  [[ ! -s "$MOCK_GCLOUD_CALLS" ]]
done

: > "$MOCK_GCLOUD_CALLS"
if PROD_CLOUD_RUN_SERVICE='Invalid_Service' bash "$deploy_public" >/dev/null 2>&1; then
  echo 'FAIL: invalid PROD_CLOUD_RUN_SERVICE was accepted' >&2
  exit 1
fi
[[ ! -s "$MOCK_GCLOUD_CALLS" ]]

# 3. Deploy public prod service (defaults queue & dispatch SA from infra/envs/prod) with --update-env-vars only.
: > "$GITHUB_OUTPUT"
: > "$MOCK_GCLOUD_CALLS"
bash "$deploy_public"
grep -qx 'revision=refill-prod-api-00002-bbb' "$GITHUB_OUTPUT"

# Confirm no secret flags were passed and per-tenant secrets, LIFF IDs, and staff IDs survived untouched.
node --input-type=module -e '
import { readFileSync } from "node:fs";
const calls = readFileSync(process.env.MOCK_GCLOUD_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
if (calls.length !== 1) throw new Error("expected 1 gcloud call, got " + calls.length);
const args = calls[0].args;
if (!args.some((a) => a.startsWith("--update-env-vars="))) throw new Error("missing --update-env-vars");
if (args.some((a) => a.includes("secrets"))) throw new Error("unexpected secrets flag");
if (args.includes("--invoker-iam-check")) throw new Error("public deploy must not pass --invoker-iam-check");
if (!args.includes("--service-account=refill-runtime@refill-prod-fixture.iam.gserviceaccount.com")) {
  throw new Error("missing prod runtime service account");
}
if (!args.includes("--build-service-account=projects/refill-prod-fixture/serviceAccounts/refill-build@refill-prod-fixture.iam.gserviceaccount.com")) {
  throw new Error("missing prod build service account");
}
const state = JSON.parse(readFileSync(process.env.MOCK_GCLOUD_STATE, "utf8"));
const pub = state.services["refill-prod-api"];
if (pub.env.APP_ENV !== "prod") throw new Error("APP_ENV must be prod");
if (pub.env.GOOGLE_CLOUD_PROJECT !== "refill-prod-fixture") throw new Error("GOOGLE_CLOUD_PROJECT mismatch");
if (pub.env.TASKS_REGION !== "asia-northeast1") throw new Error("TASKS_REGION mismatch");
if (pub.env.LINE_TASK_QUEUE !== "refill-prod-line-receipts") throw new Error("default queue mismatch");
if (pub.env.LINE_TASK_SERVICE_ACCOUNT !== "refill-line-dispatch@refill-prod-fixture.iam.gserviceaccount.com") {
  throw new Error("default dispatch SA mismatch");
}
if (pub.env.LINE_WORKER_URL !== "https://refill-prod-worker-xyz.a.run.app") throw new Error("LINE_WORKER_URL mismatch");
if (pub.env.CUSTOM_EXISTING_VAR !== "keep-me") throw new Error("existing env var was wiped");
if (pub.env.LINE_TENANT_LIFF_ID_SALON_A !== "2000000000-SalonALiff") throw new Error("salon-a LIFF ID was wiped");
if (pub.env.LINE_TENANT_LOGIN_CHANNEL_ID_SALON_A !== "2000000000") throw new Error("salon-a login channel ID was wiped");
if (pub.env.LINE_TENANT_STAFF_USER_IDS_SALON_A !== "U_STAFF_A1,U_STAFF_A2") throw new Error("salon-a staff IDs were wiped");
if ("LINE_CHANNEL_SECRET" in pub.secrets) throw new Error("unexpected LINE_CHANNEL_SECRET on public service");
if (pub.secrets.LINE_TENANT_ACCESS_TOKEN_SALON_A !== "line-tenant-access-token-salon-a:3") throw new Error("salon-a token was wiped");
if (pub.secrets.LINE_TENANT_ACCESS_TOKEN_SHOP_01 !== "line-tenant-access-token-shop-01:5") throw new Error("shop-01 token was wiped");
'

# 4. Legacy PROD_LINE_SECRET_VERSION env var must be completely ignored without touching secrets.
for legacy_ver in latest 7; do
  : > "$GITHUB_OUTPUT"
  : > "$MOCK_GCLOUD_CALLS"
  PROD_LINE_SECRET_VERSION="$legacy_ver" bash "$deploy_public"
  grep -qx 'revision=refill-prod-api-00002-bbb' "$GITHUB_OUTPUT"
done
node --input-type=module -e '
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.MOCK_GCLOUD_STATE, "utf8"));
const pub = state.services["refill-prod-api"];
if ("LINE_CHANNEL_SECRET" in pub.secrets) throw new Error("LINE_CHANNEL_SECRET must never be set");
if (pub.secrets.LINE_TENANT_ACCESS_TOKEN_SALON_A !== "line-tenant-access-token-salon-a:3") throw new Error("salon-a token was wiped");
if (pub.secrets.LINE_TENANT_ACCESS_TOKEN_SHOP_01 !== "line-tenant-access-token-shop-01:5") throw new Error("shop-01 token was wiped");
if (pub.env.LINE_TENANT_LIFF_ID_SALON_A !== "2000000000-SalonALiff") throw new Error("salon-a LIFF ID was wiped");
if (pub.env.LINE_TENANT_STAFF_USER_IDS_SALON_A !== "U_STAFF_A1,U_STAFF_A2") throw new Error("salon-a staff IDs were wiped");
'

# 5. Worker safety checks: reject identical service name and non-digest image.
: > "$MOCK_GCLOUD_CALLS"
if PROD_WORKER_SERVICE="$PROD_CLOUD_RUN_SERVICE" bash "$deploy_worker" >/dev/null 2>&1; then
  echo 'FAIL: worker deploy accepted identical public/worker service name' >&2
  exit 1
fi
[[ ! -s "$MOCK_GCLOUD_CALLS" ]]

if MOCK_BAD_IMAGE=1 PUBLIC_REVISION=refill-prod-api-00002-bbb bash "$deploy_worker" >/dev/null 2>&1; then
  echo 'FAIL: worker deploy accepted non-digest image tag' >&2
  exit 1
fi

# 6. Deploy private prod worker with PUBLIC_REVISION from deploy-prod.sh output.
: > "$GITHUB_OUTPUT"
: > "$MOCK_GCLOUD_CALLS"
PUBLIC_REVISION=refill-prod-api-00002-bbb bash "$deploy_worker"
grep -qx 'worker_revision=refill-prod-worker-00002-bbb' "$GITHUB_OUTPUT"

node --input-type=module -e '
import { readFileSync } from "node:fs";
const expectedDigest = process.argv[1];
const calls = readFileSync(process.env.MOCK_GCLOUD_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
if (calls.length !== 2) throw new Error("expected 2 gcloud calls (revisions describe + deploy), got " + calls.length);
if (calls[0].args.slice(0, 4).join(" ") !== "run revisions describe refill-prod-api-00002-bbb") {
  throw new Error("expected worker to look up PUBLIC_REVISION directly");
}
const deployArgs = calls[1].args;
for (const required of [
  "--image=" + expectedDigest,
  "--service-account=refill-line-worker@refill-prod-fixture.iam.gserviceaccount.com",
  "--ingress=internal",
  "--invoker-iam-check",
  "--min=0",
  "--max=1",
  "--concurrency=1",
  "--timeout=30s",
]) {
  if (!deployArgs.includes(required)) throw new Error("missing worker deploy flag: " + required);
}
const state = JSON.parse(readFileSync(process.env.MOCK_GCLOUD_STATE, "utf8"));
const worker = state.services["refill-prod-worker"];
if (worker.image !== expectedDigest) throw new Error("worker image digest mismatch");
if (worker.env.REFILL_SERVICE_ROLE !== "line-receipt-worker") throw new Error("REFILL_SERVICE_ROLE mismatch");
if (worker.env.APP_ENV !== "prod") throw new Error("worker APP_ENV must be prod");
if (worker.env.LINE_TASK_QUEUE !== "refill-prod-line-receipts") throw new Error("worker queue mismatch");
if (worker.env.GOOGLE_CLOUD_PROJECT !== "refill-prod-fixture") throw new Error("worker project mismatch");
if (worker.env.TASKS_REGION !== "asia-northeast1") throw new Error("worker region mismatch");
if (worker.env.LINE_WORKER_URL !== "https://refill-prod-worker-xyz.a.run.app") throw new Error("worker URL mismatch");
if (worker.env.LINE_TASK_SERVICE_ACCOUNT !== "refill-line-dispatch@refill-prod-fixture.iam.gserviceaccount.com") {
  throw new Error("worker dispatch SA mismatch");
}
// Existing per-tenant tokens, LIFF IDs, staff IDs, and tuning vars must survive untouched.
if (worker.env.LINE_TENANT_LIFF_ID_SALON_A !== "2000000000-SalonALiff") throw new Error("tenant LIFF ID wiped");
if (worker.env.LINE_TENANT_STAFF_USER_IDS_SALON_A !== "U_STAFF_A1,U_STAFF_A2") throw new Error("tenant staff IDs wiped");
if (worker.env.LINE_STAFF_USER_IDS !== "U_STAFF_DEFAULT") throw new Error("default staff IDs wiped");
if (worker.env.REFILL_STAFF_USER_IDS !== "U_LEGACY_STAFF_1") throw new Error("REFILL_STAFF_USER_IDS wiped");
if (worker.env.REFILL_NOTIFY_LIMIT !== "5") throw new Error("REFILL_NOTIFY_LIMIT wiped");
if (worker.secrets.LINE_TENANT_ACCESS_TOKEN_SALON_A !== "line-tenant-access-token-salon-a:3") throw new Error("salon-a token wiped");
if (worker.secrets.LINE_TENANT_ACCESS_TOKEN_SHOP_01 !== "line-tenant-access-token-shop-01:5") throw new Error("shop-01 token wiped");
' "$DIGEST"

# 7. Worker fallback without PUBLIC_REVISION resolves latestReadyRevisionName from PROD_CLOUD_RUN_SERVICE.
: > "$MOCK_GCLOUD_CALLS"
bash "$deploy_worker"
node --input-type=module -e '
import { readFileSync } from "node:fs";
const calls = readFileSync(process.env.MOCK_GCLOUD_CALLS, "utf8").trim().split("\n").map((l) => JSON.parse(l));
if (calls.length !== 3) throw new Error("expected 3 gcloud calls (services describe + revisions describe + deploy)");
if (calls[0].args.slice(0, 4).join(" ") !== "run services describe refill-prod-api") {
  throw new Error("expected services describe fallback");
}
'

# 8. Verify .github/workflows/deploy-prod.yml safety invariants (plus YAML AST parse when python3/PyYAML is available).
if command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' >/dev/null 2>&1; then
  python3 - "$workflow_file" <<'PY'
import sys, yaml
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    doc = yaml.safe_load(f)
triggers = doc.get('on', doc.get(True))
assert isinstance(triggers, dict), 'workflow triggers must be a mapping'
assert triggers.get('push', {}).get('branches') == ['main'], 'push trigger must only target [main]'
assert 'workflow_dispatch' in triggers, 'workflow_dispatch must be configured'
release_job = doc['jobs']['release']
assert release_job.get('environment') == 'prod', 'release job must use environment: prod'
PY
fi
node --input-type=module -e '
import { readFileSync } from "node:fs";
const yml = readFileSync(process.argv[1], "utf8");
const deployPublic = readFileSync(process.argv[2], "utf8");
for (const [label, content] of [["deploy-prod.yml", yml], ["deploy-prod.sh", deployPublic]]) {
  if (/STAGING_LINE_SECRET_VERSION|PROD_LINE_SECRET_VERSION|LINE_CHANNEL_SECRET/.test(content)) {
    throw new Error(`${label} must not reference legacy channel secret env vars`);
  }
  if (/--(set|clear|remove)-env-vars|--(set|update|clear|remove)-secrets/.test(content)) {
    throw new Error(`${label} must not use destructive or secret-mutating gcloud flags`);
  }
  if (/\/webhook/.test(content)) {
    throw new Error(`${label} must not reference legacy /webhook endpoint`);
  }
  if (/E2E_AUTH_SECRET|E2E_ALLOWED_TENANTS|\bE2E_[A-Z0-9_]+\b/.test(content)) {
    throw new Error(`${label} must not reference staging-only E2E_* configuration`);
  }
}
if (!/--update-env-vars=/.test(deployPublic)) {
  throw new Error("deploy-prod.sh must use --update-env-vars");
}
if (!/push:\s*\n\s*branches:\s*\[main\]/.test(yml)) {
  throw new Error("deploy-prod.yml push trigger must target only [main]");
}
if (/push:\s*\n\s*branches:[^\n]*staging/.test(yml)) {
  throw new Error("deploy-prod.yml push trigger must never include staging");
}
if (!/workflow_dispatch:/.test(yml)) {
  throw new Error("deploy-prod.yml must allow manual workflow_dispatch");
}
if (!/environment:\s*prod\b/.test(yml)) {
  throw new Error("deploy-prod.yml release job must use GitHub environment: prod");
}
if (!/github\.ref == '\''refs\/heads\/main'\''/.test(yml)) {
  throw new Error("deploy-prod.yml must restrict release to refs/heads/main");
}
if (!/bash scripts\/deploy-prod\.sh/.test(yml) || !/bash scripts\/deploy-prod-worker\.sh/.test(yml)) {
  throw new Error("deploy-prod.yml must invoke deploy-prod.sh and deploy-prod-worker.sh");
}
if (!/PUBLIC_REVISION:\s*\$\{\{\s*steps\.deploy\.outputs\.revision\s*\}\}/.test(yml)) {
  throw new Error("deploy-prod.yml must pass PUBLIC_REVISION from deploy step to worker deploy");
}
if (/terraform\s+.*apply/.test(yml)) {
  throw new Error("deploy-prod.yml must not auto-run terraform apply");
}
if (/check-health\.sh\s+"\$url"\s+"\$\{?EXPECTED_REVISION/.test(yml)) {
  throw new Error("deploy-prod.yml must not require staging-only X-Cloud-Run-Revision header on prod /health");
}
' "$workflow_file" "$deploy_public"

# 9. Verify prod deploy worker, prod workflow, prod Terraform, and deployed prod service state contain NO E2E_* configuration.
node --input-type=module -e '
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const repoRoot = process.argv[1];
const state = JSON.parse(readFileSync(process.env.MOCK_GCLOUD_STATE, "utf8"));
const e2ePattern = /E2E_AUTH_SECRET|E2E_ALLOWED_TENANTS|\bE2E_[A-Z0-9_]+\b/;

for (const svcName of ["refill-prod-api", "refill-prod-worker"]) {
  const svc = state.services[svcName];
  for (const key of [...Object.keys(svc.env), ...Object.keys(svc.secrets)]) {
    if (key.startsWith("E2E_")) {
      throw new Error(`prod service ${svcName} must not have E2E env/secret: ${key}`);
    }
  }
}

const filesToScan = [
  join(repoRoot, "scripts", "deploy-prod.sh"),
  join(repoRoot, "scripts", "deploy-prod-worker.sh"),
  join(repoRoot, ".github", "workflows", "deploy-prod.yml"),
];

const prodInfraDir = join(repoRoot, "infra", "envs", "prod");
function collectFiles(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === ".terraform") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectFiles(full);
    else if (st.isFile()) filesToScan.push(full);
  }
}
collectFiles(prodInfraDir);

for (const filePath of filesToScan) {
  const content = readFileSync(filePath, "utf8");
  if (e2ePattern.test(content)) {
    throw new Error(`Prod file must not contain E2E_* configuration: ${filePath}`);
  }
}
' "$repo_root"

echo "ALL PROD DEPLOY TESTS PASSED"
