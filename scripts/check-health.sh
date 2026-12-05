#!/usr/bin/env bash
set -euo pipefail

url="${1:?expected a service URL}"
body=$(mktemp)
trap 'rm -f "$body"' EXIT

# Use a plain GET without credentials or redirects, including when run after WIF auth.
response=$(curl -q --silent --show-error --retry 5 --retry-delay 2 --retry-connrefused \
  --connect-timeout 5 --max-time 10 --retry-max-time 30 \
  --output "$body" --write-out '%{http_code}\n%{header_json}' "${url%/}/health")
status=${response%%$'\n'*}
echo "GET /health returned HTTP $status"
[[ "$status" == 200 ]]
jq -ces 'if . == [{"status":"ok"}] then .[0] else error("unexpected /health response") end' "$body"
jq -er 'if .["cache-control"] == ["no-store"] then "Cache-Control: " + .["cache-control"][0]
        else error("expected Cache-Control: no-store") end' <<< "${response#*$'\n'}"
jq -er 'if ((.["x-content-type-options"] // []) | map(ascii_downcase)) == ["nosniff"]
        then "X-Content-Type-Options: nosniff"
        else error("expected X-Content-Type-Options: nosniff") end' <<< "${response#*$'\n'}"

if (( $# >= 2 )); then
  jq -er --arg expected "${2:?expected a Cloud Run revision}" '
    if .["x-cloud-run-revision"] == [$expected] then "Serving revision: " + $expected
    else error("unexpected or missing X-Cloud-Run-Revision") end
  ' <<< "${response#*$'\n'}"
fi
