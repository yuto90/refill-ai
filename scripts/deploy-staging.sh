#!/usr/bin/env bash
set -euo pipefail
: "${GCP_PROJECT_ID:?}" "${GCP_REGION:?}" "${STAGING_CLOUD_RUN_SERVICE:?}" "${GITHUB_SHA:?}"

# A numeric version opts the service into the real test channel once it is provisioned.
app_env='APP_ENV=staging'
set --
if [[ -n "${STAGING_LINE_SECRET_VERSION:-}" ]]; then
  if [[ ! "$STAGING_LINE_SECRET_VERSION" =~ ^[1-9][0-9]*$ ]]; then
    echo 'STAGING_LINE_SECRET_VERSION must be a positive version number.' >&2
    exit 1
  fi
  worker_url=$(gcloud run services describe refill-staging-smoke --project="$GCP_PROJECT_ID" \
    --region="$GCP_REGION" --format='value(status.url)')
  [[ "$worker_url" == https://*.run.app ]] || { echo 'Missing staging worker URL' >&2; exit 1; }
  app_env+=",GOOGLE_CLOUD_PROJECT=$GCP_PROJECT_ID,TASKS_REGION=$GCP_REGION,LINE_WORKER_URL=$worker_url"
  set -- "--update-secrets=LINE_CHANNEL_SECRET=line-channel-secret:$STAGING_LINE_SECRET_VERSION"
fi

# Stage only committed source. WIF credentials and Terraform's working files stay on the runner.
source_dir=$(mktemp -d "${RUNNER_TEMP:?}/cloud-run-source.XXXXXXXX")
trap 'rm -rf "$source_dir"' EXIT
git archive "$GITHUB_SHA" | tar -x -C "$source_dir"
if [[ ! -f "$source_dir/package.json" && ! -f "$source_dir/Dockerfile" ]]; then
  echo "Cloud Run source requires a package.json or Dockerfile at the repository root."
  exit 1
fi

terraform -chdir=infra/envs/staging init -input=false -backend-config="bucket=${GCP_PROJECT_ID}-tfstate"
terraform -chdir=infra/envs/staging apply -input=false -lock-timeout=5m -auto-approve

# Public invocation is configured once on the service and survives revision updates.
revision=$(gcloud run deploy "$STAGING_CLOUD_RUN_SERVICE" \
  --project="$GCP_PROJECT_ID" --region="$GCP_REGION" --source="$source_dir" \
  --service-account="refill-runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --build-service-account="projects/${GCP_PROJECT_ID}/serviceAccounts/refill-build@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --update-env-vars="$app_env" "$@" --quiet --format='value(status.latestCreatedRevisionName)')
[[ "$revision" == "$STAGING_CLOUD_RUN_SERVICE"-* && "$revision" =~ ^[a-z0-9-]+$ ]] || {
  echo "Cloud Run returned an invalid public revision name" >&2
  exit 1
}
printf 'Deployed public revision: %s\n' "$revision"
printf 'revision=%s\n' "$revision" >> "${GITHUB_OUTPUT:?}"
