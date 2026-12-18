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
  python3 - "$workflow_file" "$e2e_workflow_file" "$fixture" <<'PY'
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
release_steps = release_job.get('steps', [])
assert len(release_steps) >= 2, 'release job must have stale-rerun guard before checkout'
guard_step = release_steps[0]
assert 'GITHUB_RUN_ATTEMPT > 1' in guard_step.get('run', ''), 'release job first step must guard GITHUB_RUN_ATTEMPT > 1'
assert 'git/ref/heads/staging' in guard_step.get('run', ''), 'release stale-rerun guard must check heads/staging tip'
assert 'tip' in guard_step.get('run', '') and 'GITHUB_SHA' in guard_step.get('run', '') and 'exit 1' in guard_step.get('run', ''), \
    'release stale-rerun guard must exit 1 when tip != GITHUB_SHA'
verify_steps = doc['jobs']['verify'].get('steps', [])
assert all('GITHUB_RUN_ATTEMPT' not in s.get('run', '') for s in verify_steps), \
    'verify job must not include release stale-rerun guard'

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
assert 'concurrency' not in e2e_doc, 'staging-e2e.yml must not define top-level concurrency (avoids deadlock with job-level concurrency)'
call_inputs = e2e_triggers['workflow_call'].get('inputs', {})
assert call_inputs.get('expected_revision', {}).get('required') is True, 'workflow_call expected_revision must be required'
callee_job = e2e_doc['jobs']['e2e']
assert callee_job.get('environment') == 'staging', 'staging-e2e job must target environment: staging'
assert callee_job.get('concurrency') == {'group': 'staging-e2e', 'cancel-in-progress': False, 'queue': 'max'}, \
    'staging-e2e job must define job-level concurrency with queue: max for workflow_call and workflow_dispatch'
assert callee_job.get('permissions') == {'contents': 'read'}, 'staging-e2e job must require only contents: read'
assert 'bash scripts/check-health.sh "$base_url" "$expected_rev"' in e2e_raw, \
    'staging-e2e.yml must assert expected_revision before E2E'
assert 'bash scripts/check-health.sh "$E2E_BASE_URL" "$EXPECTED_REV"' in e2e_raw, \
    'staging-e2e.yml must assert expected_revision after E2E'
assert '--retry' not in e2e_raw, 'staging-e2e.yml must not use curl --retry'
assert '::warning::Revision comparison:' not in e2e_raw, \
    'staging-e2e.yml must fail hard on revision mismatch rather than warning'
assert 'PLAYWRIGHT_HTML_OPEN: never' in e2e_raw, 'staging-e2e.yml must set PLAYWRIGHT_HTML_OPEN: never'
assert 'PLAYWRIGHT_HTML_OUTPUT_DIR: playwright-report/lp' in e2e_raw, \
    'staging-e2e.yml must set PLAYWRIGHT_HTML_OUTPUT_DIR for LP E2E'
assert 'PLAYWRIGHT_HTML_OUTPUT_DIR: playwright-report/staging' in e2e_raw, \
    'staging-e2e.yml must set PLAYWRIGHT_HTML_OUTPUT_DIR for staging E2E'
assert 'npm run e2e:lp -- --reporter=list,html' in e2e_raw, \
    'staging-e2e.yml must run LP E2E with --reporter=list,html'
assert 'npm run e2e:staging -- --reporter=list,html' in e2e_raw, \
    'staging-e2e.yml must run staging E2E with --reporter=list,html'

# Extract actual step scripts for runtime regression testing below.
out_dir = sys.argv[3]
before_step = next(s for s in callee_job['steps'] if s.get('id') == 'before_health')
after_step = next(s for s in callee_job['steps'] if 'after E2E' in s.get('name', ''))
with open(f'{out_dir}/before_health.sh', 'w', encoding='utf-8') as f:
    f.write(before_step['run'])
with open(f'{out_dir}/after_health.sh', 'w', encoding='utf-8') as f:
    f.write(after_step['run'])
with open(f'{out_dir}/release_guard.sh', 'w', encoding='utf-8') as f:
    f.write(guard_step['run'])
PY

  # Runtime regression tests executing the extracted workflow scripts with mocked curl and gh.
  wf_bin="$fixture/wf-bin"
  mkdir -p "$wf_bin"
  cat > "$wf_bin/curl" <<'MOCK_CURL'
#!/usr/bin/env bash
set -euo pipefail
idx_file="${MOCK_CURL_COUNTER:?}"
idx=0
if [[ -f "$idx_file" ]]; then
  idx=$(cat "$idx_file")
fi
idx=$((idx + 1))
printf '%s\n' "$idx" > "$idx_file"
IFS=',' read -r -a revs <<< "${MOCK_CURL_REVS:?}"
rev_idx=$((idx - 1))
if (( rev_idx >= ${#revs[@]} )); then
  rev="${revs[${#revs[@]}-1]}"
else
  rev="${revs[$rev_idx]}"
fi
out_path=''
header_path=''
write_fmt=''
while (( $# > 0 )); do
  case "$1" in
    --output) out_path=$2; shift 2 ;;
    --dump-header|-D) header_path=$2; shift 2 ;;
    --write-out) write_fmt=$2; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "$header_path" ]]; then
  printf 'HTTP/1.1 200 OK\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Cloud-Run-Revision: %s\r\n\r\n' "$rev" > "$header_path"
fi
if [[ "${MOCK_CURL_TRUNCATE_FIRST:-0}" == '1' && "$idx" == '1' ]]; then
  exit 18
fi
if [[ -n "$out_path" && "$out_path" != '/dev/null' ]]; then
  printf '{"status":"ok"}' > "$out_path"
fi
header_json=$(printf '{"cache-control":["no-store"],"x-content-type-options":["nosniff"],"x-cloud-run-revision":["%s"]}' "$rev")
if [[ "$write_fmt" == '%{http_code}\n%{header_json}' ]]; then
  printf '200\n%s' "$header_json"
elif [[ "$write_fmt" == '%{header_json}' ]]; then
  printf '%s' "$header_json"
else
  echo "Unexpected mock curl --write-out: $write_fmt" >&2
  exit 1
fi
MOCK_CURL
  cat > "$wf_bin/gh" <<'MOCK_GH'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${MOCK_GH_CALLS:?}"
printf '%s\n' "${MOCK_GH_TIP:?}"
MOCK_GH
  chmod +x "$wf_bin/curl" "$wf_bin/gh"

  wf_out="$fixture/wf-github-output"
  wf_counter="$fixture/wf-curl-counter"
  wf_gh_calls="$fixture/wf-gh-calls"

  trusted_url='https://refill-staging-api-abc123-an.a.run.app'
  trusted_worker_url='https://refill-staging-smoke-abc123-an.a.run.app'

  # 1. Non-workflow_dispatch (e.g. push via workflow_call) MUST reject empty or whitespace expected_revision.
  for bad_rev in '' '   '; do
    rm -f "$wf_counter" "$wf_out"
    if (
      cd "$repo_root"
      PATH="$wf_bin:$PATH" MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-a' \
        EVENT_NAME=push TARGET_REF=refs/heads/staging \
        STAGING_CLOUD_RUN_SERVICE=refill-staging-api LINE_WORKER_URL="$trusted_worker_url" \
        INPUT_EXPECTED_REVISION="$bad_rev" INPUT_BASE_URL="$trusted_url" \
        GITHUB_OUTPUT="$wf_out" bash "$fixture/before_health.sh" >/dev/null 2>&1
    ); then
      echo "FAIL: before_health accepted empty/whitespace expected_revision under EVENT_NAME=push" >&2
      exit 1
    fi
  done

  # 2. Manual workflow_dispatch from non-staging ref (e.g. refs/heads/main) MUST be rejected.
  rm -f "$wf_counter" "$wf_out"
  if (
    cd "$repo_root"
    PATH="$wf_bin:$PATH" MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-a' \
      EVENT_NAME=workflow_dispatch TARGET_REF=refs/heads/main \
      STAGING_CLOUD_RUN_SERVICE=refill-staging-api LINE_WORKER_URL="$trusted_worker_url" \
      INPUT_EXPECTED_REVISION='' INPUT_BASE_URL="$trusted_url" \
      GITHUB_OUTPUT="$wf_out" bash "$fixture/before_health.sh" >/dev/null 2>&1
  ); then
    echo "FAIL: before_health accepted workflow_dispatch from refs/heads/main" >&2
    exit 1
  fi

  # 2b. Untrusted base_url on workflow_dispatch (refs/heads/staging) MUST be rejected with 0 HTTP calls,
  #     while a trusted staging origin derived from staging env vars succeeds.
  for untrusted in 'https://evil.example.com' 'https://other-staging-xyz-an.a.run.app'; do
    rm -f "$wf_counter" "$wf_out"
    if (
      cd "$repo_root"
      PATH="$wf_bin:$PATH" CHECK_HEALTH_RETRY_DELAY=0 MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-a' \
        EVENT_NAME=workflow_dispatch TARGET_REF=refs/heads/staging \
        STAGING_CLOUD_RUN_SERVICE=refill-staging-api LINE_WORKER_URL="$trusted_worker_url" \
        INPUT_EXPECTED_REVISION='' INPUT_BASE_URL="$untrusted" \
        GITHUB_OUTPUT="$wf_out" bash "$fixture/before_health.sh" >/dev/null 2>&1
    ); then
      echo "FAIL: before_health accepted untrusted base_url '$untrusted'" >&2
      exit 1
    fi
    if [[ -e "$wf_counter" ]]; then
      echo "FAIL: before_health made HTTP request for untrusted base_url '$untrusted'" >&2
      exit 1
    fi
  done

  # No trusted staging env vars configured -> MUST reject even if INPUT_BASE_URL is supplied (0 HTTP calls).
  rm -f "$wf_counter" "$wf_out"
  if (
    cd "$repo_root"
    PATH="$wf_bin:$PATH" CHECK_HEALTH_RETRY_DELAY=0 MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-a' \
      EVENT_NAME=workflow_dispatch TARGET_REF=refs/heads/staging \
      VAR_STAGING_BASE_URL='' VAR_PUBLIC_SERVICE_URL='' STAGING_CLOUD_RUN_SERVICE='' LINE_WORKER_URL='' \
      INPUT_EXPECTED_REVISION='' INPUT_BASE_URL="$trusted_url" \
      GITHUB_OUTPUT="$wf_out" bash "$fixture/before_health.sh" >/dev/null 2>&1
  ); then
    echo "FAIL: before_health accepted INPUT_BASE_URL when no trusted staging env vars exist" >&2
    exit 1
  fi
  [[ ! -e "$wf_counter" ]]

  # Trusted staging origin (even with trailing slash) on workflow_dispatch succeeds.
  rm -f "$wf_counter" "$wf_out"
  (
    cd "$repo_root"
    PATH="$wf_bin:$PATH" CHECK_HEALTH_RETRY_DELAY=0 MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-a' \
      EVENT_NAME=workflow_dispatch TARGET_REF=refs/heads/staging \
      STAGING_CLOUD_RUN_SERVICE=refill-staging-api LINE_WORKER_URL="$trusted_worker_url" \
      INPUT_EXPECTED_REVISION='' INPUT_BASE_URL="${trusted_url}/" \
      GITHUB_OUTPUT="$wf_out" bash "$fixture/before_health.sh" >/dev/null
  )
  grep -qx "base_url=${trusted_url}" "$wf_out"
  grep -qx 'expected_rev=rev-a' "$wf_out"

  # 3. Pre-E2E probe returning rev-b when rev-a is expected MUST fail even if request 2 returns rev-a
  #    (both normal 200 and truncated curl exit 18 with dumped rev-b header).
  for trunc in 0 1; do
    rm -f "$wf_counter" "$wf_out"
    if (
      cd "$repo_root"
      PATH="$wf_bin:$PATH" CHECK_HEALTH_RETRY_DELAY=0 MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-b,rev-a' \
        MOCK_CURL_TRUNCATE_FIRST="$trunc" \
        EVENT_NAME=push TARGET_REF=refs/heads/staging \
        STAGING_CLOUD_RUN_SERVICE=refill-staging-api LINE_WORKER_URL="$trusted_worker_url" \
        INPUT_EXPECTED_REVISION='rev-a' INPUT_BASE_URL="$trusted_url" \
        GITHUB_OUTPUT="$wf_out" bash "$fixture/before_health.sh" >/dev/null 2>&1
    ); then
      echo "FAIL: before_health passed despite first probe returning rev-b (truncate=$trunc)" >&2
      exit 1
    fi
    [[ "$(cat "$wf_counter")" == '1' ]]
  done

  # 4. Post-E2E probe returning rev-b when rev-a is expected MUST fail even if request 2 returns rev-a.
  rm -f "$wf_counter"
  if (
    cd "$repo_root"
    PATH="$wf_bin:$PATH" CHECK_HEALTH_RETRY_DELAY=0 MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-b,rev-a' \
      E2E_BASE_URL="$trusted_url" \
      BEFORE_REV='rev-a' EXPECTED_REV='rev-a' \
      bash "$fixture/after_health.sh" >/dev/null 2>&1
  ); then
    echo "FAIL: after_health passed despite first probe returning rev-b instead of rev-a" >&2
    exit 1
  fi

  # 5. Happy path: both before_health and after_health succeed when all probes return expected rev-a.
  rm -f "$wf_counter" "$wf_out"
  (
    cd "$repo_root"
    PATH="$wf_bin:$PATH" CHECK_HEALTH_RETRY_DELAY=0 MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-a,rev-a' \
      EVENT_NAME=push TARGET_REF=refs/heads/staging \
      STAGING_CLOUD_RUN_SERVICE=refill-staging-api LINE_WORKER_URL="$trusted_worker_url" \
      INPUT_EXPECTED_REVISION='rev-a' INPUT_BASE_URL="$trusted_url" \
      GITHUB_OUTPUT="$wf_out" bash "$fixture/before_health.sh" >/dev/null
  )
  grep -qx 'expected_rev=rev-a' "$wf_out"
  grep -qx 'before_rev=rev-a' "$wf_out"
  rm -f "$wf_counter"
  (
    cd "$repo_root"
    PATH="$wf_bin:$PATH" CHECK_HEALTH_RETRY_DELAY=0 MOCK_CURL_COUNTER="$wf_counter" MOCK_CURL_REVS='rev-a,rev-a' \
      E2E_BASE_URL="$trusted_url" \
      BEFORE_REV='rev-a' EXPECTED_REV='rev-a' \
      bash "$fixture/after_health.sh" >/dev/null
  )

  # 5b. Real local HTTP server + real curl regression tests for scripts/check-health.sh and after_health.sh.
  if grep -q -- '--retry' "$repo_root/scripts/check-health.sh"; then
    echo "FAIL: scripts/check-health.sh must not use curl --retry" >&2
    exit 1
  fi
  node --input-type=module -e '
import http from "node:http";
import net from "node:net";
import { execFile } from "node:child_process";

const [repoRoot, afterScript] = process.argv.slice(1);
const checkHealth = `${repoRoot}/scripts/check-health.sh`;

function runBash(script, args, extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(
      "bash",
      [script, ...args],
      {
        cwd: repoRoot,
        env: { ...process.env, CHECK_HEALTH_RETRY_DELAY: "0", ...extraEnv },
      },
      (err, stdout, stderr) => {
        resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
      },
    );
  });
}

async function withServer(responses, fn) {
  let reqCount = 0;
  const server = http.createServer((req, res) => {
    const spec = responses[Math.min(reqCount, responses.length - 1)];
    reqCount += 1;
    res.writeHead(spec.status, spec.headers);
    res.end(spec.body ?? JSON.stringify({ status: "ok" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl, () => reqCount);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const okBaseHeaders = [
  ["Content-Type", "application/json"],
  ["Cache-Control", "no-store"],
  ["X-Content-Type-Options", "nosniff"],
];

// Case A: 503 with rev-b followed by 200 with rev-a MUST fail immediately on attempt 1 (no retry).
await withServer(
  [
    { status: 503, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-b"]], body: "unavailable" },
    { status: 200, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-a"]] },
  ],
  async (url, count) => {
    const r = await runBash(checkHealth, [url, "rev-a"]);
    if (r.code === 0) throw new Error("FAIL: 503/rev-b -> 200/rev-a must fail in check-health.sh");
    if (count() !== 1) throw new Error(`FAIL: expected 1 request (no retry on mismatched rev), got ${count()}`);
  },
);

// Same 503/rev-b -> 200/rev-a against extracted after_health.sh MUST fail.
await withServer(
  [
    { status: 503, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-b"]], body: "unavailable" },
    { status: 200, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-a"]] },
  ],
  async (url, count) => {
    const r = await runBash(afterScript, [], { E2E_BASE_URL: url, BEFORE_REV: "rev-a", EXPECTED_REV: "rev-a" });
    if (r.code === 0) throw new Error("FAIL: 503/rev-b -> 200/rev-a must fail in after_health.sh");
    if (count() !== 1) throw new Error(`FAIL: expected 1 request in after_health.sh, got ${count()}`);
  },
);

// Case B: 200 with duplicate X-Cloud-Run-Revision headers (rev-a AND rev-b) MUST fail (with or without expected rev).
await withServer(
  [
    {
      status: 200,
      headers: [
        ...okBaseHeaders,
        ["X-Cloud-Run-Revision", "rev-a"],
        ["X-Cloud-Run-Revision", "rev-b"],
      ],
    },
  ],
  async (url) => {
    const r1 = await runBash(checkHealth, [url, "rev-a"]);
    if (r1.code === 0) throw new Error("FAIL: duplicate X-Cloud-Run-Revision headers must fail (expected rev)");
    const r2 = await runBash(checkHealth, [url]);
    if (r2.code === 0) throw new Error("FAIL: duplicate X-Cloud-Run-Revision headers must fail (no expected rev)");
    const r3 = await runBash(afterScript, [], { E2E_BASE_URL: url, BEFORE_REV: "rev-a", EXPECTED_REV: "rev-a" });
    if (r3.code === 0) throw new Error("FAIL: duplicate X-Cloud-Run-Revision headers must fail in after_health.sh");
  },
);

// Case C: Transient 503 without revision header -> 200 with rev-a MUST succeed on retry.
await withServer(
  [
    { status: 503, headers: [["Content-Type", "text/plain"]], body: "unavailable" },
    { status: 200, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-a"]] },
  ],
  async (url, count) => {
    const r = await runBash(checkHealth, [url, "rev-a"]);
    if (r.code !== 0) throw new Error(`FAIL: transient 503 (no rev header) -> 200/rev-a should succeed: ${r.stderr}`);
    if (count() !== 2) throw new Error(`FAIL: expected 2 requests, got ${count()}`);
  },
);

// Case D: Transient 503 with matching rev-a -> 200 with rev-a MUST succeed on retry.
await withServer(
  [
    { status: 503, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-a"]], body: "unavailable" },
    { status: 200, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-a"]] },
  ],
  async (url, count) => {
    const r = await runBash(checkHealth, [url, "rev-a"]);
    if (r.code !== 0) throw new Error(`FAIL: transient 503 (rev-a) -> 200/rev-a should succeed: ${r.stderr}`);
    if (count() !== 2) throw new Error(`FAIL: expected 2 requests, got ${count()}`);
  },
);

// Case E: 503 with rev-b -> 200 with rev-a without expected rev MUST fail (mid-retry revision flip).
await withServer(
  [
    { status: 503, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-b"]], body: "unavailable" },
    { status: 200, headers: [...okBaseHeaders, ["X-Cloud-Run-Revision", "rev-a"]] },
  ],
  async (url) => {
    const r = await runBash(checkHealth, [url]);
    if (r.code === 0) throw new Error("FAIL: mid-retry revision flip (503/rev-b -> 200/rev-a) must fail even without expected rev");
  },
);

// Case F: Prod-compatible 200 without X-Cloud-Run-Revision header (1-arg call) MUST succeed.
await withServer(
  [{ status: 200, headers: okBaseHeaders }],
  async (url) => {
    const r = await runBash(checkHealth, [url]);
    if (r.code !== 0) throw new Error(`FAIL: prod-style /health without revision header should succeed: ${r.stderr}`);
  },
);

// Case G: Truncated 503 with Content-Length mismatch + X-Cloud-Run-Revision: rev-b (real curl exit 18)
// followed by 200/rev-a MUST fail immediately after 1 request (in both check-health.sh and after_health.sh).
async function withRawTcpServer(handlers, fn) {
  let reqCount = 0;
  const server = net.createServer((socket) => {
    let handled = false;
    socket.on("data", () => {
      if (handled) return;
      handled = true;
      const handler = handlers[Math.min(reqCount, handlers.length - 1)];
      reqCount += 1;
      handler(socket);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl, () => reqCount);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const sendTruncated503RevB = (socket) => {
  socket.write(
    "HTTP/1.1 503 Service Unavailable\r\n" +
      "Content-Type: text/plain\r\n" +
      "Content-Length: 1000\r\n" +
      "X-Cloud-Run-Revision: rev-b\r\n" +
      "Connection: close\r\n\r\n" +
      "partial",
  );
  socket.end();
};
const sendTruncated503NoRev = (socket) => {
  socket.write(
    "HTTP/1.1 503 Service Unavailable\r\n" +
      "Content-Type: text/plain\r\n" +
      "Content-Length: 1000\r\n" +
      "Connection: close\r\n\r\n" +
      "partial",
  );
  socket.end();
};
const sendOk200RevA = (socket) => {
  const payload = JSON.stringify({ status: "ok" });
  socket.write(
    "HTTP/1.1 200 OK\r\n" +
      "Content-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      "Cache-Control: no-store\r\n" +
      "X-Content-Type-Options: nosniff\r\n" +
      "X-Cloud-Run-Revision: rev-a\r\n" +
      "Connection: close\r\n\r\n" +
      payload,
  );
  socket.end();
};

await withRawTcpServer([sendTruncated503RevB, sendOk200RevA], async (url, count) => {
  const r = await runBash(checkHealth, [url, "rev-a"]);
  if (r.code === 0) throw new Error("FAIL: truncated 503/rev-b (curl exit 18) -> 200/rev-a must fail in check-health.sh");
  if (count() !== 1) throw new Error(`FAIL: expected 1 request on truncated 503/rev-b, got ${count()}`);
});

await withRawTcpServer([sendTruncated503RevB, sendOk200RevA], async (url, count) => {
  const r = await runBash(afterScript, [], { E2E_BASE_URL: url, BEFORE_REV: "rev-a", EXPECTED_REV: "rev-a" });
  if (r.code === 0) throw new Error("FAIL: truncated 503/rev-b (curl exit 18) -> 200/rev-a must fail in after_health.sh");
  if (count() !== 1) throw new Error(`FAIL: expected 1 request in after_health.sh on truncated 503/rev-b, got ${count()}`);
});

// Truncated 503 WITHOUT revision header (curl exit 18) -> 200/rev-a MUST still retry and succeed.
await withRawTcpServer([sendTruncated503NoRev, sendOk200RevA], async (url, count) => {
  const r = await runBash(checkHealth, [url, "rev-a"]);
  if (r.code !== 0) throw new Error(`FAIL: truncated 503 without rev header -> 200/rev-a should succeed: ${r.stderr}`);
  if (count() !== 2) throw new Error(`FAIL: expected 2 requests on transient truncated 503, got ${count()}`);
});
' -- "$repo_root" "$fixture/after_health.sh"

  # 6. deploy-staging.yml release stale-rerun guard aborts when GITHUB_RUN_ATTEMPT > 1 and tip != GITHUB_SHA.
  : > "$wf_gh_calls"
  if (
    PATH="$wf_bin:$PATH" MOCK_GH_CALLS="$wf_gh_calls" MOCK_GH_TIP='newsha999' \
      GITHUB_RUN_ATTEMPT=2 GITHUB_REPOSITORY='yuto90/refill-ai' GITHUB_SHA='oldsha111' \
      bash "$fixture/release_guard.sh" >/dev/null 2>&1
  ); then
    echo "FAIL: release_guard allowed stale rerun of superseded staging commit" >&2
    exit 1
  fi
  grep -q 'repos/yuto90/refill-ai/git/ref/heads/staging' "$wf_gh_calls"

  # Rerun of current staging tip succeeds, and attempt 1 succeeds without calling gh.
  : > "$wf_gh_calls"
  PATH="$wf_bin:$PATH" MOCK_GH_CALLS="$wf_gh_calls" MOCK_GH_TIP='cursha222' \
    GITHUB_RUN_ATTEMPT=2 GITHUB_REPOSITORY='yuto90/refill-ai' GITHUB_SHA='cursha222' \
    bash "$fixture/release_guard.sh" >/dev/null
  : > "$wf_gh_calls"
  PATH="$wf_bin:$PATH" MOCK_GH_CALLS="$wf_gh_calls" MOCK_GH_TIP='other' \
    GITHUB_RUN_ATTEMPT=1 GITHUB_REPOSITORY='yuto90/refill-ai' GITHUB_SHA='cursha222' \
    bash "$fixture/release_guard.sh" >/dev/null
  [[ ! -s "$wf_gh_calls" ]]
fi

echo "ALL STAGING DEPLOY TESTS PASSED"
