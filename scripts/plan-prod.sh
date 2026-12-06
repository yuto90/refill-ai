#!/usr/bin/env bash
# Run locally with GCP read access. stdout is a shareable Markdown summary.
set -euo pipefail
umask 077

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root/infra/envs/prod"
export TF_IN_AUTOMATION=true TF_INPUT=false TF_WORKSPACE=default
TF_VAR_project_id=$(gh variable get GCP_PROJECT_ID --repo yuto90/refill-ai --env prod)
TF_VAR_region=$(gh variable get GCP_REGION --repo yuto90/refill-ai --env prod)
export TF_VAR_project_id TF_VAR_region

terraform init -reconfigure -lockfile=readonly -no-color \
  -backend-config="bucket=${TF_VAR_project_id:?}-tfstate" >&2
terraform validate -no-color >&2
events=$(mktemp)
trap 'unlink "$events"' EXIT
result=0
terraform plan -lock=false -detailed-exitcode -json > "$events" || result=$?
case "$result" in
  0|2) ;;
  *) echo 'prod plan failed. Inspect the diagnostics locally before posting a result.' >&2
     jq -r 'select(.type == "diagnostic") | .diagnostic.summary' "$events" >&2
     exit "$result" ;;
esac

# Never publish plan values, instance keys, secret contents or provider diagnostics.
jq -ers '
  (map(select(.type == "change_summary")) | last | .changes) as $c |
  if ($c | type) != "object" then error("missing plan summary") else
    "追加 \($c.add)、変更 \($c.change)、削除 \($c.remove)、インポート \($c.import // 0)",
    "",
    (.[] | select(.type == "planned_change") | .change |
      "- `\(.resource.resource_type).\(.resource.resource_name)` — \(.action)")
  end' "$events"
