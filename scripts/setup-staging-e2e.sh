#!/usr/bin/env bash
set -euo pipefail
set +x

readonly DEFAULT_REGION='asia-northeast1'
readonly DEFAULT_SECRET_LOCATION='asia-northeast1'
readonly DEFAULT_WORKER_SERVICE='refill-staging-smoke'
readonly DEFAULT_SECRET_NAME='e2e-auth-secret'
readonly DEFAULT_TENANT_ID='e2e-test-salon'
readonly DEFAULT_LIFF_ID='2000000000-E2eTestSalon'
readonly DEFAULT_STAFF_IDS='Ue2e_staff_1,Ue2e_staff_2'

readonly PROJECT_ID_REGEX='^[a-z][a-z0-9-]{4,29}$'
readonly REGION_REGEX='^[a-z0-9-]+$'
readonly SERVICE_NAME_REGEX='^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$'
readonly SECRET_NAME_REGEX='^[A-Za-z0-9_-]{1,255}$'
readonly EMAIL_REGEX='^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
readonly TENANT_ID_REGEX='^[a-z][a-z0-9-]{0,47}$'
readonly LIFF_ID_REGEX='^[0-9]{1,32}-[A-Za-z0-9]{1,64}$'
readonly STAFF_ID_REGEX='^[A-Za-z0-9_-]{1,128}$'
readonly MAX_STAFF_IDS=5

usage() {
  cat <<'EOF'
使い方:
  scripts/setup-staging-e2e.sh [オプション]
  scripts/setup-staging-e2e.sh --dry-run [オプション]
  scripts/setup-staging-e2e.sh --rotate [オプション]
  scripts/setup-staging-e2e.sh -h | --help

説明:
  staging 環境専用の E2E テスト店舗（既定: e2e-test-salon）と Secret Manager シークレット
  （既定: e2e-auth-secret）を冪等にセットアップし、公開サービスおよび非公開ワーカー双方の
  Cloud Run へ --update-secrets / --update-env-vars で安全に設定します。
  実 LINE チャネルアクセストークン（LINE_TENANT_ACCESS_TOKEN_*）は要求・設定しません。
  本番（prod）プロジェクト／サービス／APP_ENV=prod、および保護テナント（default, demo-salon）は
  --dry-run を含め一切実行せず拒否します。

オプション:
  --project <ID>             staging GCP プロジェクト ID（未指定時は環境変数または gcloud config から解決）
  --region <REGION>          Cloud Run リージョン（既定: GCP_REGION または asia-northeast1）
  --secret-location <LOC>    Secret Manager レプリカリージョン（既定: GCP_SECRET_LOCATION または asia-northeast1）
  --public-service <NAME>    公開 LIFF / API の Cloud Run サービス名（未指定時は STAGING_CLOUD_RUN_SERVICE）
  --worker-service <NAME>    非公開ワーカーの Cloud Run サービス名（既定: STAGING_WORKER_SERVICE または refill-staging-smoke）
  --public-sa <EMAIL>        公開サービス実行 SA（既定: PUBLIC_SERVICE_ACCOUNT または refill-runtime@<PROJECT>.iam.gserviceaccount.com）
  --worker-sa <EMAIL>        ワーカー実行 SA（既定: WORKER_SERVICE_ACCOUNT または refill-smoke-worker@<PROJECT>.iam.gserviceaccount.com）
  --secret-name <NAME>       Secret Manager シークレット名（既定: E2E_AUTH_SECRET_NAME または e2e-auth-secret）
  --tenant <ID>              設定対象の E2E テスト店舗 ID（既定: E2E_TENANT_ID または e2e-test-salon）
  --allowed-tenants <LIST>   E2E_ALLOWED_TENANTS へ設定するカンマ区切り店舗 ID（既定: E2E_ALLOWED_TENANTS または --tenant の値）
  --liff-id <LIFF_ID>        テスト店舗用ダミー LIFF ID（既定: E2E_TENANT_LIFF_ID または 2000000000-E2eTestSalon）
  --staff-ids <IDS>          テスト店舗用スタッフ ID（カンマ区切り、既定: E2E_TENANT_STAFF_USER_IDS または Ue2e_staff_1,Ue2e_staff_2）
  --rotate                   既存 Secret がある場合も新しい 32 バイト乱数（64 文字 hex）バージョンを追加する
  --dry-run                  変更系 gcloud コマンドを実行せず、予定コマンドを安全に表示して終了 0
  -h, --help                 このヘルプを表示

環境変数:
  STAGING_GCP_PROJECT_ID / GCP_PROJECT_ID  staging GCP プロジェクト ID
  STAGING_CLOUD_RUN_SERVICE                公開 LIFF / API の Cloud Run サービス名
  STAGING_WORKER_SERVICE                   非公開ワーカーの Cloud Run サービス名（既定: refill-staging-smoke）
  PUBLIC_SERVICE_ACCOUNT                   公開サービス実行 SA（任意）
  WORKER_SERVICE_ACCOUNT                   ワーカー実行 SA（任意）
  GCP_REGION                               Cloud Run リージョン（既定: asia-northeast1）
  GCP_SECRET_LOCATION                      Secret Manager レプリカリージョン（既定: asia-northeast1）
  E2E_ALLOWED_TENANTS                      E2E 許可テナント一覧（既定: e2e-test-salon。default / demo-salon は禁止）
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

assert_not_prod_value() {
  local label=$1
  local value=$2
  [[ -n "$value" ]] || return 0
  local lower
  lower=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')
  if [[ "$lower" == *prod* ]]; then
    die "誤爆防止: staging 専用スクリプトのため prod を含む ${label} は指定できません。"
  fi
}

assert_not_protected_tenant() {
  local label=$1
  local tenant_raw=$2
  local lower
  lower=$(printf '%s' "$tenant_raw" | tr '[:upper:]' '[:lower:]')
  if [[ "$lower" == 'default' || "$lower" == 'demo-salon' ]]; then
    die "誤爆防止: 保護テナント (${tenant_raw}) は ${label} に指定できません。"
  fi
}

DRY_RUN=0
ROTATE=0
CLI_PROJECT=''
CLI_REGION=''
CLI_SECRET_LOCATION=''
CLI_PUBLIC_SERVICE=''
CLI_WORKER_SERVICE=''
CLI_PUBLIC_SA=''
CLI_WORKER_SA=''
CLI_SECRET_NAME=''
CLI_TENANT=''
CLI_ALLOWED_TENANTS=''
HAS_CLI_ALLOWED_TENANTS=0
CLI_LIFF_ID=''
CLI_STAFF_IDS=''

while (( $# > 0 )); do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --rotate)
      ROTATE=1
      shift
      ;;
    --secret|--secret=*|--auth-secret|--auth-secret=*|--token|--token=*|--access-token|--access-token=*|-s|-t)
      die 'シークレット値やトークンはコマンド引数で指定できません。スクリプトが安全な乱数を生成し stdin 経由で Secret Manager へ登録します。'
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
    --secret-location)
      (( $# >= 2 )) || die '--secret-location には Secret Manager のロケーションを指定してください。'
      CLI_SECRET_LOCATION=$2
      shift 2
      ;;
    --secret-location=*)
      CLI_SECRET_LOCATION=${1#--secret-location=}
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
    --public-sa)
      (( $# >= 2 )) || die '--public-sa には公開サービス実行 SA を指定してください。'
      CLI_PUBLIC_SA=$2
      shift 2
      ;;
    --public-sa=*)
      CLI_PUBLIC_SA=${1#--public-sa=}
      shift
      ;;
    --worker-sa)
      (( $# >= 2 )) || die '--worker-sa にはワーカー実行 SA を指定してください。'
      CLI_WORKER_SA=$2
      shift 2
      ;;
    --worker-sa=*)
      CLI_WORKER_SA=${1#--worker-sa=}
      shift
      ;;
    --secret-name)
      (( $# >= 2 )) || die '--secret-name には Secret Manager のシークレット名を指定してください。'
      CLI_SECRET_NAME=$2
      shift 2
      ;;
    --secret-name=*)
      CLI_SECRET_NAME=${1#--secret-name=}
      shift
      ;;
    --tenant)
      (( $# >= 2 )) || die '--tenant には E2E テスト店舗 ID を指定してください。'
      CLI_TENANT=$2
      shift 2
      ;;
    --tenant=*)
      CLI_TENANT=${1#--tenant=}
      shift
      ;;
    --allowed-tenants)
      (( $# >= 2 )) || die '--allowed-tenants には許可テナント一覧を指定してください。'
      CLI_ALLOWED_TENANTS=$2
      HAS_CLI_ALLOWED_TENANTS=1
      shift 2
      ;;
    --allowed-tenants=*)
      CLI_ALLOWED_TENANTS=${1#--allowed-tenants=}
      HAS_CLI_ALLOWED_TENANTS=1
      shift
      ;;
    --liff-id)
      (( $# >= 2 )) || die '--liff-id には LIFF ID を指定してください。'
      CLI_LIFF_ID=$2
      shift 2
      ;;
    --liff-id=*)
      CLI_LIFF_ID=${1#--liff-id=}
      shift
      ;;
    --staff-ids)
      (( $# >= 2 )) || die '--staff-ids にはスタッフ ID を指定してください。'
      CLI_STAFF_IDS=$2
      shift 2
      ;;
    --staff-ids=*)
      CLI_STAFF_IDS=${1#--staff-ids=}
      shift
      ;;
    -*)
      die "不明なオプションです: $1（--help で使い方を確認してください）"
      ;;
    *)
      die "不正な位置引数です: $1（--help で使い方を確認してください）"
      ;;
  esac
done

generated_secret=''
describe_stderr_file=''
cleanup() {
  unset generated_secret
  if [[ -n "${describe_stderr_file:-}" ]]; then
    rm -f "$describe_stderr_file"
  fi
}
trap cleanup EXIT

# 1. Fail-fast APP_ENV=prod guard before any gcloud invocation (including --dry-run).
if [[ -n "${APP_ENV:-}" ]]; then
  app_env_norm=$(printf '%s' "$(trim "$APP_ENV")" | tr '[:upper:]' '[:lower:]')
  if [[ "$app_env_norm" == 'prod' || "$app_env_norm" == 'production' || "$app_env_norm" == *prod* ]]; then
    die "誤爆防止: APP_ENV=${APP_ENV} では staging E2E セットアップを実行できません。"
  fi
fi

# 2. Resolve GCP project ID (CLI > STAGING_GCP_PROJECT_ID > GCP_PROJECT_ID > gcloud config).
if [[ -n "$CLI_PROJECT" ]]; then
  GCP_PROJECT_ID="$CLI_PROJECT"
elif [[ -n "${STAGING_GCP_PROJECT_ID:-}" ]]; then
  GCP_PROJECT_ID="$STAGING_GCP_PROJECT_ID"
elif [[ -n "${PROD_GCP_PROJECT_ID:-}" ]]; then
  die '誤爆防止: PROD_GCP_PROJECT_ID が設定されています。staging 実行時は STAGING_GCP_PROJECT_ID または --project を明示指定してください。'
elif [[ -n "${GCP_PROJECT_ID:-}" ]]; then
  GCP_PROJECT_ID="$GCP_PROJECT_ID"
else
  GCP_PROJECT_ID=$(gcloud config get-value project --quiet </dev/null 2>/dev/null || true)
  if [[ "$GCP_PROJECT_ID" == '(unset)' ]]; then
    GCP_PROJECT_ID=''
  fi
fi
GCP_PROJECT_ID=$(trim "$GCP_PROJECT_ID")

PUBLIC_SERVICE=$(trim "${CLI_PUBLIC_SERVICE:-${STAGING_CLOUD_RUN_SERVICE:-${PUBLIC_CLOUD_RUN_SERVICE:-}}}")
WORKER_SERVICE=$(trim "${CLI_WORKER_SERVICE:-${STAGING_WORKER_SERVICE:-${WORKER_CLOUD_RUN_SERVICE:-$DEFAULT_WORKER_SERVICE}}}")
GCP_REGION=$(trim "${CLI_REGION:-${GCP_REGION:-$DEFAULT_REGION}}")
GCP_SECRET_LOCATION=$(trim "${CLI_SECRET_LOCATION:-${GCP_SECRET_LOCATION:-$DEFAULT_SECRET_LOCATION}}")
SECRET_NAME=$(trim "${CLI_SECRET_NAME:-${E2E_AUTH_SECRET_NAME:-$DEFAULT_SECRET_NAME}}")

# 3. Strict prod-name rejection BEFORE any format check or mutating gcloud call (even in --dry-run).
assert_not_prod_value 'GCP プロジェクト ID' "$GCP_PROJECT_ID"
assert_not_prod_value '公開サービス名' "$PUBLIC_SERVICE"
assert_not_prod_value '非公開ワーカーサービス名' "$WORKER_SERVICE"
assert_not_prod_value 'シークレット名' "$SECRET_NAME"

[[ -n "$GCP_PROJECT_ID" ]] || die 'GCP プロジェクト ID が未指定です（--project、STAGING_GCP_PROJECT_ID、GCP_PROJECT_ID、または gcloud config を設定してください）。'
[[ -n "$PUBLIC_SERVICE" ]] || die '公開サービス名が未指定です（--public-service または環境変数 STAGING_CLOUD_RUN_SERVICE を設定してください）。'
[[ -n "$WORKER_SERVICE" ]] || die '非公開ワーカーサービス名が未指定です（--worker-service または環境変数 STAGING_WORKER_SERVICE を設定してください）。'

if [[ "$PUBLIC_SERVICE" == "$WORKER_SERVICE" ]]; then
  die '誤爆防止: 公開サービス名と非公開ワーカーサービス名に同じ値は指定できません。'
fi

[[ "$GCP_PROJECT_ID" =~ $PROJECT_ID_REGEX ]] || die "GCP プロジェクト ID の形式が不正です: ${GCP_PROJECT_ID}"
[[ "$GCP_REGION" =~ $REGION_REGEX ]] || die "リージョンの形式が不正です: ${GCP_REGION}"
[[ "$GCP_SECRET_LOCATION" =~ $REGION_REGEX ]] || die "Secret Manager ロケーションの形式が不正です: ${GCP_SECRET_LOCATION}"
[[ "$PUBLIC_SERVICE" =~ $SERVICE_NAME_REGEX ]] || die "公開サービス名の形式が不正です: ${PUBLIC_SERVICE}"
[[ "$WORKER_SERVICE" =~ $SERVICE_NAME_REGEX ]] || die "非公開ワーカーサービス名の形式が不正です: ${WORKER_SERVICE}"
[[ "$SECRET_NAME" =~ $SECRET_NAME_REGEX ]] || die "シークレット名の形式が不正です: ${SECRET_NAME}"

PUBLIC_SA=$(trim "${CLI_PUBLIC_SA:-${PUBLIC_SERVICE_ACCOUNT:-refill-runtime@${GCP_PROJECT_ID}.iam.gserviceaccount.com}}")
WORKER_SA=$(trim "${CLI_WORKER_SA:-${WORKER_SERVICE_ACCOUNT:-refill-smoke-worker@${GCP_PROJECT_ID}.iam.gserviceaccount.com}}")
assert_not_prod_value '公開サービス実行 SA' "$PUBLIC_SA"
assert_not_prod_value 'ワーカー実行 SA' "$WORKER_SA"
[[ "$PUBLIC_SA" =~ $EMAIL_REGEX ]] || die "公開サービス実行 SA の形式が不正です: ${PUBLIC_SA}"
[[ "$WORKER_SA" =~ $EMAIL_REGEX ]] || die "ワーカー実行 SA の形式が不正です: ${WORKER_SA}"

# 4. Validate tenant ID, E2E_ALLOWED_TENANTS (forbidding default / demo-salon), LIFF ID, and staff IDs.
TENANT_ID=$(trim "${CLI_TENANT:-${E2E_TENANT_ID:-$DEFAULT_TENANT_ID}}")
[[ -n "$TENANT_ID" ]] || die 'E2E テスト店舗 ID が空です。'
assert_not_protected_tenant 'テスト店舗 ID' "$TENANT_ID"
[[ "$TENANT_ID" =~ $TENANT_ID_REGEX ]] || die "テスト店舗 ID の形式が不正です: ${TENANT_ID}"

if (( HAS_CLI_ALLOWED_TENANTS == 1 )); then
  ALLOWED_TENANTS_RAW="$CLI_ALLOWED_TENANTS"
elif [[ "${E2E_ALLOWED_TENANTS+x}" == 'x' ]]; then
  ALLOWED_TENANTS_RAW="$E2E_ALLOWED_TENANTS"
else
  ALLOWED_TENANTS_RAW="$TENANT_ID"
fi

trimmed_allowed=$(trim "$ALLOWED_TENANTS_RAW")
if [[ -z "$trimmed_allowed" || "$trimmed_allowed" == ,* || "$trimmed_allowed" == *, ]]; then
  die 'E2E_ALLOWED_TENANTS には空でない有効なテスト店舗 ID を指定してください。'
fi
IFS=',' read -r -a raw_allowed_entries <<< "$trimmed_allowed"
declare -a unique_allowed_tenants=()
tenant_in_allowed=0
for entry in "${raw_allowed_entries[@]}"; do
  trimmed_entry=$(trim "$entry")
  if [[ -z "$trimmed_entry" ]]; then
    die 'E2E_ALLOWED_TENANTS に空の項目が含まれています。'
  fi
  assert_not_protected_tenant 'E2E_ALLOWED_TENANTS' "$trimmed_entry"
  if [[ ! "$trimmed_entry" =~ $TENANT_ID_REGEX ]]; then
    die "E2E_ALLOWED_TENANTS に不正な店舗 ID が含まれています: ${trimmed_entry}"
  fi
  if [[ "$trimmed_entry" == "$TENANT_ID" ]]; then
    tenant_in_allowed=1
  fi
  duplicate=0
  for existing in "${unique_allowed_tenants[@]+"${unique_allowed_tenants[@]}"}"; do
    if [[ "$existing" == "$trimmed_entry" ]]; then
      duplicate=1
      break
    fi
  done
  if (( duplicate == 0 )); then
    unique_allowed_tenants+=("$trimmed_entry")
  fi
done
if (( ${#unique_allowed_tenants[@]} == 0 )); then
  die 'E2E_ALLOWED_TENANTS には 1 つ以上のテスト店舗 ID が必要です。'
fi
if (( tenant_in_allowed == 0 )); then
  die "対象テスト店舗 (${TENANT_ID}) が E2E_ALLOWED_TENANTS に含まれていません。"
fi
old_ifs=$IFS
IFS=','
NORMALIZED_ALLOWED_TENANTS="${unique_allowed_tenants[*]}"
IFS=$old_ifs
unset trimmed_allowed raw_allowed_entries unique_allowed_tenants entry trimmed_entry duplicate existing tenant_in_allowed old_ifs

LIFF_ID=$(trim "${CLI_LIFF_ID:-${E2E_TENANT_LIFF_ID:-$DEFAULT_LIFF_ID}}")
[[ "$LIFF_ID" =~ $LIFF_ID_REGEX ]] || die "LIFF ID の形式が不正です（数字-英数字）: ${LIFF_ID}"

STAFF_IDS_RAW="${CLI_STAFF_IDS:-${E2E_TENANT_STAFF_USER_IDS:-$DEFAULT_STAFF_IDS}}"
trimmed_staff=$(trim "$STAFF_IDS_RAW")
if [[ -z "$trimmed_staff" || "$trimmed_staff" == ,* || "$trimmed_staff" == *, ]]; then
  die '--staff-ids には 1 名以上のスタッフ ID をカンマ区切りで指定してください。'
fi
IFS=',' read -r -a raw_staff_entries <<< "$trimmed_staff"
if (( ${#raw_staff_entries[@]} > MAX_STAFF_IDS )); then
  die "--staff-ids は最大 ${MAX_STAFF_IDS} 名まで指定できます。"
fi
declare -a unique_staff_ids=()
for entry in "${raw_staff_entries[@]}"; do
  trimmed_entry=$(trim "$entry")
  if [[ -z "$trimmed_entry" ]]; then
    die '--staff-ids に空の項目が含まれています。'
  fi
  if [[ ! "$trimmed_entry" =~ $STAFF_ID_REGEX ]]; then
    die "--staff-ids に不正な形式のユーザー ID が含まれています: ${trimmed_entry}"
  fi
  duplicate=0
  for existing in "${unique_staff_ids[@]+"${unique_staff_ids[@]}"}"; do
    if [[ "$existing" == "$trimmed_entry" ]]; then
      duplicate=1
      break
    fi
  done
  if (( duplicate == 0 )); then
    unique_staff_ids+=("$trimmed_entry")
  fi
done
old_ifs=$IFS
IFS=','
NORMALIZED_STAFF_IDS="${unique_staff_ids[*]}"
IFS=$old_ifs
unset trimmed_staff raw_staff_entries unique_staff_ids entry trimmed_entry duplicate existing old_ifs

TENANT_UPPER=$(printf '%s' "$TENANT_ID" | tr '[:lower:]-' '[:upper:]_')
LIFF_ID_ENV_VAR="LINE_TENANT_LIFF_ID_${TENANT_UPPER}"
STAFF_ENV_VAR="LINE_TENANT_STAFF_USER_IDS_${TENANT_UPPER}"

# Use '@' as custom gcloud --update-env-vars delimiter so commas inside staff IDs / allowed tenants stay intact.
ENV_VARS_ARG="^@^E2E_ALLOWED_TENANTS=${NORMALIZED_ALLOWED_TENANTS}@${LIFF_ID_ENV_VAR}=${LIFF_ID}@${STAFF_ENV_VAR}=${NORMALIZED_STAFF_IDS}"
SECRETS_ARG="E2E_AUTH_SECRET=${SECRET_NAME}:latest"

generate_e2e_secret() {
  local value
  if command -v openssl >/dev/null 2>&1; then
    value=$(openssl rand -hex 32)
  elif command -v node >/dev/null 2>&1; then
    value=$(node --input-type=module -e "import { randomBytes } from 'node:crypto'; process.stdout.write(randomBytes(32).toString('hex'));")
  else
    die 'E2E 認証シークレットの生成に必要な openssl または node が見つかりません。'
  fi
  value=$(trim "$value")
  if (( ${#value} < 32 )) || [[ "$value" =~ [[:space:][:cntrl:]\"\\] ]]; then
    die '生成された E2E 認証シークレットの形式が不正です（32 文字以上の安全な文字列が必要）。'
  fi
  printf '%s' "$value"
}

if (( DRY_RUN == 1 )); then
  cat <<EOF
[DRY-RUN] 変更系 gcloud コマンドは実行しません（シークレット値はマスク表示）。
  GCP プロジェクト:       ${GCP_PROJECT_ID}
  リージョン:             ${GCP_REGION}
  Secret ロケーション:    ${GCP_SECRET_LOCATION}
  Secret 名:              ${SECRET_NAME}
  ローテーション指定:     $( (( ROTATE == 1 )) && echo 'yes (--rotate)' || echo 'no (既存 Secret は維持)' )
  公開サービス:           ${PUBLIC_SERVICE} (SA: ${PUBLIC_SA})
  非公開ワーカー:         ${WORKER_SERVICE} (SA: ${WORKER_SA})
  E2E 許可テナント:       ${NORMALIZED_ALLOWED_TENANTS}
  LIFF ID 環境変数:       ${LIFF_ID_ENV_VAR}=${LIFF_ID}
  スタッフ ID 環境変数:   ${STAFF_ENV_VAR}=${NORMALIZED_STAFF_IDS}

実行予定コマンド:
  # 1. Secret Manager 作成（未存在時のみ）
  gcloud secrets create ${SECRET_NAME} --project=${GCP_PROJECT_ID} --replication-policy=user-managed --locations=${GCP_SECRET_LOCATION} --quiet

  # 2. ランダムシークレット登録（初回作成時または --rotate 指定時のみ、stdin 経由）
  printf '%s' '<REDACTED_64_HEX_CHARS>' | gcloud secrets versions add ${SECRET_NAME} --project=${GCP_PROJECT_ID} --data-file=- --quiet

  # 3. Secret Manager アクセス権付与
  gcloud secrets add-iam-policy-binding ${SECRET_NAME} --project=${GCP_PROJECT_ID} --member=serviceAccount:${PUBLIC_SA} --role=roles/secretmanager.secretAccessor --quiet
EOF
  if [[ "$WORKER_SA" != "$PUBLIC_SA" ]]; then
    printf '  gcloud secrets add-iam-policy-binding %s --project=%s --member=serviceAccount:%s --role=roles/secretmanager.secretAccessor --quiet\n' \
      "$SECRET_NAME" "$GCP_PROJECT_ID" "$WORKER_SA"
  fi
  cat <<EOF

  # 4. Cloud Run（公開サービス・非公開ワーカー双方）へ安全に追記更新
  gcloud run services update ${PUBLIC_SERVICE} --project=${GCP_PROJECT_ID} --region=${GCP_REGION} --update-secrets=${SECRETS_ARG} --update-env-vars=${ENV_VARS_ARG} --quiet
  gcloud run services update ${WORKER_SERVICE} --project=${GCP_PROJECT_ID} --region=${GCP_REGION} --update-secrets=${SECRETS_ARG} --update-env-vars=${ENV_VARS_ARG} --quiet
EOF
  exit 0
fi

PROJECT_NUMBER=''
resolve_project_number() {
  if [[ -n "$PROJECT_NUMBER" ]]; then
    return 0
  fi
  local num_rc=0
  local resolved=''
  resolved=$(gcloud projects describe "$GCP_PROJECT_ID" --format='value(projectNumber)' </dev/null 2>/dev/null) || num_rc=$?
  resolved=$(trim "$resolved")
  if (( num_rc == 0 )) && [[ "$resolved" =~ ^[0-9]+$ ]]; then
    PROJECT_NUMBER="$resolved"
    return 0
  fi
  return 1
}

is_target_secret_not_found() {
  local stderr_file=$1
  local line primary_line='' captured_proj captured_secret
  local tail_re='(\.?|\.[[:space:]]+This command is authenticated[[:space:]].*)$'
  local full_re='^(ERROR:[[:space:]]+\(gcloud\.secrets\.describe\)[[:space:]]+)?NOT_FOUND:[[:space:]]+Secret[[:space:]]+\[projects/([^/]+)/secrets/([^]]+)\][[:space:]]+(was[[:space:]]+)?not[[:space:]]+found'"${tail_re}"
  local short_re='^(ERROR:[[:space:]]+\(gcloud\.secrets\.describe\)[[:space:]]+)?NOT_FOUND:[[:space:]]+Secret[[:space:]]+\[([^]/]+)\][[:space:]]+(was[[:space:]]+)?not[[:space:]]+found'"${tail_re}"

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ -z "$(trim "$line")" || "$line" == WARNING:* ]]; then
      continue
    fi
    primary_line="$line"
    break
  done < "$stderr_file"

  [[ -n "$primary_line" ]] || return 1

  if [[ "$primary_line" =~ $full_re ]]; then
    captured_proj="${BASH_REMATCH[2]}"
    captured_secret="${BASH_REMATCH[3]}"
    if [[ "$captured_secret" == "$SECRET_NAME" ]]; then
      if [[ "$captured_proj" == "$GCP_PROJECT_ID" ]]; then
        return 0
      fi
      if [[ "$captured_proj" =~ ^[0-9]+$ ]] && resolve_project_number && [[ "$captured_proj" == "$PROJECT_NUMBER" ]]; then
        return 0
      fi
    fi
  elif [[ "$primary_line" =~ $short_re ]]; then
    captured_secret="${BASH_REMATCH[2]}"
    if [[ "$captured_secret" == "$SECRET_NAME" ]]; then
      return 0
    fi
  fi
  return 1
}

# 5. Idempotent Secret Manager setup (create only on target-secret NOT_FOUND; propagate all other describe errors immediately).
describe_stderr_file=$(mktemp)
secret_exists=0
describe_rc=0
gcloud secrets describe "$SECRET_NAME" --project="$GCP_PROJECT_ID" </dev/null >/dev/null 2>"$describe_stderr_file" || describe_rc=$?
if (( describe_rc == 0 )); then
  secret_exists=1
else
  if is_target_secret_not_found "$describe_stderr_file"; then
    secret_exists=0
  else
    if [[ -s "$describe_stderr_file" ]]; then
      cat "$describe_stderr_file" >&2
    fi
    printf 'エラー: Secret Manager (%s) の存在確認 (gcloud secrets describe) に失敗しました（終了コード: %s）。元のエラーを保持して中断します。\n' "$SECRET_NAME" "$describe_rc" >&2
    exit "$describe_rc"
  fi
fi
rm -f "$describe_stderr_file"
describe_stderr_file=''

secret_action=''
if (( secret_exists == 0 )); then
  gcloud secrets create "$SECRET_NAME" \
    --project="$GCP_PROJECT_ID" \
    --replication-policy=user-managed \
    --locations="$GCP_SECRET_LOCATION" \
    --quiet </dev/null >/dev/null
  generated_secret=$(generate_e2e_secret)
  printf '%s' "$generated_secret" | gcloud secrets versions add "$SECRET_NAME" \
    --project="$GCP_PROJECT_ID" \
    --data-file=- \
    --quiet >/dev/null
  unset generated_secret
  secret_action='新規作成し、32 バイト乱数（64 文字 hex）バージョンを登録しました'
else
  list_rc=0
  versions_output=$(gcloud secrets versions list "$SECRET_NAME" \
    --project="$GCP_PROJECT_ID" \
    --format='value(name,state)' </dev/null) || list_rc=$?
  if (( list_rc != 0 )); then
    die "Secret Manager (${SECRET_NAME}) の既存バージョン一覧の取得に失敗しました（終了コード: ${list_rc}）。シークレットの誤ローテーションを防ぐため中断します。"
  fi

  latest_ver_num=0
  latest_ver_state=''
  while IFS= read -r line; do
    line=$(trim "$line")
    [[ -n "$line" ]] || continue
    read -r ver_name ver_state _ <<< "$line"
    ver_num="${ver_name##*/}"
    ver_state=$(printf '%s' "$ver_state" | tr '[:lower:]' '[:upper:]')
    if [[ ! "$ver_num" =~ ^[1-9][0-9]*$ || -z "$ver_state" ]]; then
      die "Secret Manager (${SECRET_NAME}) のバージョン一覧の形式を解釈できませんでした: ${line}"
    fi
    if (( ver_num > latest_ver_num )); then
      latest_ver_num=$ver_num
      latest_ver_state=$ver_state
    fi
  done <<< "$versions_output"

  if (( ROTATE == 1 )); then
    generated_secret=$(generate_e2e_secret)
    printf '%s' "$generated_secret" | gcloud secrets versions add "$SECRET_NAME" \
      --project="$GCP_PROJECT_ID" \
      --data-file=- \
      --quiet >/dev/null
    unset generated_secret
    secret_action='既存 Secret に新しい 32 バイト乱数（64 文字 hex）バージョンを追加しました（--rotate）'
  elif (( latest_ver_num == 0 )); then
    generated_secret=$(generate_e2e_secret)
    printf '%s' "$generated_secret" | gcloud secrets versions add "$SECRET_NAME" \
      --project="$GCP_PROJECT_ID" \
      --data-file=- \
      --quiet >/dev/null
    unset generated_secret
    secret_action='既存 Secret にバージョンが無かったため、32 バイト乱数（64 文字 hex）バージョンを登録しました'
  elif [[ "$latest_ver_state" != 'ENABLED' ]]; then
    die "Secret Manager (${SECRET_NAME}) の最新バージョン (v${latest_ver_num}) が ${latest_ver_state} です（ENABLED ではありません）。Cloud Run の :latest 参照で起動失敗するのを防ぐため変更を行わず中断しました。最新バージョンを再有効化するか、--rotate を付けて再実行してください。"
  else
    secret_action="既存 Secret を維持しました（最新バージョン v${latest_ver_num} は ENABLED。更新時は --rotate を指定）"
  fi
fi

# 6. Grant roles/secretmanager.secretAccessor to public and worker runtime service accounts.
gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
  --project="$GCP_PROJECT_ID" \
  --member="serviceAccount:${PUBLIC_SA}" \
  --role='roles/secretmanager.secretAccessor' \
  --quiet </dev/null >/dev/null

if [[ "$WORKER_SA" != "$PUBLIC_SA" ]]; then
  gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
    --project="$GCP_PROJECT_ID" \
    --member="serviceAccount:${WORKER_SA}" \
    --role='roles/secretmanager.secretAccessor' \
    --quiet </dev/null >/dev/null
fi

# 7. Safely update both public and worker Cloud Run services using --update-secrets / --update-env-vars only.
gcloud run services update "$PUBLIC_SERVICE" \
  --project="$GCP_PROJECT_ID" \
  --region="$GCP_REGION" \
  --update-secrets="$SECRETS_ARG" \
  --update-env-vars="$ENV_VARS_ARG" \
  --quiet </dev/null >/dev/null

gcloud run services update "$WORKER_SERVICE" \
  --project="$GCP_PROJECT_ID" \
  --region="$GCP_REGION" \
  --update-secrets="$SECRETS_ARG" \
  --update-env-vars="$ENV_VARS_ARG" \
  --quiet </dev/null >/dev/null

cat <<EOF
staging E2E 環境のセットアップが完了しました。
  GCP プロジェクト:       ${GCP_PROJECT_ID}
  リージョン:             ${GCP_REGION}
  Secret Manager:         ${SECRET_NAME}（${secret_action}）
  Secret アクセス SA:     ${PUBLIC_SA}, ${WORKER_SA}
  公開サービス:           ${PUBLIC_SERVICE}（E2E_AUTH_SECRET -> ${SECRET_NAME}:latest）
  非公開ワーカー:         ${WORKER_SERVICE}（E2E_AUTH_SECRET -> ${SECRET_NAME}:latest）
  E2E 許可テナント:       E2E_ALLOWED_TENANTS=${NORMALIZED_ALLOWED_TENANTS}
  LIFF ID 環境変数:       ${LIFF_ID_ENV_VAR}=${LIFF_ID}
  スタッフ ID 環境変数:   ${STAFF_ENV_VAR}=${NORMALIZED_STAFF_IDS}
  LINE アクセストークン:  設定不要（Push キャプチャで動作）

次の手順（GitHub Actions の staging Environment へ E2E_AUTH_SECRET を同期する場合）:
  gcloud secrets versions access latest --secret=${SECRET_NAME} --project=${GCP_PROJECT_ID} \\
    | gh secret set E2E_AUTH_SECRET --env staging
EOF
