#!/usr/bin/env bash
set -euo pipefail

url="${1:?expected a service URL}"
has_expected=0
expected_rev=''
if (( $# >= 2 )); then
  expected_rev="${2:?expected a Cloud Run revision}"
  has_expected=1
fi

max_attempts="${CHECK_HEALTH_MAX_ATTEMPTS:-6}"
retry_delay="${CHECK_HEALTH_RETRY_DELAY:-2}"
revision_out="${CHECK_HEALTH_REVISION_OUT:-}"

if [[ ! "$max_attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "Invalid CHECK_HEALTH_MAX_ATTEMPTS: ${max_attempts}" >&2
  exit 1
fi
if [[ ! "$retry_delay" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "Invalid CHECK_HEALTH_RETRY_DELAY: ${retry_delay}" >&2
  exit 1
fi

body=$(mktemp)
header_file=$(mktemp)
trap 'rm -f "$body" "$header_file"' EXIT

first_observed_rev=''

for (( attempt = 1; attempt <= max_attempts; attempt++ )); do
  : > "$body"
  : > "$header_file"
  curl_rc=0
  # Use a plain single-attempt GET without built-in curl retries, credentials, or redirects.
  response=$(curl -q --silent --show-error \
    --connect-timeout 5 --max-time 10 \
    --dump-header "$header_file" \
    --output "$body" --write-out '%{http_code}\n%{header_json}' \
    "${url%/}/health") || curl_rc=$?

  # Always inspect any received response headers BEFORE checking curl_rc or retrying,
  # so truncated responses (e.g. curl exit 18) with mismatched/duplicate revision headers abort immediately.
  header_revs=()
  if [[ -s "$header_file" ]]; then
    while IFS= read -r raw_line; do
      raw_line="${raw_line%$'\r'}"
      if [[ "$raw_line" =~ ^[Xx]-[Cc][Ll][Oo][Uu][Dd]-[Rr][Uu][Nn]-[Rr][Ee][Vv][Ii][Ss][Ii][Oo][Nn]:(.*)$ ]]; then
        val="${BASH_REMATCH[1]}"
        val="${val#"${val%%[![:space:]]*}"}"
        val="${val%"${val##*[![:space:]]}"}"
        header_revs+=("$val")
      fi
    done < "$header_file"
  fi

  if (( ${#header_revs[@]} > 1 )); then
    echo "Multiple X-Cloud-Run-Revision headers observed (${#header_revs[@]}) in response headers (curl exit ${curl_rc})" >&2
    exit 1
  fi
  if (( ${#header_revs[@]} == 1 )); then
    raw_rev="${header_revs[0]}"
    if [[ -z "$raw_rev" || ! "$raw_rev" =~ ^[a-z0-9-]+$ ]]; then
      echo "Invalid X-Cloud-Run-Revision header observed in response headers (curl exit ${curl_rc}): ${raw_rev}" >&2
      exit 1
    fi
    if (( has_expected == 1 )) && [[ "$raw_rev" != "$expected_rev" ]]; then
      echo "Mismatched X-Cloud-Run-Revision observed in response headers (curl exit ${curl_rc}): expected=${expected_rev}, observed=${raw_rev}" >&2
      exit 1
    fi
    if [[ -z "$first_observed_rev" ]]; then
      first_observed_rev="$raw_rev"
    elif [[ "$raw_rev" != "$first_observed_rev" ]]; then
      echo "X-Cloud-Run-Revision changed across retries (curl exit ${curl_rc}): first=${first_observed_rev}, observed=${raw_rev}" >&2
      exit 1
    fi
  fi

  if (( curl_rc != 0 )); then
    if (( attempt < max_attempts )); then
      sleep "$retry_delay"
      continue
    fi
    exit "$curl_rc"
  fi

  status="${response%%$'\n'*}"
  headers_json="${response#*$'\n'}"
  if [[ -z "$headers_json" ]]; then
    headers_json='{}'
  fi

  rev_count=$(jq -r '(.["x-cloud-run-revision"] // []) | length' <<< "$headers_json")
  if (( rev_count > 1 )); then
    echo "Multiple X-Cloud-Run-Revision headers observed (${rev_count}) on HTTP ${status}" >&2
    exit 1
  fi

  observed_rev=''
  if (( rev_count == 1 )); then
    observed_rev=$(jq -r '.["x-cloud-run-revision"][0] // empty' <<< "$headers_json")
    if [[ -z "$observed_rev" || ! "$observed_rev" =~ ^[a-z0-9-]+$ ]]; then
      echo "Invalid X-Cloud-Run-Revision header observed on HTTP ${status}: ${observed_rev}" >&2
      exit 1
    fi
    if (( has_expected == 1 )) && [[ "$observed_rev" != "$expected_rev" ]]; then
      echo "Mismatched X-Cloud-Run-Revision on HTTP ${status}: expected=${expected_rev}, observed=${observed_rev}" >&2
      exit 1
    fi
    if [[ -z "$first_observed_rev" ]]; then
      first_observed_rev="$observed_rev"
    elif [[ "$observed_rev" != "$first_observed_rev" ]]; then
      echo "X-Cloud-Run-Revision changed across retries: first=${first_observed_rev}, observed=${observed_rev}" >&2
      exit 1
    fi
  fi

  if [[ "$status" == 200 ]]; then
    echo "GET /health returned HTTP $status"
    jq -ces 'if . == [{"status":"ok"}] then .[0] else error("unexpected /health response") end' "$body"
    jq -er 'if .["cache-control"] == ["no-store"] then "Cache-Control: " + .["cache-control"][0]
            else error("expected Cache-Control: no-store") end' <<< "$headers_json"
    jq -er 'if ((.["x-content-type-options"] // []) | map(ascii_downcase)) == ["nosniff"]
            then "X-Content-Type-Options: nosniff"
            else error("expected X-Content-Type-Options: nosniff") end' <<< "$headers_json"

    if (( has_expected == 1 )); then
      jq -er --arg expected "$expected_rev" '
        if .["x-cloud-run-revision"] == [$expected] then "Serving revision: " + $expected
        else error("unexpected or missing X-Cloud-Run-Revision") end
      ' <<< "$headers_json"
      if [[ -n "$revision_out" ]]; then
        printf '%s\n' "$expected_rev" > "$revision_out"
      fi
    elif (( rev_count == 1 )); then
      printf 'Serving revision: %s\n' "$observed_rev"
      if [[ -n "$revision_out" ]]; then
        printf '%s\n' "$observed_rev" > "$revision_out"
      fi
    fi
    exit 0
  fi

  # Retry only transient 429/5xx responses when no conflicting revision header was observed.
  if [[ "$status" == 429 || "$status" =~ ^5[0-9][0-9]$ ]] && (( attempt < max_attempts )); then
    sleep "$retry_delay"
    continue
  fi

  echo "GET /health returned HTTP $status"
  exit 1
done

exit 1
