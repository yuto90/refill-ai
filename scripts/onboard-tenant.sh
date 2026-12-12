#!/usr/bin/env bash
set -euo pipefail
set +x

readonly TENANT_ID_REGEX='^[a-z][a-z0-9-]{0,47}$'
readonly STAFF_ID_REGEX='^[A-Za-z0-9_-]{1,128}$'
readonly MAX_STAFF_IDS=5

usage() {
  cat <<'EOF'
使い方:
  scripts/onboard-tenant.sh [--env staging|prod] [--project <ID>] [--region <REGION>] \
    [--public-service <NAME>] [--worker-service <NAME>] <店舗ID> [--staff-ids '<ID1>,<ID2>']
  scripts/onboard-tenant.sh [--env staging|prod] [--project <ID>] [--region <REGION>] \
    [--worker-service <NAME>] <店舗ID> --staff-ids-only --staff-ids '<ID1>,<ID2>'
  scripts/onboard-tenant.sh -h | --help

引数・オプション:
  <店舗ID>                必須。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフン（default は不可）
  --env <staging|prod>    任意。対象環境（既定: staging。本番は --env prod を明示指定）
  --project <ID>          任意。対象の GCP プロジェクト ID（環境変数より優先）
  --region <REGION>       任意。Cloud Run のリージョン（既定: asia-northeast1）
  --public-service <NAME> 任意。公開 Webhook の Cloud Run サービス名（環境変数より優先）
  --worker-service <NAME> 任意。非公開ワーカーの Cloud Run サービス名（環境変数より優先）
  --staff-ids '<ID,...>'  任意。非公開ワーカーに登録するスタッフの LINE ユーザー ID（カンマ区切り、最大 5 名）
  --staff-ids-only        任意。スタッフ ID の環境変数のみ更新する（Secret Manager / 公開サービス / LINE API は更新しない）
  -h, --help              ヘルプを表示

環境変数（--env staging / 既定）:
  STAGING_GCP_PROJECT_ID / GCP_PROJECT_ID  必須。対象の GCP プロジェクト ID
  STAGING_CLOUD_RUN_SERVICE                フル実行時は必須。公開 Webhook の Cloud Run サービス名
  STAGING_WORKER_SERVICE                   任意。非公開ワーカーの Cloud Run サービス名（既定: refill-staging-smoke）
  STAGING_BASE_URL / PUBLIC_SERVICE_URL    任意。公開サービス URL（未設定時は gcloud から取得）

環境変数（--env prod）:
  PROD_GCP_PROJECT_ID / GCP_PROJECT_ID     必須。本番 GCP プロジェクト ID（staging 環境変数が併用されている場合は PROD_GCP_PROJECT_ID または --project 必須）
  PROD_CLOUD_RUN_SERVICE                   フル実行時は必須。本番公開 Webhook の Cloud Run サービス名（staging 変数へフォールバックしません）
  PROD_WORKER_SERVICE                      必須。本番非公開ワーカーの Cloud Run サービス名（既定値なし）
  PROD_BASE_URL                            任意。本番公開サービス URL（未設定時は gcloud から取得）

共通環境変数:
  GCP_REGION                  任意。Cloud Run のリージョン（既定: asia-northeast1）
  GCP_SECRET_LOCATION         任意。Secret Manager のレプリカリージョン（既定: asia-northeast1）
  LINE_API_BASE_URL           任意。LINE API ベース URL（既定: https://api.line.me）

機密情報の入力:
  チャネルシークレットとチャネルアクセストークン（長期）は引数では受け取りません。
  対話端末では非表示プロンプトから、非対話実行では標準入力の 1 行目・2 行目から読み込みます。
EOF
}

die() {
  printf 'エラー: %s\n' "$1" >&2
  exit 1
}

trim() {
  local value=$1
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

validate_secret_input() {
  local label=$1
  local value=$2
  if [[ -z "$value" ]]; then
    die "${label}が空です。"
  fi
  # Disallow whitespace, control characters, quotes, and backslashes to keep curl config and Secret Manager clean.
  if [[ "$value" =~ [[:space:][:cntrl:]\"\\] ]]; then
    die "${label}に使用できない文字（空白・制御文字・引用符・バックスラッシュ）が含まれています。"
  fi
}

assert_no_cross_env_name() {
  local target_env=$1
  local label=$2
  local value=$3
  [[ -n "$value" ]] || return 0
  local lower
  lower=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')
  if [[ "$target_env" == 'staging' ]]; then
    if [[ "$lower" =~ (^|[-_./:])(prod|production)($|[-_./:]) ]]; then
      die "誤爆防止: --env staging では本番用の名称を含む ${label} を指定できません。"
    fi
  else
    if [[ "$lower" =~ (^|[-_./:])(staging|stg|smoke)($|[-_./:]) ]]; then
      die "誤爆防止: --env prod では staging/smoke 用の名称を含む ${label} を指定できません。"
    fi
  fi
}

TENANT_ID=''
STAFF_IDS_RAW=''
HAS_STAFF_IDS=0
STAFF_IDS_ONLY=0
TARGET_ENV='staging'
EXPLICIT_ENV=0
CLI_PROJECT=''
CLI_REGION=''
CLI_PUBLIC_SERVICE=''
CLI_WORKER_SERVICE=''

while (( $# > 0 )); do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --secret|--secret=*|--channel-secret|--channel-secret=*|--token|--token=*|--access-token|--access-token=*|-s|-t)
      die 'チャネルシークレットおよびアクセストークンはコマンド引数で指定できません。非表示の対話入力または標準入力から渡してください。'
      ;;
    --env)
      (( $# >= 2 )) || die '--env には staging または prod を指定してください。'
      TARGET_ENV=$2
      EXPLICIT_ENV=1
      shift 2
      ;;
    --env=*)
      TARGET_ENV=${1#--env=}
      EXPLICIT_ENV=1
      shift
      ;;
    --project)
      (( $# >= 2 )) || die '--project には GCP プロジェクト ID を指定してください。'
      CLI_PROJECT=$2
      shift 2
      ;;
    --project=*)
      CLI_PROJECT=${1#--project=}
      shift
      ;;
    --region)
      (( $# >= 2 )) || die '--region にはリージョンを指定してください。'
      CLI_REGION=$2
      shift 2
      ;;
    --region=*)
      CLI_REGION=${1#--region=}
      shift
      ;;
    --public-service)
      (( $# >= 2 )) || die '--public-service には公開サービス名を指定してください。'
      CLI_PUBLIC_SERVICE=$2
      shift 2
      ;;
    --public-service=*)
      CLI_PUBLIC_SERVICE=${1#--public-service=}
      shift
      ;;
    --worker-service)
      (( $# >= 2 )) || die '--worker-service には非公開ワーカーサービス名を指定してください。'
      CLI_WORKER_SERVICE=$2
      shift 2
      ;;
    --worker-service=*)
      CLI_WORKER_SERVICE=${1#--worker-service=}
      shift
      ;;
    --staff-ids-only)
      STAFF_IDS_ONLY=1
      shift
      ;;
    --staff-ids)
      (( $# >= 2 )) || die '--staff-ids には値を指定してください。'
      STAFF_IDS_RAW=$2
      HAS_STAFF_IDS=1
      shift 2
      ;;
    --staff-ids=*)
      STAFF_IDS_RAW=${1#--staff-ids=}
      HAS_STAFF_IDS=1
      shift
      ;;
    -*)
      die "不明なオプションです: $1（--help で使い方を確認してください）"
      ;;
    *)
      if [[ -n "$TENANT_ID" ]]; then
        die "店舗 ID は 1 つだけ指定してください（余分な引数: $1）。"
      fi
      TENANT_ID=$1
      shift
      ;;
  esac
done

if [[ "$TARGET_ENV" != 'staging' && "$TARGET_ENV" != 'prod' ]]; then
  die "--env には staging または prod のみ指定できます（指定値: ${TARGET_ENV}）。"
fi

if [[ -z "$TENANT_ID" ]]; then
  die '店舗 ID を指定してください（例: scripts/onboard-tenant.sh demo-salon）。'
fi

if [[ "$TENANT_ID" == 'default' ]]; then
  die '店舗 ID "default" は既存テストチャネル専用のため使用できません。'
fi

if [[ ! "$TENANT_ID" =~ $TENANT_ID_REGEX ]]; then
  die '店舗 ID が不正です。小文字英字で始まる 48 文字以内の英小文字・数字・ハイフンを指定してください。'
fi

if (( STAFF_IDS_ONLY == 1 && HAS_STAFF_IDS == 0 )); then
  die '--staff-ids-only を使用する場合は --staff-ids を指定してください。'
fi

NORMALIZED_STAFF_IDS=''
STAFF_COUNT=0
if (( HAS_STAFF_IDS == 1 )); then
  trimmed_raw=$(trim "$STAFF_IDS_RAW")
  if [[ -z "$trimmed_raw" ]]; then
    die '--staff-ids には 1 名以上のスタッフ ID を指定してください。'
  fi
  if [[ "$trimmed_raw" == ,* || "$trimmed_raw" == *, ]]; then
    die '--staff-ids に空の項目が含まれています。'
  fi
  IFS=',' read -r -a raw_staff_entries <<< "$trimmed_raw"
  if (( ${#raw_staff_entries[@]} > MAX_STAFF_IDS )); then
    die "--staff-ids は最大 ${MAX_STAFF_IDS} 名まで指定できます。"
  fi
  declare -a unique_staff_ids=()
  for entry in "${raw_staff_entries[@]}"; do
    trimmed=$(trim "$entry")
    if [[ -z "$trimmed" ]]; then
      die '--staff-ids に空の項目が含まれています。'
    fi
    if [[ ! "$trimmed" =~ $STAFF_ID_REGEX ]]; then
      die '--staff-ids に不正な形式の LINE ユーザー ID が含まれています。'
    fi
    duplicate=0
    for existing in "${unique_staff_ids[@]+"${unique_staff_ids[@]}"}"; do
      if [[ "$existing" == "$trimmed" ]]; then
        duplicate=1
        break
      fi
    done
    if (( duplicate == 0 )); then
      unique_staff_ids+=("$trimmed")
    fi
  done
  STAFF_COUNT=${#unique_staff_ids[@]}
  if (( STAFF_COUNT == 0 || STAFF_COUNT > MAX_STAFF_IDS )); then
    die "--staff-ids は 1〜${MAX_STAFF_IDS} 名で指定してください。"
  fi
  old_ifs=$IFS
  IFS=','
  NORMALIZED_STAFF_IDS="${unique_staff_ids[*]}"
  IFS=$old_ifs
  unset trimmed_raw raw_staff_entries unique_staff_ids entry trimmed duplicate existing old_ifs
fi

channel_secret=''
access_token=''
cleanup() {
  unset channel_secret access_token NORMALIZED_STAFF_IDS STAFF_IDS_RAW
}
trap cleanup EXIT

GCP_REGION="${CLI_REGION:-${GCP_REGION:-asia-northeast1}}"
GCP_SECRET_LOCATION="${GCP_SECRET_LOCATION:-asia-northeast1}"
LINE_API_BASE_URL="${LINE_API_BASE_URL:-https://api.line.me}"

has_prod_env_vars=0
if [[ -n "${PROD_GCP_PROJECT_ID:-}" || -n "${PROD_CLOUD_RUN_SERVICE:-}" || -n "${PROD_WORKER_SERVICE:-}" || -n "${PROD_BASE_URL:-}" ]]; then
  has_prod_env_vars=1
fi
has_staging_env_vars=0
if [[ -n "${STAGING_GCP_PROJECT_ID:-}" || -n "${STAGING_CLOUD_RUN_SERVICE:-}" || -n "${STAGING_WORKER_SERVICE:-}" || -n "${STAGING_BASE_URL:-}" ]]; then
  has_staging_env_vars=1
fi

if [[ "$TARGET_ENV" == 'staging' ]]; then
  if (( EXPLICIT_ENV == 0 && has_prod_env_vars == 1 )); then
    die '誤爆防止: PROD_* 環境変数が設定されています。本番対象なら --env prod を、staging 対象なら --env staging を明示指定してください。'
  fi
  GCP_PROJECT_ID="${CLI_PROJECT:-${STAGING_GCP_PROJECT_ID:-${GCP_PROJECT_ID:-}}}"
  PUBLIC_SERVICE="${CLI_PUBLIC_SERVICE:-${STAGING_CLOUD_RUN_SERVICE:-${PUBLIC_CLOUD_RUN_SERVICE:-}}}"
  WORKER_SERVICE="${CLI_WORKER_SERVICE:-${STAGING_WORKER_SERVICE:-${WORKER_CLOUD_RUN_SERVICE:-refill-staging-smoke}}}"
  PUBLIC_URL="${STAGING_BASE_URL:-${PUBLIC_SERVICE_URL:-}}"
else
  if [[ -z "$CLI_PROJECT" && -z "${PROD_GCP_PROJECT_ID:-}" && "$has_staging_env_vars" == 1 ]]; then
    die '誤爆防止: staging 用の環境変数が残っている状態で --env prod のプロジェクトを GCP_PROJECT_ID から推測できません。PROD_GCP_PROJECT_ID または --project を明示指定してください。'
  fi
  GCP_PROJECT_ID="${CLI_PROJECT:-${PROD_GCP_PROJECT_ID:-${GCP_PROJECT_ID:-}}}"
  PUBLIC_SERVICE="${CLI_PUBLIC_SERVICE:-${PROD_CLOUD_RUN_SERVICE:-}}"
  WORKER_SERVICE="${CLI_WORKER_SERVICE:-${PROD_WORKER_SERVICE:-}}"
  PUBLIC_URL="${PROD_BASE_URL:-}"
fi

if [[ "$TARGET_ENV" == 'prod' ]]; then
  [[ -n "$GCP_PROJECT_ID" ]] || die '本番環境 (--env prod) では --project または環境変数 PROD_GCP_PROJECT_ID / GCP_PROJECT_ID を設定してください。'
  [[ -n "$WORKER_SERVICE" ]] || die '本番環境 (--env prod) では --worker-service または環境変数 PROD_WORKER_SERVICE を明示指定してください。'
else
  [[ -n "$GCP_PROJECT_ID" ]] || die '環境変数 GCP_PROJECT_ID（または --project）を設定してください。'
  [[ -n "$WORKER_SERVICE" ]] || die '環境変数 STAGING_WORKER_SERVICE（または --worker-service）を設定してください。'
fi
[[ -n "$GCP_REGION" ]] || die '環境変数 GCP_REGION（または --region）を設定してください。'

assert_no_cross_env_name "$TARGET_ENV" 'GCP プロジェクト ID' "$GCP_PROJECT_ID"
assert_no_cross_env_name "$TARGET_ENV" '非公開ワーカーサービス名' "$WORKER_SERVICE"
if [[ -n "$PUBLIC_SERVICE" ]]; then
  assert_no_cross_env_name "$TARGET_ENV" '公開サービス名' "$PUBLIC_SERVICE"
fi
if [[ -n "$PUBLIC_SERVICE" && "$PUBLIC_SERVICE" == "$WORKER_SERVICE" ]]; then
  die '誤爆防止: 公開サービス名と非公開ワーカーサービス名に同じ値は指定できません。'
fi
if [[ -n "$PUBLIC_URL" ]]; then
  assert_no_cross_env_name "$TARGET_ENV" '公開サービス URL' "$PUBLIC_URL"
fi

TENANT_UPPER=$(printf '%s' "$TENANT_ID" | tr '[:lower:]-' '[:upper:]_')
SECRET_ENV_VAR="LINE_TENANT_SECRET_${TENANT_UPPER}"
TOKEN_ENV_VAR="LINE_TENANT_ACCESS_TOKEN_${TENANT_UPPER}"
STAFF_ENV_VAR="LINE_TENANT_STAFF_USER_IDS_${TENANT_UPPER}"
SECRET_NAME="line-tenant-secret-${TENANT_ID}"
TOKEN_SECRET_NAME="line-tenant-access-token-${TENANT_ID}"

if (( STAFF_IDS_ONLY == 1 )); then
  gcloud run services update "$WORKER_SERVICE" \
    --project="$GCP_PROJECT_ID" \
    --region="$GCP_REGION" \
    --update-env-vars="^|^${STAFF_ENV_VAR}=${NORMALIZED_STAFF_IDS}" \
    --quiet </dev/null >/dev/null

  if [[ "$TARGET_ENV" == 'prod' ]]; then
    next_check_cmd="node scripts/check-tenant.mjs --env prod --project ${GCP_PROJECT_ID} --worker-service ${WORKER_SERVICE} ${TENANT_ID}"
  else
    next_check_cmd="node scripts/check-tenant.mjs ${TENANT_ID}"
  fi

  cat <<EOF
スタッフ ID の更新が完了しました。
  対象環境: ${TARGET_ENV}
  GCP プロジェクト: ${GCP_PROJECT_ID}
  店舗 ID: ${TENANT_ID}
  対象ワーカー: ${WORKER_SERVICE} (${GCP_REGION})
  更新した環境変数: ${STAFF_ENV_VAR}（登録件数: ${STAFF_COUNT} 名）

次の手順:
  疎通確認を実行して設定を確認してください:
    ${next_check_cmd}
EOF
  exit 0
fi

if [[ "$TARGET_ENV" == 'prod' ]]; then
  [[ -n "$PUBLIC_SERVICE" ]] || die '本番環境 (--env prod) では --public-service または環境変数 PROD_CLOUD_RUN_SERVICE を明示指定してください。'
else
  [[ -n "$PUBLIC_SERVICE" ]] || die '環境変数 STAGING_CLOUD_RUN_SERVICE（または --public-service）を設定してください。'
fi

if [[ -z "$PUBLIC_URL" ]]; then
  PUBLIC_URL=$(gcloud run services describe "$PUBLIC_SERVICE" \
    --project="$GCP_PROJECT_ID" \
    --region="$GCP_REGION" \
    --format='value(status.url)' </dev/null)
fi
PUBLIC_URL="${PUBLIC_URL%/}"
if [[ ! "$PUBLIC_URL" =~ ^https://[^[:space:]\"\\]+$ ]]; then
  die "公開サービス (${PUBLIC_SERVICE}) の HTTPS URL を取得できませんでした。"
fi
assert_no_cross_env_name "$TARGET_ENV" '公開サービス URL' "$PUBLIC_URL"

PUBLIC_SA="${PUBLIC_SERVICE_ACCOUNT:-}"
if [[ -z "$PUBLIC_SA" ]]; then
  PUBLIC_SA=$(gcloud run services describe "$PUBLIC_SERVICE" \
    --project="$GCP_PROJECT_ID" \
    --region="$GCP_REGION" \
    --format='value(spec.template.spec.serviceAccountName)' </dev/null)
fi
[[ -n "$PUBLIC_SA" ]] || die "公開サービス (${PUBLIC_SERVICE}) の実行サービスアカウントを取得できませんでした。"

WORKER_SA="${WORKER_SERVICE_ACCOUNT:-}"
if [[ -z "$WORKER_SA" ]]; then
  WORKER_SA=$(gcloud run services describe "$WORKER_SERVICE" \
    --project="$GCP_PROJECT_ID" \
    --region="$GCP_REGION" \
    --format='value(spec.template.spec.serviceAccountName)' </dev/null)
fi
[[ -n "$WORKER_SA" ]] || die "非公開ワーカー (${WORKER_SERVICE}) の実行サービスアカウントを取得できませんでした。"

if [[ -t 0 ]]; then
  printf 'チャネルシークレットを入力してください（非表示）: ' >&2
  IFS= read -r -s channel_secret || true
  printf '\n' >&2
  printf 'チャネルアクセストークン（長期）を入力してください（非表示）: ' >&2
  IFS= read -r -s access_token || true
  printf '\n' >&2
else
  IFS= read -r channel_secret || true
  IFS= read -r access_token || true
fi

channel_secret="${channel_secret%$'\r'}"
access_token="${access_token%$'\r'}"

validate_secret_input 'チャネルシークレット' "$channel_secret"
validate_secret_input 'チャネルアクセストークン' "$access_token"

ensure_secret() {
  local secret_name=$1
  if ! gcloud secrets describe "$secret_name" --project="$GCP_PROJECT_ID" </dev/null >/dev/null 2>&1; then
    gcloud secrets create "$secret_name" \
      --project="$GCP_PROJECT_ID" \
      --replication-policy=user-managed \
      --locations="$GCP_SECRET_LOCATION" \
      --quiet </dev/null >/dev/null
  fi
}

add_secret_version() {
  local secret_name=$1
  local secret_value=$2
  local version_ref version
  version_ref=$(printf '%s' "$secret_value" | gcloud secrets versions add "$secret_name" \
    --project="$GCP_PROJECT_ID" \
    --data-file=- \
    --format='value(name)')
  version="${version_ref##*/}"
  if [[ ! "$version" =~ ^[1-9][0-9]*$ ]]; then
    die "Secret Manager (${secret_name}) の版番号を取得できませんでした。"
  fi
  printf '%s' "$version"
}

ensure_secret "$SECRET_NAME"
secret_version=$(add_secret_version "$SECRET_NAME" "$channel_secret")

ensure_secret "$TOKEN_SECRET_NAME"
token_version=$(add_secret_version "$TOKEN_SECRET_NAME" "$access_token")

gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
  --project="$GCP_PROJECT_ID" \
  --member="serviceAccount:${PUBLIC_SA}" \
  --role='roles/secretmanager.secretAccessor' \
  --quiet </dev/null >/dev/null

gcloud secrets add-iam-policy-binding "$TOKEN_SECRET_NAME" \
  --project="$GCP_PROJECT_ID" \
  --member="serviceAccount:${WORKER_SA}" \
  --role='roles/secretmanager.secretAccessor' \
  --quiet </dev/null >/dev/null

gcloud run services update "$PUBLIC_SERVICE" \
  --project="$GCP_PROJECT_ID" \
  --region="$GCP_REGION" \
  --update-secrets="${SECRET_ENV_VAR}=${SECRET_NAME}:${secret_version}" \
  --quiet </dev/null >/dev/null

worker_update_args=(
  --project="$GCP_PROJECT_ID"
  --region="$GCP_REGION"
  --update-secrets="${TOKEN_ENV_VAR}=${TOKEN_SECRET_NAME}:${token_version}"
  --quiet
)
if (( HAS_STAFF_IDS == 1 )); then
  worker_update_args+=(--update-env-vars="^|^${STAFF_ENV_VAR}=${NORMALIZED_STAFF_IDS}")
fi
gcloud run services update "$WORKER_SERVICE" "${worker_update_args[@]}" </dev/null >/dev/null

WEBHOOK_URL="${PUBLIC_URL}/webhook/line/${TENANT_ID}"
webhook_payload="{\"endpoint\":\"${WEBHOOK_URL}\"}"
http_status=$(printf 'header = "Authorization: Bearer %s"\n' "$access_token" | \
  curl --silent --show-error --connect-timeout 10 --max-time 20 \
    --output /dev/null --write-out '%{http_code}' \
    --request PUT \
    --header 'Content-Type: application/json' \
    --data "$webhook_payload" \
    --config - \
    "${LINE_API_BASE_URL%/}/v2/bot/channel/webhook/endpoint")

if [[ "$http_status" != '200' ]]; then
  die "LINE Webhook URL の設定に失敗しました (HTTP ${http_status})。"
fi

if [[ "$TARGET_ENV" == 'prod' ]]; then
  next_check_cmd="node scripts/check-tenant.mjs --env prod --project ${GCP_PROJECT_ID} --public-service ${PUBLIC_SERVICE} --worker-service ${WORKER_SERVICE} ${TENANT_ID}"
  next_staff_cmd="bash scripts/onboard-tenant.sh --env prod --project ${GCP_PROJECT_ID} --worker-service ${WORKER_SERVICE} ${TENANT_ID} --staff-ids-only --staff-ids '<ID1>,<ID2>'"
else
  next_check_cmd="node scripts/check-tenant.mjs ${TENANT_ID}"
  next_staff_cmd="bash scripts/onboard-tenant.sh ${TENANT_ID} --staff-ids-only --staff-ids '<ID1>,<ID2>'"
fi

cat <<EOF
店舗のオンボーディング設定が完了しました。
  対象環境: ${TARGET_ENV}
  GCP プロジェクト: ${GCP_PROJECT_ID}
  店舗 ID: ${TENANT_ID}
  公開サービス: ${PUBLIC_SERVICE} (${SECRET_ENV_VAR} -> ${SECRET_NAME}:${secret_version})
  非公開ワーカー: ${WORKER_SERVICE} (${TOKEN_ENV_VAR} -> ${TOKEN_SECRET_NAME}:${token_version})
EOF
if (( HAS_STAFF_IDS == 1 )); then
  printf '  スタッフ ID: %s（登録件数: %d 名）\n' "$STAFF_ENV_VAR" "$STAFF_COUNT"
else
  printf '  スタッフ ID: 未設定（後から --staff-ids-only で登録できます）\n'
fi

cat <<EOF
  Webhook URL: ${WEBHOOK_URL}

次の手順:
  1. LINE Developers コンソールで以下を手動確認してください:
     - Messaging API 設定の「Webhook の利用 (Use webhook)」がオンになっていること
     - 「応答メッセージ」がオフになっていること（推奨）
  2. リッチメニューを登録してください:
     ${TOKEN_ENV_VAR}=\$(gcloud secrets versions access ${token_version} --secret=${TOKEN_SECRET_NAME} --project=${GCP_PROJECT_ID}) \\
       node scripts/setup-richmenu.mjs --tenant ${TENANT_ID} --store-name '<店舗名>'
  3. 疎通確認を実行してください:
     ${next_check_cmd}
  4. スタッフ ID を後から登録・更新する場合:
     公式 LINE に「スタッフID」と送信して ID を取得し、次を実行してください:
     ${next_staff_cmd}
EOF
