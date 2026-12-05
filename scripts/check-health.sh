#!/usr/bin/env bash
set -euo pipefail

url="${1:?expected a service URL}"
body=$(mktemp)
trap 'rm -f "$body"' EXIT

# Use a plain GET without credentials or redirects, including when run after WIF auth.
status=$(curl -q --silent --show-error --retry 5 --retry-delay 2 --retry-connrefused \
  --connect-timeout 5 --max-time 10 --retry-max-time 30 \
  --output "$body" --write-out '%{http_code}' "${url%/}/health")
echo "GET /health returned HTTP $status"
[[ "$status" == 200 ]]
jq -ces 'if . == [{"status":"ok"}] then .[0] else error("unexpected /health response") end' "$body"
