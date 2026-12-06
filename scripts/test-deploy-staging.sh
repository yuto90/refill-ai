#!/usr/bin/env bash
# Exercise the release script in a temporary Git repo with fake Terraform and gcloud executables.
set -euo pipefail
release=$(cd "$(dirname "$0")" && pwd)/deploy-staging.sh
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export RUNNER_TEMP="$fixture/tmp" CALLS="$fixture/calls" PATH="$fixture/bin:$PATH"
export GCP_PROJECT_ID=fixture-project GCP_REGION=asia-northeast1 STAGING_CLOUD_RUN_SERVICE=fixture-service
export LINE_TASK_QUEUE=fixture-events LINE_WORKER_URL=https://fixture.run.app LINE_TASK_SERVICE_ACCOUNT=dispatcher@fixture.invalid
mkdir -p "$fixture/bin" "$fixture/repo" "$RUNNER_TEMP"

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
[[ "$1 $2 $3" == 'run deploy fixture-service' ]]
echo deploy >> "$CALLS"
for arg in "$@"; do
  case "$arg" in
    --source=*) src=${arg#--source=} ;;
    *allow-unauthenticated*|*invoker-iam-check*) exit 1 ;;
  esac
done
[[ -f "$src/package.json" && ! -e "$src/gha-creds-test.json" && ! -e "$src/.git" ]]
[[ "$*" == *"--region=asia-northeast1"* && "$*" == *"--project=fixture-project"* ]]
[[ "$*" == *"--service-account=refill-runtime@fixture-project.iam.gserviceaccount.com"* ]]
[[ "$*" == *"--build-service-account=projects/fixture-project/serviceAccounts/refill-build@fixture-project.iam.gserviceaccount.com"* ]]
[[ "$*" == *"LINE_TASK_QUEUE=fixture-events,LINE_WORKER_URL=https://fixture.run.app,LINE_TASK_SERVICE_ACCOUNT=dispatcher@fixture.invalid"* ]]
if [[ -n "${STAGING_LINE_SECRET_VERSION:-}" ]]; then
  [[ "$*" == *"--update-secrets=LINE_CHANNEL_SECRET=line-channel-secret:$STAGING_LINE_SECRET_VERSION"* ]]
else
  [[ "$*" != *"--update-secrets"* ]]
fi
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

: > "$CALLS"
if STAGING_LINE_SECRET_VERSION=latest bash "$release"; then exit 1; fi
[[ ! -s "$CALLS" ]]
STAGING_LINE_SECRET_VERSION=3 bash "$release"
