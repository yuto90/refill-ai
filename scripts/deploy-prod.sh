#!/usr/bin/env bash
set -euo pipefail
: "${GCP_PROJECT_ID:?}" "${GCP_REGION:?}" "${PROD_CLOUD_RUN_SERVICE:?}" "${GITHUB_SHA:?}" "${LINE_WORKER_URL:?}"

# Align defaults with infra/envs/prod/line-receipts.tf while allowing explicit overrides.
LINE_TASK_QUEUE="${LINE_TASK_QUEUE:-refill-prod-line-receipts}"
LINE_TASK_SERVICE_ACCOUNT="${LINE_TASK_SERVICE_ACCOUNT:-refill-line-dispatch@${GCP_PROJECT_ID}.iam.gserviceaccount.com}"

readonly SERVICE_NAME_REGEX='^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$'
if [[ ! "$PROD_CLOUD_RUN_SERVICE" =~ $SERVICE_NAME_REGEX ]]; then
  echo 'PROD_CLOUD_RUN_SERVICE must be a valid Cloud Run service name.' >&2
  exit 1
fi

LINE_WORKER_URL="${LINE_WORKER_URL%/}"
if [[ ! "$LINE_WORKER_URL" =~ ^https://[^/[:space:],]+$ ]]; then
  echo 'LINE_WORKER_URL must be an HTTPS origin without path or whitespace.' >&2
  exit 1
fi

for env_name in GCP_PROJECT_ID GCP_REGION LINE_TASK_QUEUE LINE_TASK_SERVICE_ACCOUNT; do
  value="${!env_name}"
  if [[ "$value" =~ [[:space:],] ]]; then
    echo "${env_name} must not contain whitespace or commas." >&2
    exit 1
  fi
done

app_env="APP_ENV=prod,GOOGLE_CLOUD_PROJECT=$GCP_PROJECT_ID,TASKS_REGION=$GCP_REGION"
app_env+=",LINE_TASK_QUEUE=$LINE_TASK_QUEUE,LINE_WORKER_URL=$LINE_WORKER_URL,LINE_TASK_SERVICE_ACCOUNT=$LINE_TASK_SERVICE_ACCOUNT"

# A numeric version optionally pins the default channel secret without disturbing per-tenant LINE_TENANT_* secrets.
set --
if [[ -n "${PROD_LINE_SECRET_VERSION:-}" ]]; then
  if [[ ! "$PROD_LINE_SECRET_VERSION" =~ ^[1-9][0-9]*$ ]]; then
    echo 'PROD_LINE_SECRET_VERSION must be a positive version number.' >&2
    exit 1
  fi
  set -- "--update-secrets=LINE_CHANNEL_SECRET=line-channel-secret:$PROD_LINE_SECRET_VERSION"
fi

# Stage only committed source. Runner credentials and workspace files never enter the build context.
source_dir=$(mktemp -d "${RUNNER_TEMP:?}/cloud-run-source.XXXXXXXX")
trap 'rm -rf "$source_dir"' EXIT
git archive "$GITHUB_SHA" | tar -x -C "$source_dir"
if [[ ! -f "$source_dir/package.json" && ! -f "$source_dir/Dockerfile" ]]; then
  echo "Cloud Run source requires a package.json or Dockerfile at the repository root." >&2
  exit 1
fi

# Production Terraform apply is managed separately via manual approval flow (see infra/envs/prod/README.md).
# Public invocation IAM is configured once on the service and survives revision updates.
# Always use --update-env-vars / --update-secrets to preserve per-tenant secrets and staff env vars.
revision=$(gcloud run deploy "$PROD_CLOUD_RUN_SERVICE" \
  --project="$GCP_PROJECT_ID" --region="$GCP_REGION" --source="$source_dir" \
  --service-account="refill-runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --build-service-account="projects/${GCP_PROJECT_ID}/serviceAccounts/refill-build@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --update-env-vars="$app_env" "$@" --quiet --format='value(status.latestCreatedRevisionName)')
[[ "$revision" == "$PROD_CLOUD_RUN_SERVICE"-* && "$revision" =~ ^[a-z0-9-]+$ ]] || {
  echo "Cloud Run returned an invalid public prod revision name" >&2
  exit 1
}
printf 'Deployed public prod revision: %s\n' "$revision"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'revision=%s\n' "$revision" >> "$GITHUB_OUTPUT"
fi
