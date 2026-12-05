#!/usr/bin/env bash
# Orca scheduled precheck: 0 = eligible issue, 1 = no work, 2 = lookup error.
set -euo pipefail

case "${1:-}" in
  implementer) labels=(status:ready-for-dev status:qa-failed) ;;
  qa) labels=(status:in-staging) ;;
  *) echo 'Usage: orca-next-issue.sh implementer|qa' >&2; exit 2 ;;
esac

for label in "${labels[@]}"; do
  if ! number=$(gh issue list --repo yuto90/refill-ai --state open --label "$label" \
    --search 'sort:created-asc' --limit 1 --json number --jq '.[0].number // empty'); then
    exit 2
  fi
  if [[ "$number" =~ ^[0-9]+$ ]]; then
    echo "$number"
    exit 0
  fi
done
exit 1
