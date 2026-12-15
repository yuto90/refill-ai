# prod の LIFF 駆動・Firestore・非同期ワーカー基盤

同じ prod プロジェクト内の既存の公開 LIFF / API 実行 SA（`refill-runtime`）を参照する。管理対象は Firestore `(default)` データベース（`prevent_destroy = true`）および `applications` コレクションの `expiresAt` TTL ポリシー、再通知・タイムアウト・自動締切の内部タスク用 Cloud Tasks キュー、非公開ワーカー用（`refill-line-worker`）と OIDC 配信用（`refill-line-dispatch`）の SA、およびキュー・SA・プロジェクト単位の最小権限 IAM（`refill-runtime` / `refill-line-worker` の Firestore 読み書き、公開サービスおよびワーカーからの Cloud Tasks enqueue と `refill-line-dispatch` の `actAs` を含む）。LIFF 駆動構成では LINE Webhook およびチャネルシークレット（`line-channel-secret`）は使用しない（既存の `google_secret_manager_secret.line_channel` は `removed { lifecycle { destroy = false } }` で実 Secret を破壊せず state から切り離し済み）。Vertex AI は使用しない。月次レポート Push 用の Cloud Scheduler ジョブ（`refill-prod-monthly-report`）は Terraform 管理外とし、`scripts/setup-monthly-report-scheduler.sh` で構成する。初期構築済みの GCS backend、Cloud Tasks サービスエージェントとそのプロジェクトロールを使用する。公開サービスと非公開ワーカーは同じキュー名と配送 SA を使用する。

### PR で plan をレビューする

Terraform 1.9.8、GitHub CLI、jq と prod の読み取り資格を使い、レビュー対象のコミットをクリーンな作業ツリーで確認してから実行する。`scripts/plan-prod.sh` は GitHub の prod Environment からプロジェクトとリージョンを取得し、prod GCS backend の default workspace に対してロックなしで plan する。件数と Terraform リソース名が標準出力に出る。差分が変わったら新しいコミットで再実行し、対象 SHA とこの出力を PR に記録する。なお prod への `terraform apply` は手動承認フローで実施する。

```sh
terraform -chdir=infra/envs/prod fmt -check
./scripts/plan-prod.sh
```

### 初回配備時の順序

1. ワーカーがまだ存在しない新規環境に限り、一時的な `.auto.tfvars` に `receipt_worker_service_name = null` を設定して初回 plan を実行する（LIFF 駆動構成のため、LINE チャネルシークレットの登録や版番号固定は不要）。
2. ワーカー実行 SA（`refill-line-worker`）を使い、内部 ingress・IAM 認証必須の Cloud Run サービスを `REFILL_SERVICE_ROLE=line-receipt-worker`、およびタスク再投入に必要な `LINE_TASK_QUEUE`・`LINE_WORKER_URL`・`LINE_TASK_SERVICE_ACCOUNT` 等を設定して配備する。
3. ワーカー配備後、一時的な null の指定を外す。prod の通常の plan は既定値 `refill-line-worker` を使い、OIDC 配送 SA の `roles/run.invoker` をこのサービスに限定して管理する。
4. サービス単位の IAM と公開サービスの環境変数・配送設定が反映されてから、LINE Developers 側の LIFF エンドポイント設定とリッチメニュー導線を有効にする。

### 月次レポート Push（Cloud Scheduler）の初回セットアップと運営向け CLI

毎月 1 日 09:00（`Asia/Tokyo`）に非公開ワーカーの `POST /internal/monthly-report` を OIDC 認証付きで呼び出すジョブを、Terraform 外の冪等スクリプト `scripts/setup-monthly-report-scheduler.sh` で構成する。

1. **無料枠確認（請求先アカウントの Cloud Scheduler ジョブが計 3 本以内であること）**:
   Cloud Scheduler は請求先アカウントあたり月 3 ジョブまで無料（staging 1 本＋prod 1 本＝計 2 本で無料枠内）。作成前に同一請求先アカウントに紐づく全プロジェクトで既存ジョブ本数を確認する。
   ```sh
   gcloud billing projects list --billing-account='<BILLING_ACCOUNT_ID>' --format='value(projectId)'
   gcloud scheduler jobs list --project='<PROD_GCP_PROJECT_ID>' --location='<GCP_REGION>'
   gcloud scheduler jobs list --project='<STAGING_GCP_PROJECT_ID>' --location='<GCP_REGION>'
   ```
2. **初回 IAM（Cloud Scheduler API 有効化・OIDC トークン発行権限）**:
   ```sh
   gcloud services enable cloudscheduler.googleapis.com --project='<PROD_GCP_PROJECT_ID>'
   PROJECT_NUMBER=$(gcloud projects describe '<PROD_GCP_PROJECT_ID>' --format='value(projectNumber)')
   gcloud iam service-accounts add-iam-policy-binding \
     "refill-line-dispatch@<PROD_GCP_PROJECT_ID>.iam.gserviceaccount.com" \
     --project='<PROD_GCP_PROJECT_ID>' \
     --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-cloudscheduler.iam.gserviceaccount.com" \
     --role='roles/iam.serviceAccountTokenCreator'
   ```
3. **Cloud Scheduler ジョブの作成・更新（冪等。対象ワーカーサービス単位の `roles/run.invoker` も付与）**:
   ```sh
   bash scripts/setup-monthly-report-scheduler.sh prod \
     --project '<PROD_GCP_PROJECT_ID>' \
     --region '<GCP_REGION>' \
     --worker-service '<PROD_WORKER_SERVICE>'

   gcloud scheduler jobs describe refill-prod-monthly-report \
     --project='<PROD_GCP_PROJECT_ID>' \
     --location='<GCP_REGION>'
   ```
4. **運営向け CLI（読み取り専用・ADC 利用）**:
   ```sh
   gcloud auth application-default login
   npm ci && npm run build
   node scripts/monthly-report.mjs --project '<PROD_GCP_PROJECT_ID>' --month '2026-03'
   node scripts/monthly-report.mjs --project '<PROD_GCP_PROJECT_ID>' --month '2026-03' --csv
   ```
