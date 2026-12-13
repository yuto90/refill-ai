#!/usr/bin/env bash
set -euo pipefail
: "${GCP_PROJECT_ID:?}" "${GCP_REGION:?}" "${LINE_TASK_QUEUE:?}" "${STAGING_CLOUD_RUN_SERVICE:?}" "${LINE_WORKER_URL:?}" "${LINE_TASK_SERVICE_ACCOUNT:?}"
scope=(--project="$GCP_PROJECT_ID" --region="$GCP_REGION")
revision=$(gcloud run services describe "$STAGING_CLOUD_RUN_SERVICE" "${scope[@]}" \
  --format='value(status.latestReadyRevisionName)')
image=$(gcloud run revisions describe "${revision:?}" "${scope[@]}" --format='value(status.imageDigest)')
[[ "$image" =~ @sha256:[0-9a-f]{64}$ ]] || { echo "Missing immutable release image"; exit 1; }

# This dedicated service starts private. Its sole invoker is granted during bootstrap.
gcloud run deploy refill-staging-smoke "${scope[@]}" --image="$image" \
  --service-account="refill-smoke-worker@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --ingress=internal --invoker-iam-check --min=0 --max=1 --concurrency=1 --timeout=30s \
  --update-env-vars="REFILL_SERVICE_ROLE=line-receipt-worker,APP_ENV=staging,LINE_TASK_QUEUE=${LINE_TASK_QUEUE},GOOGLE_CLOUD_PROJECT=${GCP_PROJECT_ID},TASKS_REGION=${GCP_REGION},LINE_WORKER_URL=${LINE_WORKER_URL},LINE_TASK_SERVICE_ACCOUNT=${LINE_TASK_SERVICE_ACCOUNT}" --quiet
