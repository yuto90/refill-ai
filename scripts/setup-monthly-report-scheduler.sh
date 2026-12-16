#!/usr/bin/env bash
set -euo pipefail
set +x

readonly DEFAULT_REGION='asia-northeast1'
readonly DEFAULT_STAGING_WORKER_SERVICE='refill-staging-smoke'
readonly DEFAULT_PROD_WORKER_SERVICE='refill-line-worker'
readonly DEFAULT_STAGING_JOB_NAME='refill-staging-monthly-report'
readonly DEFAULT_PROD_JOB_NAME='refill-prod-monthly-report'
readonly SCHEDULE_CRON='0 9 1 * *'
readonly SCHEDULE_TIME_ZONE='Asia/Tokyo'
readonly MAX_RETRY_ATTEMPTS='3'
readonly MIN_BACKOFF='30s'
readonly MAX_BACKOFF='300s'
readonly ATTEMPT_DEADLINE='180s'

readonly PROJECT_ID_REGEX='^[a-z][a-z0-9-]{4,29}$'
readonly REGION_REGEX='^[a-z0-9-]+$'
readonly SERVICE_NAME_REGEX='^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$'
readonly JOB_NAME_REGEX='^[A-Za-z0-9_-]{1,500}$'
readonly EMAIL_REGEX='^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
readonly HTTPS_ORIGIN_REGEX='^https://[^/[:space:]]+$'

usage() {
  cat <<'EOF'
使い方:
  scripts/setup-monthly-report-scheduler.sh <staging|prod> [オプション]
  scripts/setup-monthly-report-scheduler.sh --env <staging|prod> [オプション]
  scripts/setup-monthly-report-scheduler.sh -h | --help

説明:
  毎月 1 日 09:00（0 9 1 * * / Asia/Tokyo）に非公開ワーカーの POST /internal/monthly-report を
  OIDC 認証付きで呼び出す Cloud Scheduler ジョブを作成または更新します（冪等実行）。
  あわせて、OIDC 用サービスアカウントに対象非公開ワーカーサービス単位の roles/run.invoker を付与します。

オプション:
  --env <staging|prod>      対象環境（位置引数 staging|prod でも指定可。省略不可）
  --project <ID>            GCP プロジェクト ID（未指定時は環境変数から解決）
  --region <REGION>         Cloud Run ワーカーのリージョン（既定: GCP_REGION または asia-northeast1）
  --location <LOCATION>     Cloud Scheduler のロケーション（既定: --region と同じ）
  --worker-service <NAME>   非公開ワーカーの Cloud Run サービス名
                              staging 既定: STAGING_WORKER_SERVICE または refill-staging-smoke
                              prod 既定:    PROD_WORKER_SERVICE または refill-line-worker
  --worker-url <URL>        非公開ワーカーのベース URL（未指定時は LINE_WORKER_URL または gcloud から取得）
  --service-account <EMAIL> OIDC 認証に使うサービスアカウント
                              staging 既定: LINE_TASK_SERVICE_ACCOUNT または refill-smoke-dispatch@<PROJECT>.iam.gserviceaccount.com
                              prod 既定:    LINE_TASK_SERVICE_ACCOUNT または refill-line-dispatch@<PROJECT>.iam.gserviceaccount.com
  --job-name <NAME>         Cloud Scheduler ジョブ名
                              staging 既定: refill-staging-monthly-report
                              prod 既定:    refill-prod-monthly-report
  -h, --help                このヘルプを表示

環境変数（staging）:
  STAGING_GCP_PROJECT_ID / GCP_PROJECT_ID  GCP プロジェクト ID
  STAGING_WORKER_SERVICE                   非公開ワーカーサービス名（任意）
  LINE_WORKER_URL                          非公開ワーカー URL（任意）
  LINE_TASK_SERVICE_ACCOUNT                OIDC 用サービスアカウント（任意）

環境変数（prod）:
  PROD_GCP_PROJECT_ID / GCP_PROJECT_ID     本番 GCP プロジェクト ID
  PROD_WORKER_SERVICE                      本番非公開ワーカーサービス名（任意）
  LINE_WORKER_URL                          本番非公開ワーカー URL（任意）
  LINE_TASK_SERVICE_ACCOUNT                本番 OIDC 用サービスアカウント（任意）

注意:
  Cloud Scheduler は請求先アカウントあたり月 3 ジョブまで無料です。
  staging（1 本）＋ prod（1 本）で計 2 本に収まるよう、事前にジョブ本数を確認してください。
EOF
}

die() {
  printf 'エラー: %s\n' "$1" >&2
  exit 1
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
      die "誤爆防止: staging モードでは本番用の名称を含む ${label} を指定できません。"
    fi
  else
    if [[ "$lower" =~ (^|[-_./:])(staging|stg|smoke)($|[-_./:]) ]]; then
      die "誤爆防止: prod モードでは staging/smoke 用の名称を含む ${label} を指定できません。"
    fi
  fi
}

TARGET_ENV=''
CLI_PROJECT=''
CLI_REGION=''
CLI_LOCATION=''
CLI_WORKER_SERVICE=''
CLI_WORKER_URL=''
CLI_SERVICE_ACCOUNT=''
CLI_JOB_NAME=''

while (( $# > 0 )); do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --env)
      (( $# >= 2 )) || die '--env には staging または prod を指定してください。'
      if [[ -n "$TARGET_ENV" && "$TARGET_ENV" != "$2" ]]; then
        die "対象環境が重複指定されています（${TARGET_ENV} と $2）。"
      fi
      TARGET_ENV=$2
      shift 2
      ;;
    --env=*)
      val=${1#--env=}
      if [[ -n "$TARGET_ENV" && "$TARGET_ENV" != "$val" ]]; then
        die "対象環境が重複指定されています（${TARGET_ENV} と ${val}）。"
      fi
      TARGET_ENV=$val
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
    --location)
      (( $# >= 2 )) || die '--location には Scheduler ロケーションを指定してください。'
      CLI_LOCATION=$2
      shift 2
      ;;
    --location=*)
      CLI_LOCATION=${1#--location=}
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
    --worker-url)
      (( $# >= 2 )) || die '--worker-url には非公開ワーカーの URL を指定してください。'
      CLI_WORKER_URL=$2
      shift 2
      ;;
    --worker-url=*)
      CLI_WORKER_URL=${1#--worker-url=}
      shift
      ;;
    --service-account)
      (( $# >= 2 )) || die '--service-account には OIDC 用サービスアカウントを指定してください。'
      CLI_SERVICE_ACCOUNT=$2
      shift 2
      ;;
    --service-account=*)
      CLI_SERVICE_ACCOUNT=${1#--service-account=}
      shift
      ;;
    --job-name)
      (( $# >= 2 )) || die '--job-name には Cloud Scheduler ジョブ名を指定してください。'
      CLI_JOB_NAME=$2
      shift 2
      ;;
    --job-name=*)
      CLI_JOB_NAME=${1#--job-name=}
      shift
      ;;
    -*)
      die "不明なオプションです: $1（--help で使い方を確認してください）"
      ;;
    staging|prod)
      if [[ -n "$TARGET_ENV" && "$TARGET_ENV" != "$1" ]]; then
        die "対象環境が重複指定されています（${TARGET_ENV} と $1）。"
      fi
      TARGET_ENV=$1
      shift
      ;;
    *)
      die "不正な引数です: $1（対象環境には staging または prod を指定してください）"
      ;;
  esac
done

if [[ "$TARGET_ENV" != 'staging' && "$TARGET_ENV" != 'prod' ]]; then
  die '対象環境（staging または prod）を指定してください。例: scripts/setup-monthly-report-scheduler.sh staging'
fi

if [[ "$TARGET_ENV" == 'staging' ]]; then
  if [[ -n "$CLI_PROJECT" ]]; then
    PROJECT_ID="$CLI_PROJECT"
  elif [[ -n "${STAGING_GCP_PROJECT_ID:-}" ]]; then
    PROJECT_ID="$STAGING_GCP_PROJECT_ID"
  elif [[ -n "${PROD_GCP_PROJECT_ID:-}" ]]; then
    die '誤爆防止: PROD_GCP_PROJECT_ID が設定されています。staging 実行時は STAGING_GCP_PROJECT_ID または --project を明示指定してください。'
  else
    PROJECT_ID="${GCP_PROJECT_ID:-}"
  fi
  WORKER_SERVICE="${CLI_WORKER_SERVICE:-${STAGING_WORKER_SERVICE:-$DEFAULT_STAGING_WORKER_SERVICE}}"
  JOB_NAME="${CLI_JOB_NAME:-$DEFAULT_STAGING_JOB_NAME}"
  DEFAULT_SA_PREFIX='refill-smoke-dispatch'
else
  if [[ -n "$CLI_PROJECT" ]]; then
    PROJECT_ID="$CLI_PROJECT"
  elif [[ -n "${PROD_GCP_PROJECT_ID:-}" ]]; then
    PROJECT_ID="$PROD_GCP_PROJECT_ID"
  elif [[ -n "${STAGING_GCP_PROJECT_ID:-}" ]]; then
    die '誤爆防止: STAGING_GCP_PROJECT_ID が設定されています。prod 実行時は PROD_GCP_PROJECT_ID または --project を明示指定してください。'
  else
    PROJECT_ID="${GCP_PROJECT_ID:-}"
  fi
  WORKER_SERVICE="${CLI_WORKER_SERVICE:-${PROD_WORKER_SERVICE:-$DEFAULT_PROD_WORKER_SERVICE}}"
  JOB_NAME="${CLI_JOB_NAME:-$DEFAULT_PROD_JOB_NAME}"
  DEFAULT_SA_PREFIX='refill-line-dispatch'
fi

REGION="${CLI_REGION:-${GCP_REGION:-$DEFAULT_REGION}}"
SCHEDULER_LOCATION="${CLI_LOCATION:-$REGION}"

[[ -n "$PROJECT_ID" ]] || die 'GCP プロジェクト ID が未指定です（--project または環境変数を指定してください）。'
[[ "$PROJECT_ID" =~ $PROJECT_ID_REGEX ]] || die "GCP プロジェクト ID の形式が不正です: ${PROJECT_ID}"
[[ "$REGION" =~ $REGION_REGEX ]] || die "リージョンの形式が不正です: ${REGION}"
[[ "$SCHEDULER_LOCATION" =~ $REGION_REGEX ]] || die "Scheduler ロケーションの形式が不正です: ${SCHEDULER_LOCATION}"
[[ "$WORKER_SERVICE" =~ $SERVICE_NAME_REGEX ]] || die "非公開ワーカーサービス名の形式が不正です: ${WORKER_SERVICE}"
[[ "$JOB_NAME" =~ $JOB_NAME_REGEX ]] || die "Scheduler ジョブ名の形式が不正です: ${JOB_NAME}"

OIDC_SERVICE_ACCOUNT="${CLI_SERVICE_ACCOUNT:-${LINE_TASK_SERVICE_ACCOUNT:-${DEFAULT_SA_PREFIX}@${PROJECT_ID}.iam.gserviceaccount.com}}"
[[ "$OIDC_SERVICE_ACCOUNT" =~ $EMAIL_REGEX ]] || die "OIDC サービスアカウントの形式が不正です: ${OIDC_SERVICE_ACCOUNT}"

assert_no_cross_env_name "$TARGET_ENV" 'GCP プロジェクト ID' "$PROJECT_ID"
assert_no_cross_env_name "$TARGET_ENV" '非公開ワーカーサービス名' "$WORKER_SERVICE"
assert_no_cross_env_name "$TARGET_ENV" 'Scheduler ジョブ名' "$JOB_NAME"
assert_no_cross_env_name "$TARGET_ENV" 'OIDC サービスアカウント' "$OIDC_SERVICE_ACCOUNT"

WORKER_URL="${CLI_WORKER_URL:-${LINE_WORKER_URL:-}}"
if [[ -z "$WORKER_URL" ]]; then
  WORKER_URL=$(gcloud run services describe "$WORKER_SERVICE" \
    --project="$PROJECT_ID" \
    --region="$REGION" \
    --format='value(status.url)')
fi
WORKER_URL="${WORKER_URL%/}"
[[ -n "$WORKER_URL" && "$WORKER_URL" =~ $HTTPS_ORIGIN_REGEX ]] || die "非公開ワーカー URL が不正です（https://<host> 形式で指定してください）: ${WORKER_URL}"
assert_no_cross_env_name "$TARGET_ENV" '非公開ワーカー URL' "$WORKER_URL"

TARGET_URI="${WORKER_URL}/internal/monthly-report"
JOB_DESCRIPTION="Refill AI monthly recovery report push (${TARGET_ENV})"

# Grant service-scoped roles/run.invoker to the OIDC service account on the private worker only.
gcloud run services add-iam-policy-binding "$WORKER_SERVICE" \
  --project="$PROJECT_ID" \
  --region="$REGION" \
  --member="serviceAccount:${OIDC_SERVICE_ACCOUNT}" \
  --role="roles/run.invoker" \
  --quiet >/dev/null

COMMON_ARGS=(
  --project="$PROJECT_ID"
  --location="$SCHEDULER_LOCATION"
  --schedule="$SCHEDULE_CRON"
  --time-zone="$SCHEDULE_TIME_ZONE"
  --uri="$TARGET_URI"
  --http-method=POST
  --message-body='{}'
  --oidc-service-account-email="$OIDC_SERVICE_ACCOUNT"
  --oidc-token-audience="$WORKER_URL"
  --max-retry-attempts="$MAX_RETRY_ATTEMPTS"
  --min-backoff="$MIN_BACKOFF"
  --max-backoff="$MAX_BACKOFF"
  --attempt-deadline="$ATTEMPT_DEADLINE"
  --description="$JOB_DESCRIPTION"
  --quiet
)

ACTION='created'
if gcloud scheduler jobs describe "$JOB_NAME" \
  --project="$PROJECT_ID" \
  --location="$SCHEDULER_LOCATION" >/dev/null 2>&1; then
  ACTION='updated'
  gcloud scheduler jobs update http "$JOB_NAME" \
    "${COMMON_ARGS[@]}" \
    --update-headers='Content-Type=application/json' >/dev/null
else
  gcloud scheduler jobs create http "$JOB_NAME" \
    "${COMMON_ARGS[@]}" \
    --headers='Content-Type=application/json' >/dev/null
fi

cat <<EOF
月次レポート Cloud Scheduler ジョブを${ACTION}しました。
  環境:             ${TARGET_ENV}
  プロジェクト:     ${PROJECT_ID}
  ロケーション:     ${SCHEDULER_LOCATION}
  ジョブ名:         ${JOB_NAME}
  スケジュール:     ${SCHEDULE_CRON} (${SCHEDULE_TIME_ZONE})
  送信先 URI:       ${TARGET_URI}
  OIDC SA:          ${OIDC_SERVICE_ACCOUNT}
  想定ヘッダー:     X-CloudScheduler-JobName: ${JOB_NAME}

確認コマンド:
  gcloud scheduler jobs describe ${JOB_NAME} --project=${PROJECT_ID} --location=${SCHEDULER_LOCATION}
  gcloud scheduler jobs list --project=${PROJECT_ID} --location=${SCHEDULER_LOCATION}
EOF
