# prod の LINE 受領基盤

同じ prod プロジェクト内の既存の Webhook 実行 SA（`refill-runtime`）を参照する。初回 plan の対象は LINE 受領キュー、東京に複製するシークレットの入れ物、非公開ワーカー用と OIDC 配信用の SA、およびキュー・シークレット・SA 単位の IAM。初期構築済みの GCS backend、Cloud Tasks サービスエージェントとそのプロジェクトロールを使用する。公開 Webhook はこのキュー名と配送 SA を使用し、ワーカーには同じキュー名を渡す。

### PR で plan をレビューする

Terraform 1.9.8、GitHub CLI、jq と prod の読み取り資格を使い、レビュー対象のコミットをクリーンな作業ツリーで確認してから実行する。`scripts/plan-prod.sh` は GitHub の prod Environment からプロジェクトとリージョンを取得し、prod GCS backend の default workspace に対してロックなしで plan する。件数と Terraform リソース名が標準出力に出る。差分が変わったら新しいコミットで再実行し、対象 SHA とこの出力を PR に記録する。

```sh
./scripts/plan-prod.sh
```

### 初回配備時の順序

1. 初回は `receipt_worker_service_name` を未指定にする。実際の LINE シークレット値とそのバージョンは Terraform の対象外。基盤の作成後、Secret Manager に値を登録し、公開 Webhook で版番号を固定する。
2. ワーカー実行 SA を使い、内部 ingress・IAM 認証必須の Cloud Run サービスを `REFILL_SERVICE_ROLE=line-receipt-worker` で配備する。
3. そのサービス名を持続する prod の Terraform 入力 `receipt_worker_service_name` に設定する。次の plan で OIDC 配送 SA にそのサービスだけの `roles/run.invoker` が追加される。以降も同じ入力を保持する。ローカルでの指定には `TF_VAR_receipt_worker_service_name` を使える。
4. サービス単位の IAM と公開 Webhook の配送設定が反映されてから LINE 側で Webhook を有効にする。
