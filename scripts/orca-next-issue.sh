#!/bin/bash
# Re-read GitHub state and the actor who applied the label before an automatic job.
set -euo pipefail
repo=yuto90/refill-ai
case "${1:-}" in
 implementer) states=(ready-for-dev qa-failed) ;;
 qa) states=(in-staging) ;;
 *) exit 2 ;;
esac
for state in "${states[@]}"; do
  label=status:$state
  case "$state" in
    ready-for-dev) actor='yuto90-refill-ai-design[bot]' ;;
    qa-failed) actor='yuto90-refill-ai-qa[bot]' ;;
    in-staging) actor='yuto90-refill-ai-implementer[bot]' ;;
  esac
  ids=$(gh issue list -R "$repo" --state open --label "$label" --search 'sort:created-asc' --limit 100 --json number --jq '.[].number') || exit 2
  for id in $ids; do
    current=$(gh api "repos/$repo/issues/$id") || exit 2
    jq -e --arg expected "$label" '.state=="open" and .pull_request==null and (.user.login=="yuto90" or .user.login=="yuto90-refill-ai-design[bot]") and ([.labels[].name|select(startswith("status:"))]==[$expected])' <<<"$current" >/dev/null || continue
    appliedBy=$(gh api --paginate --slurp "repos/$repo/issues/$id/events?per_page=100" | jq -r --arg l "$label" '[.[][]|select(.event=="labeled" and .label.name==$l)]|last|.actor.login // ""') || exit 2
    if [[ "$appliedBy" == yuto90 || "$appliedBy" == "$actor" ]]; then printf '%s\n' "$id"; exit 0; fi
  done
done
exit 1
