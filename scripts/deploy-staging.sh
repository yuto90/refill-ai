#!/usr/bin/env bash
set -euo pipefail
: "${GCP_PROJECT_ID:?}" "${GCP_REGION:?}" "${STAGING_CLOUD_RUN_SERVICE:?}" "${GITHUB_SHA:?}"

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
gcloud run deploy "$STAGING_CLOUD_RUN_SERVICE" \
  --project="$GCP_PROJECT_ID" --region="$GCP_REGION" --source="$source_dir" \
  --service-account="refill-runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --build-service-account="projects/${GCP_PROJECT_ID}/serviceAccounts/refill-build@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --update-env-vars=APP_ENV=staging --quiet
