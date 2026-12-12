# refill-ai

## 店舗導入・実機確認ドキュメント

- [新店舗の導入手順（staging オンボーディング）](docs/onboarding.md)
- [全機能の実機確認チェックリスト（公式 LINE）](docs/line-e2e-checklist.md)

## staging の Cloud Run 公開設定

staging サービスには `allUsers` に対する `roles/run.invoker` をサービス単位で設定します。この設定はリビジョンを更新しても引き継がれます。サービス自体を削除して作り直す場合は、初期設定として同じロールを再付与してください。

通常のデプロイではサービスの IAM ポリシーを更新しません。GitHub Actions はデプロイ後にサービス URL を取得し、認証なしの `GET /health` が HTTP 200 と `{"status":"ok"}` を返すことを確認します。

## LINE Webhook

各店舗の LINE Developers に `POST /webhook/line/<tenant-id>` を登録します。店舗 ID は小文字英字で始まる48文字以内の英小文字・数字・ハイフンです。店舗ごとに独立したチャネルシークレットを Secret Manager に登録し、対象の公開 Webhook サービスの実行 SA にそのシークレットの読み取り権限を付けます。Cloud Run の環境変数名は `LINE_TENANT_SECRET_` に店舗 ID の大文字表記（ハイフンはアンダースコア）を続けます。たとえば `salon-a` の設定は以下のとおりです。変数には配備先と Secret Manager の参照情報を指定します。

```sh
gcloud run services update "$SERVICE" --project="$PROJECT" --region="$REGION" \
  --update-secrets="LINE_TENANT_SECRET_SALON_A=$SECRET_NAME:$VERSION"
```

版番号は数値に固定し、ローテーション時は新しい版に更新します。staging のリリースでは追加済みの店舗別参照を引き継ぎます。店舗の利用終了時には `--remove-secrets=LINE_TENANT_SECRET_SALON_A` で対応する参照を解除します。Webhook は URL に対応する1店舗の鍵で生の本文を検証します。登録のない店舗、別店舗の署名、署名の欠落はいずれも HTTP 401 です。

既存のテストチャネルは `POST /webhook/line` と `LINE_CHANNEL_SECRET` を使い続けます。`default` はこのチャネル専用の予約 ID で、`/webhook/line/default` も同じチャネルと扱います。この鍵が未設定の場合、この2つの URL は HTTP 503 を返します。

ビルド済みのアプリを起動し、同じテスト用シークレットを設定したシェルで `node scripts/verify-staging-webhook.mjs http://127.0.0.1:8080` を実行すると、署名の正常系と拒否応答を確認できます。GitHub Actions は実行ごとに生成した鍵でこの検証を行います。

テストチャネルを接続するときは、staging の Secret Manager の `line-channel-secret` に値を直接登録し、GitHub の staging Environment Variable `STAGING_LINE_SECRET_VERSION` にバージョン番号を設定します。次回のデプロイで Cloud Run がこのバージョンを参照します。ローテーション時も同じ手順で新しい番号を指定します。

### 店舗追加・疎通確認スクリプトと「スタッフID」返信

新しい店舗（`default` を除く）の Secret Manager 登録・IAM 付与・Cloud Run への版固定 Secret 参照・LINE Webhook URL 設定は `scripts/onboard-tenant.sh` でまとめて実行できます。チャネルシークレットとアクセストークンは引数では受け取らず、非表示プロンプトまたは標準入力から読み込みます。

```sh
# 新規店舗の接続設定（スタッフ ID は任意・最大 5 名）
GCP_PROJECT_ID="<PROJECT>" STAGING_CLOUD_RUN_SERVICE="<SERVICE>" \
  bash scripts/onboard-tenant.sh demo-salon --staff-ids '<ID1>,<ID2>'

# スタッフ ID だけを後から更新する（公式 LINE に「スタッフID」と送ると本人の ID が返信されます）
GCP_PROJECT_ID="<PROJECT>" \
  bash scripts/onboard-tenant.sh demo-salon --staff-ids-only --staff-ids '<ID1>,<ID2>'

# 接続後の疎通確認（/health・Webhook 署名・LINE API・既定リッチメニュー・ワーカーのスタッフ設定）
GCP_PROJECT_ID="<PROJECT>" STAGING_CLOUD_RUN_SERVICE="<SERVICE>" \
  node scripts/check-tenant.mjs demo-salon
```

## staging の非同期疎通

公開サービスとは別に、同じリリースイメージから内部 ingress・IAM 認証必須の Cloud Run サービス `refill-staging-smoke` を起動します。WIF の staging リリースが Terraform で同名キューを作成し、ワーカーをデプロイします。両者は東京リージョンを使用します。

初回セットアップでは Cloud Tasks・Vertex AI API を有効にし、次の権限を staging に用意します。

- 配信用 SA `refill-smoke-dispatch` に、作成済みのワーカーサービスだけの `roles/run.invoker` を付与します。Cloud Tasks サービスエージェントには通常の `roles/cloudtasks.serviceAgent` と、配信用 SA に対する `iam.serviceAccounts.actAs` が必要です。
- ワーカー用 SA `refill-smoke-worker` は `aiplatform.endpoints.predict` を使います。デプロイ用 SA にはこのワーカー用 SA の `iam.serviceAccounts.actAs` と、ワーカーをデプロイする権限が必要です。
- Terraform の適用にはキューの作成・取得・更新権限、PR plan には対象キューの取得権限が必要です。初回作成後、取得・更新は対象キュー単位で付与できます。
- 疎通を実行する担当者には、キューへのタスク作成、配信用 SA に対する `iam.serviceAccounts.actAs`、ワーカーサービスの取得、ログ読み取り権限が必要です。

手動で `bash scripts/verify-staging-tasks.sh` を実行すると、OIDC 付きタスクを 1 件投入し、そのタスク ID の完了ログ・リビジョン・トークン数を確認します。ワーカーは ADC と `@google/genai` で `global` の `gemini-3.1-flash-lite` に固定文字列の `countTokens` を送ります。LINE イベントや生成 API は使いません。再配送されても業務データの書き込みはありません。失敗時はキューが最大 3 回まで配信を試みます。

署名済み Webhook の `events` が空なら疎通確認として 200 を返します。イベントがあるときは署名検証済みの店舗 ID と `webhookEventId` で識別するタスクを Cloud Tasks が受理してから 200 を返します。同じ店舗に同じイベント ID が再配信された場合は既存タスクを受理済みと扱い、登録障害は 503 を返します。Step 1 のワーカーは受領を記録するだけで、顧客本文・ユーザー ID・返信トークンをタスクに含めません。

### LINE イベントの配送設定

公開 Webhook には環境ごとに次の値を設定します。staging のリリースは GitHub の `staging` Environment Variables から配送設定を読みます。本番のリリース時は本番プロジェクトのキュー・内部ワーカー・配信用 SA を指定してください。

| 実行時の環境変数 | 用途 |
| --- | --- |
| `GOOGLE_CLOUD_PROJECT`、`TASKS_REGION` | キューのプロジェクトとリージョン。staging の Actions は `GCP_PROJECT_ID`、`GCP_REGION` から設定します。 |
| `LINE_TASK_QUEUE` | キューの短い名前。同じ値を受信ワーカーにも設定し、別キューからの配送を拒否します。 |
| `LINE_WORKER_URL` | 対象 Cloud Run サービスの HTTPS オリジン。ここから配送先の `/internal/line-receipt` と OIDC audience を決めます。 |
| `LINE_TASK_SERVICE_ACCOUNT` | 対象ワーカーを呼べる配信用 SA のメールアドレス。 |

staging は既存の非公開 smoke ワーカーで受信します。本番では同じイメージを `REFILL_SERVICE_ROLE=line-receipt-worker` で内部 ingress・IAM 認証必須のサービスとして起動できます。このロールは LINE イベントの受領と空き枠通知を処理します。各環境で Webhook の実行 SA に対象キューのタスク作成と配信用 SA の actAs、配信用 SA に対象ワーカーの invoker が必要です。

### キャンセル待ち通知のワーカー設定

非公開ワーカーにも `TASKS_REGION`、`LINE_WORKER_URL`、`LINE_TASK_SERVICE_ACCOUNT` を設定します。キャンセル確定後にワーカーが同じキューへ `POST /internal/refill-notify` を投入します。送信先は登録順の上位 3 名です。ワーカーの `REFILL_NOTIFY_LIMIT` に正の整数を設定して変更できます。既存の店舗別 LINE アクセストークン設定を使います。

初回に管理者が、ワーカー実行 SA に対象キュー単位の `roles/cloudtasks.enqueuer`、配信用 SA 単位の `roles/iam.serviceAccountUser`（`iam.serviceAccounts.actAs`）を付与します。staging ではワーカー実行 SA は `refill-smoke-worker` です。以下の変数には staging の値を指定します。

```sh
gcloud tasks queues add-iam-policy-binding "$LINE_TASK_QUEUE" --location="$REGION" --project="$PROJECT" \
  --member="serviceAccount:$WORKER_SA" --role=roles/cloudtasks.enqueuer
gcloud iam service-accounts add-iam-policy-binding "$LINE_TASK_SERVICE_ACCOUNT" --project="$PROJECT" \
  --member="serviceAccount:$WORKER_SA" --role=roles/iam.serviceAccountUser
```

## staging の Firestore 初回セットアップ

管理者が staging プロジェクトで Firestore API を有効にします。

```sh
gcloud services enable firestore.googleapis.com --project='<STAGING_PROJECT_ID>'
```

既定の staging デプロイを実行する前に、用途別のサービスアカウントに Firestore の権限を付与します。プロジェクト IAM は管理者が設定し、Terraform では DB と TTL ポリシーを管理します。

| 用途 | サービスアカウント | Firestore のロール |
| --- | --- | --- |
| Terraform apply | `<STAGING_TERRAFORM_APPLY_SA_EMAIL>` | `roles/datastore.owner`（DB の作成、TTL の設定と反映状況の確認） |
| Terraform plan | `<STAGING_TERRAFORM_PLAN_SA_EMAIL>` | `roles/datastore.viewer`（DB メタデータと TTL 設定の参照） |
| アプリ実行 | `<STAGING_APP_RUNTIME_SA_EMAIL>` | `roles/datastore.user`（ドキュメントの読み書き。対象の `(default)` DB に絞って付与） |

TTL は店舗配下を含む `webhookEvents` コレクショングループ全体に適用されます。`expiresAt` は Firestore の Timestamp 型で保存します。未設定や null のドキュメントは TTL 削除の対象外です。期限切れから削除までは通常 24 時間以内で、削除までドキュメントは参照できます。TTL はサブコレクションを削除しません。[Firestore の TTL 仕様](https://docs.cloud.google.com/firestore/native/docs/ttl)

## staging の予約前日リマインド（Cloud Scheduler）初回セットアップ

毎日 18:00（`Asia/Tokyo`）に非公開ワーカー（`refill-staging-smoke`）の `POST /internal/reminders/day-before` を OIDC 認証付き・ボディなしで呼び出す Cloud Scheduler ジョブ（`refill-staging-day-before-reminder`）を `infra/envs/staging/day-before-reminder-scheduler.tf` で管理します。Terraform ではジョブ本体のみを管理し、API 有効化と IAM 権限付与は管理者が初回セットアップとして設定します。非公開ワーカーは内部 ingress・IAM 認証必須のまま公開しません。

OIDC 認証用のサービスアカウントには、既存の非公開ワーカー配信用 SA `refill-smoke-dispatch@<STAGING_PROJECT_ID>.iam.gserviceaccount.com` を一貫して使用します。

1. staging プロジェクトで Cloud Scheduler API を有効にします。API 有効化により Google 管理の Cloud Scheduler サービスエージェント（`service-<PROJECT_NUMBER>@gcp-sa-cloudscheduler.iam.gserviceaccount.com`）に `roles/cloudscheduler.serviceAgent` が付与されます。

```sh
gcloud services enable cloudscheduler.googleapis.com --project='<STAGING_PROJECT_ID>'
```

2. Scheduler 用サービスアカウント（`refill-smoke-dispatch`）に、非公開ワーカー `refill-staging-smoke` 単位の `roles/run.invoker` が付与されていることを確認します（`staging の非同期疎通` の初回セットアップで付与済みの場合はそのまま利用できます）。

```sh
gcloud run services add-iam-policy-binding refill-staging-smoke \
  --project='<STAGING_PROJECT_ID>' \
  --region='asia-northeast1' \
  --member="serviceAccount:refill-smoke-dispatch@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
  --role='roles/run.invoker'
```

3. 既定の staging デプロイや PR Terraform plan を実行する前に、用途別のサービスアカウント / WIF プリンシパルへ Cloud Scheduler と非公開ワーカー参照の権限を付与します。

| 用途 | サービスアカウント / プリンシパル | 必要なロール |
| --- | --- | --- |
| Terraform apply | `<STAGING_TERRAFORM_APPLY_SA_EMAIL>` | `roles/cloudscheduler.admin`（ジョブの作成・参照・更新・削除）、`refill-smoke-dispatch` SA に対する `roles/iam.serviceAccountUser`（OIDC 指定用の `iam.serviceAccounts.actAs`）、`refill-staging-smoke` サービスに対する `roles/run.viewer`（非公開ワーカー URL の参照） |
| Terraform plan | `<STAGING_TERRAFORM_PLAN_MEMBER>` | `roles/cloudscheduler.viewer`（ジョブ状態の参照）、`refill-staging-smoke` サービスに対する `roles/run.viewer`（非公開ワーカー URL の参照） |

```sh
# Terraform apply SA（Deploy staging 用）
gcloud projects add-iam-policy-binding '<STAGING_PROJECT_ID>' \
  --member="serviceAccount:<STAGING_TERRAFORM_APPLY_SA_EMAIL>" \
  --role='roles/cloudscheduler.admin'
gcloud iam service-accounts add-iam-policy-binding \
  "refill-smoke-dispatch@<STAGING_PROJECT_ID>.iam.gserviceaccount.com" \
  --project='<STAGING_PROJECT_ID>' \
  --member="serviceAccount:<STAGING_TERRAFORM_APPLY_SA_EMAIL>" \
  --role='roles/iam.serviceAccountUser'
gcloud run services add-iam-policy-binding refill-staging-smoke \
  --project='<STAGING_PROJECT_ID>' \
  --region='asia-northeast1' \
  --member="serviceAccount:<STAGING_TERRAFORM_APPLY_SA_EMAIL>" \
  --role='roles/run.viewer'

# Terraform plan 用プリンシパル（PR Terraform plan の WIF プリンシパルまたは SA）
gcloud projects add-iam-policy-binding '<STAGING_PROJECT_ID>' \
  --member='<STAGING_TERRAFORM_PLAN_MEMBER>' \
  --role='roles/cloudscheduler.viewer'
gcloud run services add-iam-policy-binding refill-staging-smoke \
  --project='<STAGING_PROJECT_ID>' \
  --region='asia-northeast1' \
  --member='<STAGING_TERRAFORM_PLAN_MEMBER>' \
  --role='roles/run.viewer'
```

4. `Deploy staging` による Terraform 反映後、ジョブ設定と手動実行を確認できます。

```sh
gcloud scheduler jobs describe refill-staging-day-before-reminder \
  --project='<STAGING_PROJECT_ID>' \
  --location='asia-northeast1'

gcloud scheduler jobs run refill-staging-day-before-reminder \
  --project='<STAGING_PROJECT_ID>' \
  --location='asia-northeast1'
```

## AI 意図判定（Vertex AI Gemini）の初回セットアップと設定

有効な予約があるお客さまから自由テキスト（例：「熱が出たので明日行けなくなりました」「明日の予約を別の日に変更できますか？」）が届いたとき、受信ワーカーが Vertex AI（Gemini の構造化出力）でキャンセル・日程変更の相談かどうかを判定し、確信度 `0.7` 以上なら既存の予約変更・キャンセル提案カードを返信します。登録スタッフからのテキスト、既存コマンド（`スタッフID`・`管理`・`枠追加`・`メニュー追加` 等）、有効な予約がない送信者のメッセージは AI 判定に回りません。Gemini にはメッセージ本文のみ（最大 500 文字）を渡し、LINE ユーザー ID などの識別子は送信しません。

Firestore や Cloud Scheduler と同じく、Vertex AI API の有効化および IAM 権限付与は Terraform では管理せず、管理者が初回セットアップで設定します。

1. 対象プロジェクトで Vertex AI API を有効にします。

```sh
gcloud services enable aiplatform.googleapis.com --project='<PROJECT_ID>'
```

2. 受信ワーカーの実行サービスアカウントに Vertex AI 呼び出し権限（例：`roles/aiplatform.user`）を付与します。staging の受信ワーカー実行 SA は `refill-smoke-worker@<STAGING_PROJECT_ID>.iam.gserviceaccount.com`、本番（`REFILL_SERVICE_ROLE=line-receipt-worker`）は本番受信ワーカーの実行 SA です。

```sh
gcloud projects add-iam-policy-binding '<PROJECT_ID>' \
  --member="serviceAccount:<WORKER_SA_EMAIL>" \
  --role='roles/aiplatform.user'
```

3. 必要に応じて受信ワーカーの環境変数で全体スイッチやモデル名を変更できます。

| 実行時の環境変数 | 既定値 | 用途 |
| --- | --- | --- |
| `INTENT_CLASSIFIER_ENABLED` | 未設定時はオン（`false` でオフ） | 全店舗一括で AI 意図判定をオン／オフするスイッチ。`false` にすると Gemini を呼ばず、自由テキストには何も返信しません。 |
| `INTENT_CLASSIFIER_MODEL` | `gemini-3.1-flash-lite` | Vertex AI（`global`）で使用する Gemini モデル名。コード変更なしで差し替えられます。 |

```sh
# 緊急時に全店舗の AI 意図判定を停止する例（staging）
gcloud run services update refill-staging-smoke \
  --project='<STAGING_PROJECT_ID>' --region='asia-northeast1' \
  --update-env-vars='INTENT_CLASSIFIER_ENABLED=false'
```

## 店舗別リッチメニューの登録

`scripts/setup-richmenu.mjs` は、店舗ごとの公式 LINE リッチメニュー（左「新規予約」・右「予約の変更・キャンセル」の 2 分割）の画像自動生成から登録・既定設定までを 1 コマンドで実行します。アクセストークンはアプリ本体と同じ環境変数（`default` は `LINE_CHANNEL_ACCESS_TOKEN`、その他店舗は `LINE_TENANT_ACCESS_TOKEN_<店舗IDの大文字・ハイフンはアンダースコア>`）から読み込みます。

```sh
# LINE API を呼ばずに生成画像と登録内容だけ確認する
node scripts/setup-richmenu.mjs --tenant default --store-name 'テスト店' --dry-run --out /tmp/richmenu.png

# テーマ色や自前の PNG/JPEG 画像を指定して登録・既定設定する
node scripts/setup-richmenu.mjs --tenant salon-a --store-name 'サロンA' --color '#1E6B52'
node scripts/setup-richmenu.mjs --tenant salon-a --image ./custom-richmenu.png
```

再実行時は新しいリッチメニューを既定に設定した後に、このスクリプトが以前作成した対象店舗の旧リッチメニューだけを削除します。スクリプト外で作成したリッチメニューは削除しません。
