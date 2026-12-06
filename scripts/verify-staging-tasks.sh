#!/usr/bin/env bash
set -euo pipefail
# A manual, single synthetic task. Always target this repository's staging project.
project=$(gh variable get GCP_PROJECT_ID --repo yuto90/refill-ai --env staging)
: "${project:?Missing staging project ID}"
region=asia-northeast1
worker=refill-staging-smoke
url=$(gcloud run services describe "$worker" --project="$project" --region="$region" --format='value(status.url)')
[[ "$url" == https://*.run.app ]] || { echo 'Expected the internal worker run.app URL'; exit 1; }
task="smoke-$(openssl rand -hex 16)"
gcloud tasks create-http-task "$task" --project="$project" --location="$region" --queue="$worker" \
  --url="$url/internal/smoke" --method=POST --body-content=staging-smoke-v1 \
  --oidc-service-account-email="refill-smoke-dispatch@${project}.iam.gserviceaccount.com" \
  --oidc-token-audience="$url"
echo "Waiting for verified task $task"
filter="resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"$worker\" AND jsonPayload.event=\"staging_smoke_complete\" AND jsonPayload.task=\"$task\""
for ((attempt=1; attempt<=30; attempt++)); do
  result=$(gcloud logging read "$filter" --project="$project" --freshness=30m --limit=1 \
    --format='value(timestamp,resource.labels.revision_name,jsonPayload.tokens)')
  if [[ -n "$result" ]]; then
    echo "$result"
    exit 0
  fi
  sleep 5
done
echo "Worker success was not observed for $task" >&2
exit 1
