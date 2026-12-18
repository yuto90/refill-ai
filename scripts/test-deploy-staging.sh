#!/usr/bin/env bash
# Exercise the staging release script and workflow invariants with fake Terraform and gcloud executables.
set -euo pipefail
repo_root=$(cd "$(dirname "$0")/.." && pwd)
release="$repo_root/scripts/deploy-staging.sh"
worker_release="$repo_root/scripts/deploy-staging-worker.sh"
workflow_file="$repo_root/.github/workflows/deploy-staging.yml"
e2e_workflow_file="$repo_root/.github/workflows/staging-e2e.yml"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export RUNNER_TEMP="$fixture/tmp" CALLS="$fixture/calls" PATH="$fixture/bin:$PATH"
export MOCK_STATE_ENV="$fixture/state.env" MOCK_STATE_SECRETS="$fixture/state.secrets"
export MOCK_WORKER_STATE_ENV="$fixture/worker.env" MOCK_WORKER_STATE_SECRETS="$fixture/worker.secrets"
export GCP_PROJECT_ID=fixture-project GCP_REGION=asia-northeast1 STAGING_CLOUD_RUN_SERVICE=fixture-service
export LINE_TASK_QUEUE=fixture-events LINE_WORKER_URL=https://fixture.run.app LINE_TASK_SERVICE_ACCOUNT=dispatcher@fixture.invalid
mkdir -p "$fixture/bin" "$fixture/repo" "$RUNNER_TEMP"

cat > "$MOCK_STATE_ENV" <<'STATE'
APP_ENV=staging
LINE_TENANT_LIFF_ID_SALON_A=2000000000-SalonALiff
LINE_TENANT_LOGIN_CHANNEL_ID_SALON_A=2000000000
LINE_TENANT_STAFF_USER_IDS_SALON_A=U_STAFF_A1,U_STAFF_A2
E2E_ALLOWED_TENANTS=e2e-test-salon
LINE_TENANT_LIFF_ID_E2E_TEST_SALON=2000000000-E2eTestSalon
LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON=Ue2e_staff_1,Ue2e_staff_2
STATE
cat > "$MOCK_STATE_SECRETS" <<'STATE'
LINE_TENANT_ACCESS_TOKEN_SALON_A=line-tenant-access-token-salon-a:3
LINE_TENANT_ACCESS_TOKEN_SHOP_01=line-tenant-access-token-shop-01:5
E2E_AUTH_SECRET=e2e-auth-secret:latest
STATE
cat > "$MOCK_WORKER_STATE_ENV" <<'STATE'
REFILL_SERVICE_ROLE=line-receipt-worker
APP_ENV=staging
LINE_TENANT_LIFF_ID_SALON_A=2000000000-SalonALiff
LINE_TENANT_STAFF_USER_IDS_SALON_A=U_STAFF_A1,U_STAFF_A2
E2E_ALLOWED_TENANTS=e2e-test-salon
LINE_TENANT_LIFF_ID_E2E_TEST_SALON=2000000000-E2eTestSalon
LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON=Ue2e_staff_1,Ue2e_staff_2
STATE
cat > "$MOCK_WORKER_STATE_SECRETS" <<'STATE'
LINE_TENANT_ACCESS_TOKEN_SALON_A=line-tenant-access-token-salon-a:3
LINE_TENANT_ACCESS_TOKEN_SHOP_01=line-tenant-access-token-shop-01:5
E2E_AUTH_SECRET=e2e-auth-secret:latest
STATE

cat > "$fixture/bin/terraform" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$1" == -chdir=infra/envs/staging ]]
echo "$2" >> "$CALLS"
if [[ "$2" == init ]]; then
  [[ "$*" == *"-backend-config=bucket=fixture-project-tfstate"* ]]
else
  [[ "$2" == apply && "$*" == *"-auto-approve"* ]]
fi
[[ "${FAIL_AT:-}" != "$2" ]]
MOCK
cat > "$fixture/bin/gcloud" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [[ "$1 $2 $3" == 'run services describe' && "$4" == 'fixture-service' ]]; then
  echo describe-service >> "$CALLS"
  [[ "$*" == *"--project=fixture-project"* && "$*" == *"--region=asia-northeast1"* ]]
  [[ "$*" == *"--format=value(status.latestReadyRevisionName)"* ]]
  echo fixture-service-00001-abc
  exit 0
fi
if [[ "$1 $2 $3" == 'run revisions describe' && "$4" == 'fixture-service-00001-abc' ]]; then
  echo describe-revision >> "$CALLS"
  [[ "$*" == *"--project=fixture-project"* && "$*" == *"--region=asia-northeast1"* ]]
  [[ "$*" == *"--format=value(status.imageDigest)"* ]]
  echo 'asia-northeast1-docker.pkg.dev/fixture-project/app/img@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  exit 0
fi
if [[ "$1 $2 $3" == 'run deploy refill-staging-smoke' ]]; then
  echo deploy-worker >> "$CALLS"
  update_env=''
  for arg in "$@"; do
    case "$arg" in
      --update-env-vars=*) update_env=${arg#--update-env-vars=} ;;
      --set-env-vars*|--clear-env-vars*|--remove-env-vars*|--set-secrets*|--update-secrets*|--clear-secrets*|--remove-secrets*)
        echo "Forbidden flag on worker deploy: $arg" >&2
        exit 1
        ;;
      *allow-unauthenticated*|*LINE_CHANNEL_SECRET*)
        echo "Forbidden arg on worker deploy: $arg" >&2
        exit 1
        ;;
    esac
  done
  [[ "$*" == *"--project=fixture-project"* && "$*" == *"--region=asia-northeast1"* ]]
  [[ "$*" == *"--service-account=refill-smoke-worker@fixture-project.iam.gserviceaccount.com"* ]]
  [[ "$*" == *"--ingress=internal"* && "$*" == *"--invoker-iam-check"* ]]
  expected_worker_env='REFILL_SERVICE_ROLE=line-receipt-worker,APP_ENV=staging,LINE_TASK_QUEUE=fixture-events,GOOGLE_CLOUD_PROJECT=fixture-project,TASKS_REGION=asia-northeast1,LINE_WORKER_URL=https://fixture.run.app,LINE_TASK_SERVICE_ACCOUNT=dispatcher@fixture.invalid'
  [[ "$update_env" == "$expected_worker_env" ]]
  IFS=',' read -r -a pairs <<< "$update_env"
  for pair in "${pairs[@]}"; do
    key=${pair%%=*}
    grep -v "^${key}=" "$MOCK_WORKER_STATE_ENV" > "$MOCK_WORKER_STATE_ENV.tmp" || true
    printf '%s\n' "$pair" >> "$MOCK_WORKER_STATE_ENV.tmp"
    mv "$MOCK_WORKER_STATE_ENV.tmp" "$MOCK_WORKER_STATE_ENV"
  done
  exit 0
fi
[[ "$1 $2 $3" == 'run deploy fixture-service' ]]
echo deploy >> "$CALLS"
src=''
update_env=''
for arg in "$@"; do
  case "$arg" in
    --source=*) src=${arg#--source=} ;;
    --update-env-vars=*) update_env=${arg#--update-env-vars=} ;;
    --set-env-vars*|--clear-env-vars*|--remove-env-vars*|--set-secrets*|--update-secrets*|--clear-secrets*|--remove-secrets*)
      echo "Forbidden flag: $arg" >&2
      exit 1
      ;;
    *allow-unauthenticated*|*invoker-iam-check*|*LINE_CHANNEL_SECRET*)
      echo "Forbidden arg: $arg" >&2
      exit 1
      ;;
  esac
done
[[ -n "$src" && -f "$src/package.json" && ! -e "$src/gha-creds-test.json" && ! -e "$src/.git" ]]
[[ "$*" == *"--region=asia-northeast1"* && "$*" == *"--project=fixture-project"* ]]
[[ "$*" == *"--service-account=refill-runtime@fixture-project.iam.gserviceaccount.com"* ]]
[[ "$*" == *"--build-service-account=projects/fixture-project/serviceAccounts/refill-build@fixture-project.iam.gserviceaccount.com"* ]]
expected_env='APP_ENV=staging,GOOGLE_CLOUD_PROJECT=fixture-project,TASKS_REGION=asia-northeast1,LINE_TASK_QUEUE=fixture-events,LINE_WORKER_URL=https://fixture.run.app,LINE_TASK_SERVICE_ACCOUNT=dispatcher@fixture.invalid'
[[ "$update_env" == "$expected_env" ]]
# Apply non-destructive --update-env-vars merge to the mock Cloud Run service state.
IFS=',' read -r -a pairs <<< "$update_env"
for pair in "${pairs[@]}"; do
  key=${pair%%=*}
  grep -v "^${key}=" "$MOCK_STATE_ENV" > "$MOCK_STATE_ENV.tmp" || true
  printf '%s\n' "$pair" >> "$MOCK_STATE_ENV.tmp"
  mv "$MOCK_STATE_ENV.tmp" "$MOCK_STATE_ENV"
done
[[ "${FAIL_AT:-}" != deploy ]]
echo fixture-service-00001-abc
MOCK
chmod +x "$fixture/bin/terraform" "$fixture/bin/gcloud"
cd "$fixture/repo"
git init -q
git config user.name fixture
git config user.email fixture@example.invalid
git -c commit.gpgsign=false commit -q --allow-empty -m empty
export GITHUB_SHA GITHUB_OUTPUT="$fixture/outputs"
GITHUB_SHA=$(git rev-parse HEAD)
: > "$CALLS"
if bash "$release"; then echo 'Missing application was accepted'; exit 1; fi
[[ ! -s "$CALLS" ]]

echo '{}' > package.json
git add package.json
git -c commit.gpgsign=false commit -qm 'Add build source'
GITHUB_SHA=$(git rev-parse HEAD)
touch gha-creds-test.json
for failure in init apply deploy none; do
  : > "$CALLS"
  result=0
  FAIL_AT="$failure" bash "$release" || result=$?
  case "$failure" in
    init) expected='init' ;;
    apply) expected='init apply' ;;
    deploy|none) expected='init apply deploy' ;;
  esac
  [[ "$(paste -sd ' ' "$CALLS")" == "$expected" ]]
  if [[ "$failure" == none ]]; then
    [[ "$result" == 0 ]]
    grep -qx 'revision=fixture-service-00001-abc' "$GITHUB_OUTPUT"
  else
    [[ "$result" != 0 ]]
  fi
  echo "$failure: $expected"
done

# Legacy STAGING_LINE_SECRET_VERSION env var must be ignored (no --update-secrets, no failure on non-numeric value).
for legacy_ver in latest 3; do
  : > "$CALLS"
  STAGING_LINE_SECRET_VERSION="$legacy_ver" bash "$release"
  [[ "$(paste -sd ' ' "$CALLS")" == 'init apply deploy' ]]
done

# Verify per-tenant secrets, LIFF IDs, staff IDs, and E2E staging settings survived all public redeployments untouched.
grep -qx 'LINE_TENANT_LIFF_ID_SALON_A=2000000000-SalonALiff' "$MOCK_STATE_ENV"
grep -qx 'LINE_TENANT_LOGIN_CHANNEL_ID_SALON_A=2000000000' "$MOCK_STATE_ENV"
grep -qx 'LINE_TENANT_STAFF_USER_IDS_SALON_A=U_STAFF_A1,U_STAFF_A2' "$MOCK_STATE_ENV"
grep -qx 'LINE_TENANT_ACCESS_TOKEN_SALON_A=line-tenant-access-token-salon-a:3' "$MOCK_STATE_SECRETS"
grep -qx 'LINE_TENANT_ACCESS_TOKEN_SHOP_01=line-tenant-access-token-shop-01:5' "$MOCK_STATE_SECRETS"
grep -qx 'E2E_ALLOWED_TENANTS=e2e-test-salon' "$MOCK_STATE_ENV"
grep -qx 'LINE_TENANT_LIFF_ID_E2E_TEST_SALON=2000000000-E2eTestSalon' "$MOCK_STATE_ENV"
grep -qx 'LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON=Ue2e_staff_1,Ue2e_staff_2' "$MOCK_STATE_ENV"
grep -qx 'E2E_AUTH_SECRET=e2e-auth-secret:latest' "$MOCK_STATE_SECRETS"

# Exercise deploy-staging-worker.sh and verify per-tenant and E2E staging settings survive worker redeployment untouched.
: > "$CALLS"
bash "$worker_release"
[[ "$(paste -sd ' ' "$CALLS")" == 'describe-service describe-revision deploy-worker' ]]
grep -qx 'REFILL_SERVICE_ROLE=line-receipt-worker' "$MOCK_WORKER_STATE_ENV"
grep -qx 'APP_ENV=staging' "$MOCK_WORKER_STATE_ENV"
grep -qx 'LINE_TENANT_LIFF_ID_SALON_A=2000000000-SalonALiff' "$MOCK_WORKER_STATE_ENV"
grep -qx 'LINE_TENANT_STAFF_USER_IDS_SALON_A=U_STAFF_A1,U_STAFF_A2' "$MOCK_WORKER_STATE_ENV"
grep -qx 'LINE_TENANT_ACCESS_TOKEN_SALON_A=line-tenant-access-token-salon-a:3' "$MOCK_WORKER_STATE_SECRETS"
grep -qx 'LINE_TENANT_ACCESS_TOKEN_SHOP_01=line-tenant-access-token-shop-01:5' "$MOCK_WORKER_STATE_SECRETS"
grep -qx 'E2E_ALLOWED_TENANTS=e2e-test-salon' "$MOCK_WORKER_STATE_ENV"
grep -qx 'LINE_TENANT_LIFF_ID_E2E_TEST_SALON=2000000000-E2eTestSalon' "$MOCK_WORKER_STATE_ENV"
grep -qx 'LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON=Ue2e_staff_1,Ue2e_staff_2' "$MOCK_WORKER_STATE_ENV"
grep -qx 'E2E_AUTH_SECRET=e2e-auth-secret:latest' "$MOCK_WORKER_STATE_SECRETS"

# Verify deploy-staging.sh, deploy-staging-worker.sh, and deploy-staging.yml contain no LINE_CHANNEL_SECRET or destructive flags.
for target in "$release" "$worker_release" "$workflow_file"; do
  if grep -Eq 'STAGING_LINE_SECRET_VERSION|PROD_LINE_SECRET_VERSION|LINE_CHANNEL_SECRET' "$target"; then
    echo "Unexpected legacy channel secret reference in $target" >&2
    exit 1
  fi
  if grep -Eq -- '--(set|clear|remove)-env-vars|--(set|update|clear|remove)-secrets' "$target"; then
    echo "Unexpected destructive or secret-mutating gcloud flag in $target" >&2
    exit 1
  fi
  if grep -Eq '/webhook' "$target"; then
    echo "Unexpected legacy /webhook reference in $target" >&2
    exit 1
  fi
done
grep -q -- '--update-env-vars=' "$release"
grep -q -- '--update-env-vars=' "$worker_release"
grep -q 'bash scripts/deploy-staging.sh' "$workflow_file"
grep -q 'bash scripts/deploy-staging-worker.sh' "$workflow_file"
grep -q 'bash scripts/check-health.sh' "$workflow_file"

if command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' >/dev/null 2>&1; then
  python3 - "$workflow_file" "$e2e_workflow_file" <<'PY'
import sys, yaml
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    deploy_raw = f.read()
doc = yaml.safe_load(deploy_raw)
triggers = doc.get('on', doc.get(True))
assert isinstance(triggers, dict), 'workflow triggers must be a mapping'
assert triggers.get('push', {}).get('branches') == ['staging'], 'push trigger must only target [staging]'
pr_paths = triggers.get('pull_request', {}).get('paths', [])
assert '.github/workflows/staging-e2e.yml' in pr_paths, 'pull_request.paths must include .github/workflows/staging-e2e.yml'

release_job = doc['jobs']['release']
assert release_job.get('environment') == 'staging', 'release job must use environment: staging'
release_outputs = release_job.get('outputs', {})
assert release_outputs.get('revision') == '${{ steps.deploy.outputs.revision }}', 'release must output revision'
assert release_outputs.get('url') == '${{ steps.health.outputs.url }}', 'release must output url'

e2e_job = doc['jobs']['e2e']
assert e2e_job.get('needs') == ['merge', 'release'], 'e2e job must depend on [merge, release]'
assert e2e_job.get('uses') == './.github/workflows/staging-e2e.yml', 'e2e job must call ./.github/workflows/staging-e2e.yml'
assert e2e_job.get('permissions') == {'contents': 'read'}, 'e2e job must pass contents: read permission'
assert e2e_job.get('secrets') == 'inherit', 'e2e job must pass secrets: inherit'
e2e_with = e2e_job.get('with', {})
assert e2e_with.get('expected_revision') == '${{ needs.release.outputs.revision }}', 'e2e must receive expected_revision'
assert e2e_with.get('base_url') == '${{ needs.release.outputs.url }}', 'e2e must receive base_url'
assert e2e_with.get('checkout_ref') == '${{ github.sha }}', 'e2e must receive checkout_ref'
assert e2e_with.get('require_staging_flow') is False, 'deploy-staging e2e call must default require_staging_flow to false'

with open(sys.argv[2], 'r', encoding='utf-8') as f:
    e2e_raw = f.read()
e2e_doc = yaml.safe_load(e2e_raw)
e2e_triggers = e2e_doc.get('on', e2e_doc.get(True))
assert 'workflow_run' not in e2e_triggers, 'staging-e2e.yml must not use workflow_run'
assert 'workflow_call' in e2e_triggers, 'staging-e2e.yml must define workflow_call'
assert 'workflow_dispatch' in e2e_triggers, 'staging-e2e.yml must define workflow_dispatch'
call_inputs = e2e_triggers['workflow_call'].get('inputs', {})
assert call_inputs.get('expected_revision', {}).get('required') is True, 'workflow_call expected_revision must be required'
callee_job = e2e_doc['jobs']['e2e']
assert callee_job.get('environment') == 'staging', 'staging-e2e job must target environment: staging'
assert callee_job.get('concurrency') == {'group': 'staging-e2e', 'cancel-in-progress': False}, \
    'staging-e2e job must define job-level concurrency for workflow_call'
assert callee_job.get('permissions') == {'contents': 'read'}, 'staging-e2e job must require only contents: read'
assert 'bash scripts/check-health.sh "$base_url" "$expected_rev"' in e2e_raw, \
    'staging-e2e.yml must assert expected_revision before E2E'
assert 'bash scripts/check-health.sh "$E2E_BASE_URL" "$EXPECTED_REV"' in e2e_raw, \
    'staging-e2e.yml must assert expected_revision after E2E'
assert 'PLAYWRIGHT_HTML_OPEN: never' in e2e_raw, 'staging-e2e.yml must set PLAYWRIGHT_HTML_OPEN: never'
assert 'PLAYWRIGHT_HTML_OUTPUT_DIR: playwright-report/lp' in e2e_raw, \
    'staging-e2e.yml must set PLAYWRIGHT_HTML_OUTPUT_DIR for LP E2E'
assert 'PLAYWRIGHT_HTML_OUTPUT_DIR: playwright-report/staging' in e2e_raw, \
    'staging-e2e.yml must set PLAYWRIGHT_HTML_OUTPUT_DIR for staging E2E'
assert 'npm run e2e:lp -- --reporter=list,html' in e2e_raw, \
    'staging-e2e.yml must run LP E2E with --reporter=list,html'
assert 'npm run e2e:staging -- --reporter=list,html' in e2e_raw, \
    'staging-e2e.yml must run staging E2E with --reporter=list,html'
PY
fi

echo "ALL STAGING DEPLOY TESTS PASSED"
