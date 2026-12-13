# prod の LINE 受領・Firestore 基盤

同じ prod プロジェクト内の既存の Webhook 実行 SA（`refill-runtime`）を参照する。管理対象は Firestore `(default)` データベース（`prevent_destroy = true`）および 3 コレクション（`webhookEvents` / `applications` / `conversationStates`）の `expiresAt` TTL ポリシー、LINE 受領・再通知・タイムアウト・自動締切タスク共用の Cloud Tasks キュー、東京に複製するシークレットの入れ物、非公開ワーカー用（`refill-line-worker`）と OIDC 配信用（`refill-line-dispatch`）の SA、およびキュー・シークレット・SA・プロジェクト単位の最小権限 IAM（`refill-runtime` / `refill-line-worker` の Firestore 読み書き、ワーカーからの Cloud Tasks enqueue と `refill-line-dispatch` の `actAs` を含む）。Cloud Scheduler・Vertex AI は使用しない。初期構築済みの GCS backend、Cloud Tasks サービスエージェントとそのプロジェクトロールを使用する。公開 Webhook と非公開ワーカーは同じキュー名と配送 SA を使用する。

### PR で plan をレビューする

Terraform 1.9.8、GitHub CLI、jq と prod の読み取り資格を使い、レビュー対象のコミットをクリーンな作業ツリーで確認してから実行する。`scripts/plan-prod.sh` は GitHub の prod Environment からプロジェクトとリージョンを取得し、prod GCS backend の default workspace に対してロックなしで plan する。件数と Terraform リソース名が標準出力に出る。差分が変わったら新しいコミットで再実行し、対象 SHA とこの出力を PR に記録する。なお prod への `terraform apply` は手動承認フローで実施する。

```sh
terraform -chdir=infra/envs/prod fmt -check
./scripts/plan-prod.sh
```

### 初回配備時の順序

1. ワーカーがまだ存在しない新規環境に限り、一時的な `.auto.tfvars` に `receipt_worker_service_name = null` を設定して初回 plan を実行する。実際の LINE シークレット値とそのバージョンは Terraform の対象外。基盤の作成後、Secret Manager に値を登録し、公開 Webhook で版番号を固定する。
2. ワーカー実行 SA（`refill-line-worker`）を使い、内部 ingress・IAM 認証必須の Cloud Run サービスを `REFILL_SERVICE_ROLE=line-receipt-worker`、およびタスク再投入に必要な `LINE_TASK_QUEUE`・`LINE_WORKER_URL`・`LINE_TASK_SERVICE_ACCOUNT` 等を設定して配備する。
3. ワーカー配備後、一時的な null の指定を外す。prod の通常の plan は既定値 `refill-line-worker` を使い、OIDC 配送 SA の `roles/run.invoker` をこのサービスに限定して管理する。
4. サービス単位の IAM と公開 Webhook の配送設定が反映されてから LINE 側で Webhook を有効にする。
