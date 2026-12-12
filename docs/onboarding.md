# 新店舗の導入手順（staging / prod オンボーディング・本番運用）

新しい店舗の公式 LINE アカウントを refill-ai（staging または prod）へ接続し、キャンセル待ち受付・スタッフ管理・疎通確認まで完了させる手順です。

> 本手順書では機密値・実在のユーザー ID・個人情報を記載せず、すべて `<...>` 形式のプレースホルダで表記しています。実際の値は実行する端末上で入力・設定してください。

---

## 1. 事前準備

### 1-1. 店舗 ID の決め方

店舗 ID は以下の規則に従います（`src/data/types.ts`・`scripts/onboard-tenant.sh`・`scripts/check-tenant.mjs` 共通）。

- **形式**: 小文字英字で始まる **48 文字以内** の英小文字・数字・ハイフン（`^[a-z][a-z0-9-]{0,47}$`）
- **使用不可**: `default`（既存テストチャネル専用の予約 ID のため、`scripts/onboard-tenant.sh` では拒否されます）
- **命名例**: `demo-salon`、`salon-a`、`shop-01-tokyo`

店舗 ID を `<店舗ID>` とすると、各リソース名・環境変数名は次のように自動決定されます（例: `demo-salon` の場合、大文字＋アンダースコア変換後は `DEMO_SALON`）。

| 項目 | 命名規則 | `demo-salon` の例 |
| --- | --- | --- |
| Webhook パス | `/webhook/line/<店舗ID>` | `/webhook/line/demo-salon` |
| Secret Manager（チャネルシークレット） | `line-tenant-secret-<店舗ID>` | `line-tenant-secret-demo-salon` |
| Secret Manager（アクセストークン） | `line-tenant-access-token-<店舗ID>` | `line-tenant-access-token-demo-salon` |
| 公開サービス環境変数（Secret 参照） | `LINE_TENANT_SECRET_<ID大文字・_>` | `LINE_TENANT_SECRET_DEMO_SALON` |
| 非公開ワーカー環境変数（Secret 参照） | `LINE_TENANT_ACCESS_TOKEN_<ID大文字・_>` | `LINE_TENANT_ACCESS_TOKEN_DEMO_SALON` |
| 非公開ワーカー環境変数（スタッフ ID） | `LINE_TENANT_STAFF_USER_IDS_<ID大文字・_>` | `LINE_TENANT_STAFF_USER_IDS_DEMO_SALON` |

### 1-2. 必要なツール・権限と環境変数

作業端末に以下を用意してください。

- **Node.js 22.x**、`bash`、`curl`、`gcloud` CLI
- リポジトリの依存パッケージ（`scripts/setup-richmenu.mjs` が画像生成パッケージを使用します）
- **GCP 権限**（対象環境のプロジェクト上）:
  - Secret Manager: シークレットの作成・バージョン追加・IAM ポリシー設定・バージョン読み取り
  - Cloud Run: 公開 Webhook サービスおよび非公開ワーカーの参照（`describe`）・更新（`update`）

最初に依存インストールおよび `gcloud` ログインを行い、対象環境（staging または prod）のシェル変数を設定します。

> **誤爆防止（環境混在ガード）**: `scripts/onboard-tenant.sh` と `scripts/check-tenant.mjs` は、`staging` と `prod` の取り違えを防ぐチェックを備えています。同じシェルに `STAGING_*` と `PROD_*` の環境変数を混在させず、作業する環境ごとにシェルを分けるか、明示的な CLI オプション（`--env`・`--project`・`--public-service`・`--worker-service`）を指定してください。

#### staging 環境の変数設定例

```sh
# 1. リポジトリ直下で依存パッケージをインストール
npm ci

# 2. gcloud のログインと対象プロジェクトを確認
gcloud auth login
gcloud config set project '<STAGING_GCP_PROJECT_ID>'
gcloud auth list

# 3. staging 用の変数を設定
export STAGING_GCP_PROJECT_ID='<STAGING_GCP_PROJECT_ID>'
export GCP_REGION='asia-northeast1'
export GCP_SECRET_LOCATION='asia-northeast1'
export STAGING_CLOUD_RUN_SERVICE='<STAGING_CLOUD_RUN_SERVICE>'
export STAGING_WORKER_SERVICE='refill-staging-smoke'
export TENANT_ID='demo-salon'
```

#### prod 環境の変数設定例

```sh
# 1. リポジトリ直下で依存パッケージをインストール
npm ci

# 2. gcloud のログインと本番プロジェクトを確認
gcloud auth login
gcloud config set project '<PROD_GCP_PROJECT_ID>'
gcloud auth list

# 3. prod 用の変数を設定（prod は STAGING_* 変数へフォールバックせず明示指定が必須です）
export PROD_GCP_PROJECT_ID='<PROD_GCP_PROJECT_ID>'
export GCP_REGION='asia-northeast1'
export GCP_SECRET_LOCATION='asia-northeast1'
export PROD_CLOUD_RUN_SERVICE='<PROD_CLOUD_RUN_SERVICE>'
export PROD_WORKER_SERVICE='<PROD_WORKER_SERVICE>'
export TENANT_ID='<店舗ID>'
```

> ヒント: GitHub リポジトリの `staging` / `prod` Environment へ参照権限がある場合は、`gh variable list --repo yuto90/refill-ai --env staging`（または `--env prod`）でプロジェクト ID・リージョン・サービス名の設定を確認できます。

---

## 2. LINE 側のアカウント作成と鍵の発行

1. **LINE 公式アカウントの作成**
   - [LINE Official Account Manager](https://manager.line.biz/) にログインし、対象店舗の LINE 公式アカウントを作成します。
2. **Messaging API の有効化**
   - LINE Official Account Manager の対象アカウント画面で **「設定」→「Messaging API」** を開き、**「Messaging API を利用する」** をクリックしてプロバイダーを選択（または新規作成）します。
3. **チャネルシークレットの確認**
   - [LINE Developers コンソール](https://developers.line.biz/console/) を開き、対象プロバイダー配下の Messaging API チャネルを選択します。
   - **「チャネル基本設定（Basic settings）」** タブの **「チャネルシークレット（Channel secret）」** を控えます。
4. **チャネルアクセストークン（長期）の発行**
   - 同じチャネルの **「Messaging API 設定（Messaging API）」** タブを開き、画面下部の **「チャネルアクセストークン（長期）」** で **「発行（Issue）」** をクリックしてトークンを控えます。

> **staging で既存のテスト公式 LINE アカウントを `<店舗ID>`（例: `demo-salon`）で登録し直す場合の注意**
>
> - 既存のテスト公式 LINE アカウントを、本番と同じ `/webhook/line/<店舗ID>` 形式で staging に登録し直しても問題ありません。
> - 手順 3 で `scripts/onboard-tenant.sh` を実行すると、LINE 側の Webhook URL が `https://<PUBLIC_URL>/webhook/line/<店舗ID>` へ切り替わります。
> - 既存テストチャネル用の `default` 側設定（`LINE_CHANNEL_SECRET`・`line-channel-secret`・`/webhook/line`・`/webhook/line/default`、および GitHub の `STAGING_LINE_SECRET_VERSION`）は別管理のため競合しません。`default` 側の設定は削除せずそのままでかまいません。

---

## 3. `scripts/onboard-tenant.sh` の実行

`scripts/onboard-tenant.sh` は、以下の設定をまとめて実行します。

- Secret Manager へのチャネルシークレット・長期アクセストークン登録（レプリカリージョン: `GCP_SECRET_LOCATION`、既定 `asia-northeast1`）
- 公開サービス実行 SA・非公開ワーカー実行 SA への `roles/secretmanager.secretAccessor` 付与
- 公開サービスへの `LINE_TENANT_SECRET_<ID>`、非公開ワーカーへの `LINE_TENANT_ACCESS_TOKEN_<ID>` の**数値版固定**参照設定（他店舗の参照は維持）
- LINE API（`PUT /v2/bot/channel/webhook/endpoint`）による Webhook URL（`https://<PUBLIC_URL>/webhook/line/<店舗ID>`）の設定

### 実行コマンド

#### staging の場合（既定は `--env staging`）

```sh
bash scripts/onboard-tenant.sh --env staging "$TENANT_ID"
```

#### prod の場合（`--env prod` の明示指定が必須）

```sh
bash scripts/onboard-tenant.sh --env prod \
  --project "$PROD_GCP_PROJECT_ID" \
  --region "$GCP_REGION" \
  --public-service "$PROD_CLOUD_RUN_SERVICE" \
  --worker-service "$PROD_WORKER_SERVICE" \
  "$TENANT_ID"
```

実行すると非表示プロンプトが 2 回表示されます。手順 2 で控えた値を貼り付けて Enter を押してください（画面には表示されません）。

1. `チャネルシークレットを入力してください（非表示）:`
2. `チャネルアクセストークン（長期）を入力してください（非表示）:`

> - セキュリティ上、シークレットおよびアクセストークンはコマンド引数（`--secret`・`--token` 等）では指定できません。
> - 非対話で実行する場合は、標準入力の 1 行目にチャネルシークレット、2 行目にチャネルアクセストークン（長期）を渡します。
> - スタッフの LINE ユーザー ID が最初から分かっている場合は、`--staff-ids '<STAFF_USER_ID_1>,<STAFF_USER_ID_2>'` を付けて同時登録もできます（最大 5 名）。
> - シークレットやトークンをローテーションしたい場合は、同じコマンドを再実行すれば新しい数値版番号で安全に上書きされます（`--staff-ids` を省略した場合、既存のスタッフ ID 設定はそのまま保持されます）。
> - prod 実行時に `staging` / `stg` / `smoke` を含むプロジェクト名・サービス名・URL を渡した場合（および staging 実行時に `prod` / `production` を含む名称を渡した場合）は誤爆防止エラーで停止します。

完了すると、対象環境・Webhook URL・更新された Secret 版番号・次のコマンド案内が表示されます。

---

## 4. LINE Developers / LINE Official Account Manager での手動確認

`scripts/onboard-tenant.sh` は Webhook URL の設定のみ行い、オン／オフの切り替えは行いません。以下を管理画面で確認してください。

1. **LINE Developers コンソール** → 対象チャネル → **「Messaging API 設定」**
   - **Webhook URL** が `https://<PUBLIC_URL>/webhook/line/<店舗ID>` になっていること。
   - **「Webhook の利用（Use webhook）」がオン** になっていること（オフだと Webhook が届きません）。
2. **LINE Official Account Manager** → 対象アカウント → **「応答設定」**
   - **「応答メッセージ」がオフ** になっていること（オンのままだと LINE の自動応答が重複して返信されます）。
   - **「Webhook」がオン** になっていること。
   - **「あいさつメッセージ」** は任意です（店舗の方針に合わせてオン／オフどちらでも問題ありません）。

---

## 5. `scripts/setup-richmenu.mjs` によるリッチメニュー登録

キャンセル待ち用の 2 分割リッチメニューを登録し、全ユーザーの既定に設定します。

- 左ボタン: **「キャンセル待ち登録」**（`action=start_waitlist_register`）
- 右ボタン: **「登録内容の確認・解除」**（`action=manage_waitlist`）
- チャットバー表示: **「メニュー」**

アクセストークンはコマンド引数では渡せず、対象店舗の環境変数（`LINE_TENANT_ACCESS_TOKEN_<ID大文字・_>`、`default` の場合は `LINE_CHANNEL_ACCESS_TOKEN`）から読み込みます。以下は `TENANT_ID='demo-salon'`（環境変数名 `LINE_TENANT_ACCESS_TOKEN_DEMO_SALON`）の例です。`<GCP_PROJECT_ID>` には対象環境（staging または prod）のプロジェクト ID を指定してください。

### 5-1. 画像の事前プレビュー（任意・LINE API 呼び出しなし）

```sh
node scripts/setup-richmenu.mjs \
  --tenant "$TENANT_ID" \
  --store-name '<店舗名>' \
  --color '#1E6B52' \
  --dry-run \
  --out /tmp/richmenu.png
```

生成された `/tmp/richmenu.png` を確認し、問題なければ次のいずれかで登録します。

### 5-2. 店舗名・テーマ色を指定して自動生成＆登録

`--store-name` は 60 文字以内、`--color` は `#RRGGBB` 形式（省略時の既定値は `#1E6B52`）です。

```sh
# demo-salon の例（他店舗では LINE_TENANT_ACCESS_TOKEN_<ID大文字・_> に置き換えてください）
LINE_TENANT_ACCESS_TOKEN_DEMO_SALON=$(
  gcloud secrets versions access latest \
    --secret="line-tenant-access-token-${TENANT_ID}" \
    --project='<GCP_PROJECT_ID>'
) node scripts/setup-richmenu.mjs \
  --tenant "$TENANT_ID" \
  --store-name '<店舗名>' \
  --color '#1E6B52'
```

### 5-3. 自前の PNG / JPEG 画像を指定して登録する場合

自前画像の条件: **PNG または JPEG**、**1MB 以下**、**幅 800〜2500px**、**高さ 250px 以上**、**アスペクト比（幅 / 高さ）1.45 以上**。左半分が「キャンセル待ち登録」、右半分が「登録内容の確認・解除」として割り当てられます。

```sh
LINE_TENANT_ACCESS_TOKEN_DEMO_SALON=$(
  gcloud secrets versions access latest \
    --secret="line-tenant-access-token-${TENANT_ID}" \
    --project='<GCP_PROJECT_ID>'
) node scripts/setup-richmenu.mjs \
  --tenant "$TENANT_ID" \
  --image ./custom-richmenu.png
```

> 再実行時は、新しいリッチメニューを既定に設定した後に、このスクリプトが以前作成した対象店舗の旧リッチメニュー（内部名 `refill-ai:<店舗ID>`）のみ自動削除します。スクリプト外で作成したリッチメニューは削除しません。

---

## 6. スタッフ ID の取得と登録（最大 5 名）

店舗管理メニュー（`管理`）の操作とスタッフ通知（お客さまからの応募確認カード・開始 1 時間前の自動締切通知）を受け取るため、スタッフの LINE ユーザー ID を非公開ワーカーへ登録します。

1. **スタッフ本人に ID を取得してもらう**
   - スタッフの個人 LINE から対象店舗の公式 LINE を友だち追加し、トーク画面で **`スタッフID`** と送信します（`スタッフ ID` や `スタッフid` のように空白・大小文字・全角が混ざっても認識されます）。
   - 公式 LINE から以下が返信されます。
     ```text
     あなたの LINE ユーザー ID：<STAFF_USER_ID>
     スタッフとして登録する場合は、この ID を店舗の管理者に伝えてください。
     ```
2. **`--staff-ids-only` モードで非公開ワーカーに登録する**
   - 集めた ID をカンマ区切り（1〜5 名）で指定して実行します。このモードでは Secret Manager・公開サービス・LINE API は変更せず、非公開ワーカーの `LINE_TENANT_STAFF_USER_IDS_<ID大文字・_>` のみ更新します。

#### staging の場合

```sh
bash scripts/onboard-tenant.sh --env staging "$TENANT_ID" \
  --staff-ids-only \
  --staff-ids '<STAFF_USER_ID_1>,<STAFF_USER_ID_2>'
```

#### prod の場合

```sh
bash scripts/onboard-tenant.sh --env prod \
  --project "$PROD_GCP_PROJECT_ID" \
  --region "$GCP_REGION" \
  --worker-service "$PROD_WORKER_SERVICE" \
  "$TENANT_ID" \
  --staff-ids-only \
  --staff-ids '<STAFF_USER_ID_1>,<STAFF_USER_ID_2>'
```

> スタッフを追加・削除・入れ替えしたい場合は、有効にしたい全員分の ID をカンマ区切り（最大 5 名）で指定して同じコマンドを再実行してください。

---

## 7. `scripts/check-tenant.mjs` で疎通確認（全項目 PASS）

すべての設定が正しく反映されているか一括チェックします。

#### staging の場合

```sh
node scripts/check-tenant.mjs --env staging "$TENANT_ID"
```

#### prod の場合

```sh
node scripts/check-tenant.mjs --env prod \
  --project "$PROD_GCP_PROJECT_ID" \
  --region "$GCP_REGION" \
  --public-service "$PROD_CLOUD_RUN_SERVICE" \
  --worker-service "$PROD_WORKER_SERVICE" \
  "$TENANT_ID"
```

次の 7 項目がすべて `[PASS]` になり、末尾が **`結果: PASS 7 / FAIL 0 / SKIP 0`**（終了コード `0`）になれば接続完了です。

| # | チェック項目 | FAIL / SKIP 時の主な確認先 |
| --- | --- | --- |
| 1 | 公開 `/health` (HTTP 200) | 公開サービス名・プロジェクト ID・公開サービスの稼働状況 |
| 2 | 無署名 `POST /webhook/line/<店舗ID>` (HTTP 401) | 公開サービスのルーティング・`--base-url` / `STAGING_BASE_URL` / `PROD_BASE_URL` |
| 3 | 署名付き空イベント `POST /webhook/line/<店舗ID>` (HTTP 200) | 手順 3 の公開サービス Secret 反映・チャネルシークレットの入力ミス |
| 4 | アクセストークン有効性 (`GET /v2/bot/info`) | 長期チャネルアクセストークンの再発行漏れ・入力ミス |
| 5 | LINE Webhook URL 一致・有効 (`GET /v2/bot/channel/webhook/endpoint`) | 手順 3 の実行と手順 4 の「Webhook の利用」オン設定 |
| 6 | 既定リッチメニュー設定済み (`GET /v2/bot/user/all/richmenu`) | 手順 5 の `scripts/setup-richmenu.mjs` 実行結果 |
| 7 | 非公開ワーカー `LINE_TENANT_STAFF_USER_IDS_<ID>` | 手順 6 の `--staff-ids-only` 実行（未設定時は `[SKIP]` 警告） |

> 補足: プロジェクト ID と公開サービス名が指定されていれば、公開サービス URL や各 Secret 値は `gcloud` 経由で自動取得されます。シークレット・アクセストークン・スタッフユーザー ID は出力時に自動で `[REDACTED]` マスクされます。

---

## 8. スタッフによる初期確認・メニュー登録（任意）

登録済みスタッフの個人 LINE から対象店舗の公式 LINE へ **`管理`** と送信すると、Flex カード **「店舗管理メニュー」**（`キャンセル枠を登録` / `枠・応募・待機を確認` / `空き枠の管理・取消` / `メニュー管理`）が表示されます。

### 8-1. メニュー設定の方針を選ぶ（登録なし／登録あり両対応）

- **メニュー未登録（0 件）のまま運用する場合**: メニューを 1 件も登録しなくてもそのまま運用できます。お客さまはキャンセル待ち登録時に「ご希望の施術内容」を自由記述（1〜200 文字）で入力します。
- **店舗独自のメニューを選択式で使う場合**: 「管理」→ **「メニュー管理」** を確認のうえ、トークへ以下の形式で送信します（メニュー名は 1〜40 文字、所要分は 15〜480 の整数）。

```text
メニュー追加 カット 45
```

> 店舗メニューを登録している場合、キャンセル枠登録時に指定した枠長（30 / 45 / 60 / 90 / 120 分）に収まるメニュー（所要分 ≦ 枠長）のキャンセル待ち登録者へ Push お知らせが届きます。休止にしたいメニューは「管理」→「メニュー管理」から **「休止にする」** で切り替えられます。

### 8-2. キャンセル枠の登録方法

キャンセルが発生したら、スタッフが **`管理`** → **「キャンセル枠を登録」** をタップし、以下の 3 ステップで登録します（すべてボタンとカレンダーで完結します）。

1. **開始日時の選択**: カレンダー＆時刻ピッカーから、現在時刻より **1 時間（60 分）以上先** の開始日時を選択します。
2. **枠長の選択**: **`30分` / `45分` / `60分` / `90分` / `120分`** から選択します。
3. **登録の確定**: 確認カードで日時・枠長・自動締切時刻（開始 1 時間前）を確認し、**「登録を確定する」** をタップします。

登録が確定すると、同じ希望日のキャンセル待ち登録者（登録順の上位 3 名、既定 `REFILL_NOTIFY_LIMIT=3`）へ自動で Push 案内が送信され、開始 1 時間前の自動締切タスクも自動で予約されます。

接続・初期設定が終わったら、[実機確認チェックリスト](./line-e2e-checklist.md) に沿って実機 LINE で一気通貫の動作確認を行ってください。

---

## 9. 本番環境（prod）の基盤構築・デプロイ運用

本番環境（`main` ブランチ対象）は、基盤（Terraform）とアプリ（Cloud Run）を分離して安全に運用します。

### 9-1. 本番 Terraform（手動承認フロー）

本番インフラ定義は [`infra/envs/prod/`](../infra/envs/prod/README.md) で管理しています。対象は Firestore `(default)` データベース（`prevent_destroy = true`）・3 コレクション（`webhookEvents` / `applications` / `conversationStates`）の `expiresAt` TTL ポリシー・Cloud Tasks キュー `refill-prod-line-receipts`・シークレットの入れ物 `line-channel-secret`・ワーカー用 SA `refill-line-worker`・OIDC 配信用 SA `refill-line-dispatch`・最小権限 IAM です。

- 本番への `terraform apply` は GitHub Actions の自動実行には含めず、**手動承認フロー**で実施します。
- PR レビュー時の plan 確認コマンド（prod 読み取り資格と Terraform 1.9.8・`gh`・`jq` を使用）:

```sh
terraform -chdir=infra/envs/prod fmt -check
./scripts/plan-prod.sh
```

- 初回構築時の手順（`receipt_worker_service_name` の 2 段階設定を含む）は [infra/envs/prod/README.md](../infra/envs/prod/README.md) を参照してください。

### 9-2. 本番アプリデプロイ（`.github/workflows/deploy-prod.yml`）

本番の公開サービスおよび非公開ワーカーのデプロイは [`.github/workflows/deploy-prod.yml`](../.github/workflows/deploy-prod.yml) で実行します。

- **トリガー**: `main` ブランチへの PR マージ（`push`）または `main` 先頭リビジョンに対する `workflow_dispatch`。
- **承認ゲート**: GitHub の **`prod` Environment**（`main` ブランチ限定ポリシー・手動承認必須・WIF 認証）を通過してから `release` ジョブが実行されます。
- **GitHub `prod` Environment に設定する変数・シークレット**:
  - Variables: `GCP_PROJECT_ID`、`GCP_REGION`、`PROD_CLOUD_RUN_SERVICE`、`PROD_WORKER_SERVICE`、`LINE_WORKER_URL`、任意で `LINE_TASK_QUEUE`（既定 `refill-prod-line-receipts`）・`LINE_TASK_SERVICE_ACCOUNT`（既定 `refill-line-dispatch@<GCP_PROJECT_ID>.iam.gserviceaccount.com`）・`PROD_LINE_SECRET_VERSION`（`default` チャネルの版固定用）
  - Secrets: `GCP_WORKLOAD_IDENTITY_PROVIDER`、`GCP_SERVICE_ACCOUNT`
- **実行シーケンス**:
  1. [`scripts/deploy-prod.sh`](../scripts/deploy-prod.sh): コミット済みの `GITHUB_SHA` ソースから公開サービス（`PROD_CLOUD_RUN_SERVICE`、SA `refill-runtime`、ビルド SA `refill-build`、`APP_ENV=prod`）をデプロイ。`--update-env-vars` / `--update-secrets` のみを使うため、店舗別の `LINE_TENANT_SECRET_*` 参照は破壊しません。
  2. [`scripts/deploy-prod-worker.sh`](../scripts/deploy-prod-worker.sh): 公開サービスと**同一の immutable image digest（`@sha256:...`）**を使って非公開ワーカー（`PROD_WORKER_SERVICE`、SA `refill-line-worker`、`--ingress=internal --invoker-iam-check`、`REFILL_SERVICE_ROLE=line-receipt-worker`、`APP_ENV=prod`）をデプロイ。店舗別の `LINE_TENANT_ACCESS_TOKEN_*` や `LINE_TENANT_STAFF_USER_IDS_*` はそのまま保持されます。
  3. 公開サービスの `latestReadyRevisionName` 一致確認および `scripts/check-health.sh` による `/health`（HTTP 200・`{"status":"ok"}`）確認。

### 9-3. 非公開ワーカーの運用パラメータ（任意調整）

非公開ワーカーでは以下の環境変数を調整できます（既定値のままで運用可能です）。

| 環境変数 | 既定値 | 役割 |
| --- | --- | --- |
| `REFILL_NOTIFY_LIMIT` | `3` | キャンセル枠登録時および次バッチ自動 Push で 1 回に案内を送る人数（正の整数） |
| `APPLICATION_REVIEW_TIMEOUT_MINUTES` | `30` | スタッフが応募確認カードに無回答の場合、次の応募者へ自動繰り上げするまでの分数（正の整数。未設定時は `APPLICATION_TIMEOUT_MINUTES` も参照） |

---

## 10. 利用終了時の後片付け

テスト終了や店舗の解約などで接続を解除する際は、以下の順で参照と設定を外します（`<GCP_PROJECT_ID>`・`<PUBLIC_SERVICE>`・`<WORKER_SERVICE>` は対象環境に合わせて置き換えてください）。

1. **公開サービスから店舗の Secret 参照を解除する**

```sh
# demo-salon の例（LINE_TENANT_SECRET_<ID大文字・_> に置き換えてください）
gcloud run services update '<PUBLIC_SERVICE>' \
  --project='<GCP_PROJECT_ID>' \
  --region="$GCP_REGION" \
  --remove-secrets='LINE_TENANT_SECRET_DEMO_SALON'
```

2. **非公開ワーカーからアクセストークン参照とスタッフ ID 環境変数を解除する**

```sh
gcloud run services update '<WORKER_SERVICE>' \
  --project='<GCP_PROJECT_ID>' \
  --region="$GCP_REGION" \
  --remove-secrets='LINE_TENANT_ACCESS_TOKEN_DEMO_SALON' \
  --remove-env-vars='LINE_TENANT_STAFF_USER_IDS_DEMO_SALON'
```

3. **LINE 側の設定を停止する**
   - LINE Developers コンソールの対象チャネルで **「Webhook の利用（Use webhook）」をオフ** にします。
   - 必要に応じて既定リッチメニューの解除・削除、およびチャネルアクセストークンの失効を行います。
4. **不要になった Secret Manager シークレットと Firestore データを整理する（任意）**
   - 対象店舗を再利用しない場合は、`line-tenant-secret-<店舗ID>` と `line-tenant-access-token-<店舗ID>` のバージョン無効化またはシークレット削除を GCP コンソール／`gcloud secrets` で実施してください。
   - Firestore の `tenants/<店舗ID>` 配下の業務データ（`slots`・`menus`・`waitlists`・`waitlistProfiles`・`refillDispatches`・`waitlistGuards`）は自動削除されません。必要に応じて保管方針に従って整理してください（`webhookEvents`・`applications`・`conversationStates` は TTL ポリシーにより `expiresAt` 経過後 24 時間以内に自動削除されます）。
