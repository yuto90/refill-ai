#!/usr/bin/env bash
set -euo pipefail
: "${GCP_PROJECT_ID:?}" "${GCP_REGION:?}" "${PROD_CLOUD_RUN_SERVICE:?}" "${PROD_WORKER_SERVICE:?}" "${LINE_WORKER_URL:?}"

# Align defaults with infra/envs/prod/line-receipts.tf while allowing explicit overrides.
LINE_TASK_QUEUE="${LINE_TASK_QUEUE:-refill-prod-line-receipts}"
LINE_TASK_SERVICE_ACCOUNT="${LINE_TASK_SERVICE_ACCOUNT:-refill-line-dispatch@${GCP_PROJECT_ID}.iam.gserviceaccount.com}"

readonly SERVICE_NAME_REGEX='^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$'
if [[ ! "$PROD_CLOUD_RUN_SERVICE" =~ $SERVICE_NAME_REGEX ]]; then
  echo 'PROD_CLOUD_RUN_SERVICE must be a valid Cloud Run service name.' >&2
  exit 1
fi
if [[ ! "$PROD_WORKER_SERVICE" =~ $SERVICE_NAME_REGEX ]]; then
  echo 'PROD_WORKER_SERVICE must be a valid Cloud Run service name.' >&2
  exit 1
fi
if [[ "$PROD_WORKER_SERVICE" == "$PROD_CLOUD_RUN_SERVICE" ]]; then
  echo 'PROD_WORKER_SERVICE must be distinct from PROD_CLOUD_RUN_SERVICE.' >&2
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

scope=(--project="$GCP_PROJECT_ID" --region="$GCP_REGION")
revision="${PUBLIC_REVISION:-}"
if [[ -z "$revision" ]]; then
  revision=$(gcloud run services describe "$PROD_CLOUD_RUN_SERVICE" "${scope[@]}" \
    --format='value(status.latestReadyRevisionName)')
fi
[[ -n "$revision" && "$revision" == "$PROD_CLOUD_RUN_SERVICE"-* && "$revision" =~ ^[a-z0-9-]+$ ]] || {
  echo "Invalid public prod revision name for worker image lookup" >&2
  exit 1
}

image=$(gcloud run revisions describe "$revision" "${scope[@]}" --format='value(status.imageDigest)')
[[ "$image" =~ @sha256:[0-9a-f]{64}$ ]] || {
  echo "Missing immutable release image digest" >&2
  exit 1
}

worker_env="REFILL_SERVICE_ROLE=line-receipt-worker,APP_ENV=prod"
worker_env+=",LINE_TASK_QUEUE=${LINE_TASK_QUEUE},GOOGLE_CLOUD_PROJECT=${GCP_PROJECT_ID},TASKS_REGION=${GCP_REGION}"
worker_env+=",LINE_WORKER_URL=${LINE_WORKER_URL},LINE_TASK_SERVICE_ACCOUNT=${LINE_TASK_SERVICE_ACCOUNT}"

# Dedicated private worker service using the exact same immutable image digest as the public service.
# Runtime SA matches infra/envs/prod/line-receipts.tf (refill-line-worker) and iam.tf.
# Always use --update-env-vars without touching secrets or staff IDs (LINE_TENANT_* / REFILL_STAFF_USER_IDS*).
worker_revision=$(gcloud run deploy "$PROD_WORKER_SERVICE" "${scope[@]}" --image="$image" \
  --service-account="refill-line-worker@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --ingress=internal --invoker-iam-check --min=0 --max=1 --concurrency=1 --timeout=30s \
  --update-env-vars="$worker_env" --quiet --format='value(status.latestCreatedRevisionName)')
[[ "$worker_revision" == "$PROD_WORKER_SERVICE"-* && "$worker_revision" =~ ^[a-z0-9-]+$ ]] || {
  echo "Cloud Run returned an invalid private prod worker revision name" >&2
  exit 1
}
printf 'Deployed private prod worker revision: %s\n' "$worker_revision"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'worker_revision=%s\n' "$worker_revision" >> "$GITHUB_OUTPUT"
fi
