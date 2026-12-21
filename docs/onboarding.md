# 新店舗の導入手順（LIFF 駆動・staging / prod オンボーディング・本番運用）

新しい店舗の公式 LINE アカウントを refill-ai（staging または prod）へ接続し、LIFF 画面の開通・スタッフ登録・疎通確認まで完了させる手順です。

refill-ai は **Webhook を使わない純粋な「LIFF 駆動（LIFF Web 画面 ＋ 公式 LINE の Push 送信のみ）」** 構成です。お店の予約台帳にも、既存公式 LINE の Webhook・Lステップ等の外部ツール・手動チャット・自動応答にも一切干渉せず、**既存公式 LINE のリッチメニューや案内導線に LIFF URL を 1 つ置くだけ**で後付け導入できます（専用リッチメニューの登録は任意です）。

> 本手順書では機密値・実在のユーザー ID・個人情報を記載せず、すべて `<...>` 形式のプレースホルダで表記しています。実際の値は実行する端末上で入力・設定してください。

---

## 1. 事前準備

### 1-1. 店舗 ID の決め方と命名規則

店舗 ID は以下の規則に従います（`src/data/types.ts`・`scripts/onboard-tenant.sh`・`scripts/check-tenant.mjs` 共通）。

- **形式**: 小文字英字で始まる **48 文字以内** の英小文字・数字・ハイフン（`^[a-z][a-z0-9-]{0,47}$`）
- **使用不可**: `default`（予約 ID のため、`scripts/onboard-tenant.sh` では拒否されます）
- **命名例**: `demo-salon`、`salon-a`、`shop-01-tokyo`

店舗 ID を `<店舗ID>` とすると、各 URL・リソース名・環境変数名は次のように決まります（例: `demo-salon` の場合、大文字＋アンダースコア変換後は `DEMO_SALON`）。

| 項目 | 命名規則 | `demo-salon` の例 |
| --- | --- | --- |
| 本番公開ベース URL | `https://akiume.sagaraka.jp` | `https://akiume.sagaraka.jp` |
| LIFF Endpoint URL（prod） | `https://akiume.sagaraka.jp/liff/<店舗ID>` | `https://akiume.sagaraka.jp/liff/demo-salon` |
| LIFF Endpoint URL（staging） | `<staging の公開ベース URL>/liff/<店舗ID>` | `<staging の公開ベース URL>/liff/demo-salon` |
| お客さま用 LIFF URL（登録／画面内タブで確認・解除可） | `https://liff.line.me/<LIFF_ID>?tab=register` | `https://liff.line.me/<LIFF_ID>?tab=register` |
| お客さま用 LIFF URL（確認・解除タブ直接表示） | `https://liff.line.me/<LIFF_ID>?tab=manage` | `https://liff.line.me/<LIFF_ID>?tab=manage` |
| スタッフ管理 LIFF URL（管理者限定エリアで共有） | `https://liff.line.me/<LIFF_ID>?view=admin` | `https://liff.line.me/<LIFF_ID>?view=admin` |
| Secret Manager（Push 用長期アクセストークン） | `line-tenant-access-token-<店舗ID>` | `line-tenant-access-token-demo-salon` |
| 公開＆ワーカー共通 Secret 参照（トークン） | `LINE_TENANT_ACCESS_TOKEN_<ID大文字・_>` | `LINE_TENANT_ACCESS_TOKEN_DEMO_SALON` |
| 公開＆ワーカー共通環境変数（LIFF ID） | `LINE_TENANT_LIFF_ID_<ID大文字・_>` | `LINE_TENANT_LIFF_ID_DEMO_SALON` |
| 公開＆ワーカー共通環境変数（スタッフ ID） | `LINE_TENANT_STAFF_USER_IDS_<ID大文字・_>` | `LINE_TENANT_STAFF_USER_IDS_DEMO_SALON` |

> 補足: LINE ログインチャネル ID は通常 `LINE_TENANT_LIFF_ID_<ID>` のハイフン前数値部分から自動で解決されます。例外的に別指定が必要な場合のみ `LINE_TENANT_LOGIN_CHANNEL_ID_<ID大文字・_>` を設定できます。

### 1-2. 必要なツール・権限と環境変数

作業端末に以下を用意してください。

- **Node.js 22.x**、`bash`、`curl`、`gcloud` CLI
- リポジトリの依存パッケージ（任意の `scripts/setup-richmenu.mjs` が画像生成パッケージを使用します）
- **GCP 権限**（対象環境のプロジェクト上）:
  - Secret Manager: シークレットの作成・バージョン追加・IAM ポリシー設定・バージョン読み取り
  - Cloud Run: 公開サービスおよび非公開ワーカーの参照（`describe`）・更新（`update`）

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

# 4. 手順 2 の LIFF Endpoint URL に使う staging の Cloud Run 公開 URL を確認
gcloud run services describe "$STAGING_CLOUD_RUN_SERVICE" \
  --project="$STAGING_GCP_PROJECT_ID" \
  --region="$GCP_REGION" \
  --format='value(status.url)'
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

# 4. 手順 2 の LIFF Endpoint URL と手順 6 の疎通確認に使う本番公開ベース URL を設定
export PROD_BASE_URL='https://akiume.sagaraka.jp'
```

> ヒント: GitHub リポジトリの `staging` / `prod` Environment へ参照権限がある場合は、`gh variable list --repo yuto90/refill-ai --env staging`（または `--env prod`）でプロジェクト ID・リージョン・サービス名の設定を確認できます。

### 1-3. 初回環境構築時の Firestore / Cloud Tasks IAM 権限確認（補足）

staging や新規環境を初めて構築した直後に Firestore 読み書きや Cloud Tasks 投入で `PERMISSION_DENIED` が発生しないよう、以下の実行サービスアカウント権限が対象プロジェクト・リソースに付与されていることを確認してください（`prod` は `infra/envs/prod/iam.tf` の Terraform で管理されますが、`staging` は Terraform 外で初回ブートストラップするため手動確認が必要です）。

| 対象リソース | ロール | 付与先サービスアカウント（staging 例 / prod 例） | 用途 |
| --- | --- | --- | --- |
| GCP プロジェクト（Firestore） | `roles/datastore.user` | 公開 SA（`refill-runtime`）およびワーカー SA（`refill-smoke-worker` / `refill-line-worker`） | `tenants/<店舗ID>` 配下の読み書き |
| Cloud Tasks キュー（`refill-staging-smoke` / `refill-prod-line-receipts`） | `roles/cloudtasks.enqueuer` | 公開 SA（`refill-runtime`）およびワーカー SA（`refill-smoke-worker` / `refill-line-worker`） | 少人数 Push・タイムアウト・自動締切タスクの投入 |
| OIDC 配信用 SA（`refill-smoke-dispatch` / `refill-line-dispatch`） | `roles/iam.serviceAccountUser` | 公開 SA・ワーカー SA、および Cloud Tasks サービスエージェント（`service-<PROJECT_NUMBER>@gcp-sa-cloudtasks.iam.gserviceaccount.com`） | タスク実行時の OIDC トークン発行・委任 |
| 非公開ワーカー Cloud Run サービス | `roles/run.invoker` | OIDC 配信用 SA（`refill-smoke-dispatch` / `refill-line-dispatch`） | 内部ワーカーの `/internal/*` 呼び出し |
| 公開 Cloud Run サービス | `roles/run.invoker` | `allUsers` | LIFF HTML・LIFF API・`/health` の公開 |

> 補足: 店舗登録時に `scripts/onboard-tenant.sh` が追加作成する店舗別 Secret（`line-tenant-access-token-<店舗ID>`）への `roles/secretmanager.secretAccessor` は、公開 SA・ワーカー SA 双方へスクリプトが自動付与します。

---

## 2. LINE Developers のセットアップ

以下の 3 ステップで、Push 送信用の長期アクセストークンと LIFF アプリを用意します。

### 2-1. 公式アカウント（Messaging API チャネル）の長期アクセストークン発行

1. [LINE Official Account Manager](https://manager.line.biz/) にログインし、対象店舗の LINE 公式アカウントを作成（または既存アカウントを選択）します。
2. 対象アカウントの **「設定」→「Messaging API」** で Messaging API を有効化し、紐づく **プロバイダー名** を控えます（Lステップ等で既に有効化済みの場合は、そのままのプロバイダーを使います）。
3. [LINE Developers コンソール](https://developers.line.biz/console/) を開き、対象プロバイダー配下の Messaging API チャネルを選択します。
4. **「Messaging API 設定（Messaging API）」** タブ下部の **「チャネルアクセストークン（長期）」** で **「発行（Issue）」** をクリックし、発行されたトークンを控えます。

> **重要（既存公式 LINE に干渉しません）**
> - **Webhook URL の設定・オン/オフ変更・応答設定の変更・チャネルシークレットの登録はすべて不要です。**
> - 既存の公式 LINE で運用している外部ツールの Webhook、Lステップ、自動応答、手動チャットはそのまま維持してください。

### 2-2. 同一プロバイダー配下での LINE ログインチャネル作成と公式アカウントリンク

1. LINE Developers コンソールで、手順 2-1 の Messaging API チャネルと **必ず同じプロバイダー** を選択します。
2. **「新規チャネル作成」→「LINE ログイン（LINE Login）」** を選択し、アプリタイプに **「ウェブアプリ」** をチェックしてチャネルを作成します。
3. 作成した LINE ログインチャネルの **「チャネル基本設定（Basic settings）」** タブを開き、**「リンクされた LINE 公式アカウント（Linked LINE Official Account）」** に手順 2-1 の公式アカウントを設定します。
4. 同じチャネルのステータスを **「公開（Published）」** に切り替えます（開発中のままだとチャネル管理者以外のユーザーは LIFF を開けません）。

> **なぜ同一プロバイダーが必須か**
> LINE の仕様上、ユーザー ID はプロバイダー単位で発行されます。Messaging API チャネルと LINE ログインチャネルを **同一プロバイダー配下** に揃えることで、LIFF ID トークンに含まれる `sub` と Messaging API の Push 送信先 `userId` が一致します（別プロバイダーで作成すると、お客さま・スタッフへの Push 通知が届きません）。

### 2-3. LIFF アプリの作成

1. 手順 2-2 で作成した LINE ログインチャネルの **「LIFF」** タブを開き、**「追加（Add）」** をクリックします。
2. 以下のように設定して保存します。
   - **LIFF アプリ名**: 店舗で分かりやすい名前（例: `キャンセル待ち`）
   - **サイズ（Size）**: `Full`（推奨）または `Tall`
   - **エンドポイント URL（Endpoint URL）**
     - **prod の新規店舗**では、初回登録時から `https://akiume.sagaraka.jp/liff/<店舗ID>` を指定します。
     - **staging** では、手順 1-2 で確認した staging の Cloud Run 公開 URL に `/liff/<店舗ID>` を付けて指定します。staging の既存 LIFF Endpoint URL とリッチメニューは独自ドメインへの切り替え対象外です。
   - **Scope**: **`openid`** に必ずチェックを入れる（`profile` は不要）
   - **ボットリンク機能（Add friend option）**: `On (Aggressive)` または `On (Normal)`（未友だちのお客さまにも公式アカウントの友だち追加を案内できます）
3. 作成後に発行される **LIFF ID**（形式: `<数字>-<英数字>`、例: `2000000000-AbCdEfGh`）を控えます。

#### 補足：既存の本番 LIFF を独自ドメインへ切り替える場合

1. LINE Developers で対象の本番店舗に対応する LIFF アプリを特定し、LIFF ID と変更前の Endpoint URL を控えます。切り替え前に、対象店舗の ID で手順 6 の `prod` 用 `scripts/check-tenant.mjs` を実行します。`--project` に対象の本番 GCP プロジェクト、`--public-service` に本番の公開 Cloud Run サービス、`--base-url` に `https://akiume.sagaraka.jp` を指定します。
   - チェック項目 2 と 6 がともに `PASS` であることを確認します。`https://akiume.sagaraka.jp/liff/<店舗ID>` が HTTP 200 を返し、項目 2 に表示される HTML 埋め込み LIFF ID が、項目 6 に表示される本番公開サービスの `LINE_TENANT_LIFF_ID_<ID>` と LINE Developers で控えた LIFF ID の両方に一致したら、切り替えに進みます。
2. LINE Developers で対象 LIFF アプリの Endpoint URL を `https://akiume.sagaraka.jp/liff/<店舗ID>` に更新します。配布済みの `https://liff.line.me/<LIFF_ID>` リンクを引き続き使います。
3. 既存のリッチメニューまたは配布済み LIFF リンクから LINE 内で開き、表示ホストが `akiume.sagaraka.jp` であることを確認します。管理されたテスト店舗・テストアカウントでログインとキャンセル待ち登録を確認し、異常時は控えておいた Endpoint URL に戻します。

---

## 3. `scripts/onboard-tenant.sh` による店舗登録

`scripts/onboard-tenant.sh` は、以下の設定を公開サービス・非公開ワーカー双方へまとめて反映します。

- Secret Manager への Push 用長期チャネルアクセストークン（`line-tenant-access-token-<店舗ID>`）登録（レプリカリージョン: `GCP_SECRET_LOCATION`、既定 `asia-northeast1`）
- 公開サービス実行 SA・非公開ワーカー実行 SA の **双方** への `roles/secretmanager.secretAccessor` 付与
- 公開サービス・非公開ワーカーの **双方** への以下設定（`--update-secrets` / `--update-env-vars` のみ使用し、他店舗の設定は維持）:
  - `LINE_TENANT_ACCESS_TOKEN_<ID>`（数値版固定の Secret 参照）
  - `LINE_TENANT_LIFF_ID_<ID>`（`--liff-id` で指定した LIFF ID）
  - `LINE_TENANT_STAFF_USER_IDS_<ID>`（`--staff-ids` 指定時、最大 5 名）

### 実行コマンド

#### staging の場合（既定は `--env staging`）

```sh
bash scripts/onboard-tenant.sh --env staging \
  --liff-id '<LIFF_ID>' \
  "$TENANT_ID"
```

#### prod の場合（`--env prod` の明示指定が必須）

```sh
bash scripts/onboard-tenant.sh --env prod \
  --project "$PROD_GCP_PROJECT_ID" \
  --region "$GCP_REGION" \
  --public-service "$PROD_CLOUD_RUN_SERVICE" \
  --worker-service "$PROD_WORKER_SERVICE" \
  --liff-id '<LIFF_ID>' \
  "$TENANT_ID"
```

実行すると非表示プロンプトが表示されます。手順 2-1 で発行した **Push 用の長期チャネルアクセストークン** を貼り付けて Enter を押してください（画面には表示されません）。

> - セキュリティ上、アクセストークンはコマンド引数（`--token` 等）では指定できません。非対話実行時は標準入力（1 行）から渡します。
> - スタッフの LINE ユーザー ID が最初から分かっている場合は、`--staff-ids '<STAFF_USER_ID_1>,<STAFF_USER_ID_2>'` を付けて同時登録もできます（最大 5 名）。
> - アクセストークンをローテーションしたい場合や LIFF ID を変更したい場合は、同じコマンドを再実行すれば新しい数値版・環境変数で安全に上書きされます（`--staff-ids` を省略した場合、既存のスタッフ ID 設定はそのまま保持されます）。
> - prod 実行時に `staging` / `stg` / `smoke` を含むプロジェクト名・サービス名・URL を渡した場合（および staging 実行時に `prod` / `production` を含む名称を渡した場合）は誤爆防止エラーで停止します。

---

## 4. スタッフ ID の取得と登録（最大 5 名）

スタッフ管理画面の操作とスタッフ向け Push 通知（お客さまからの応募確認カード・開始 1 時間前の自動締切通知）を有効にするため、スタッフの LINE ユーザー ID を公開サービス・非公開ワーカー双方へ登録します。

1. **スタッフ本人に管理 LIFF URL を開いてもらう**
   - スタッフの個人 LINE から対象店舗の公式 LINE を友だち追加したうえで、次の管理 LIFF URL を開きます。
     ```text
     https://liff.line.me/<LIFF_ID>?view=admin
     ```
   - スタッフ管理画面もお客さま画面と共通の LIFF アプリを使います。本番の管理 LIFF URL は `https://akiume.sagaraka.jp/liff/<店舗ID>` を Endpoint URL に設定した LIFF ID を使って作成します。
   - スタッフ未登録の状態では管理操作はブロックされ、画面に **「スタッフ権限が未登録です」** と **「自分のスタッフ ID」** および **「スタッフ ID をコピー」** ボタンが表示されます。
   - スタッフに **「スタッフ ID をコピー」** を押してもらい、表示された ID を店舗管理者へ共有してもらいます（最大 5 名まで登録可）。
2. **`--staff-ids-only` モードで公開サービス・非公開ワーカー双方へ登録する**
   - 集めた ID をカンマ区切り（1〜5 名）で指定して実行します。このモードでは Secret Manager やアクセストークン参照・LIFF ID は変更せず、公開サービス・非公開ワーカー双方の `LINE_TENANT_STAFF_USER_IDS_<ID大文字・_>` のみ更新します。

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
  --public-service "$PROD_CLOUD_RUN_SERVICE" \
  --worker-service "$PROD_WORKER_SERVICE" \
  "$TENANT_ID" \
  --staff-ids-only \
  --staff-ids '<STAFF_USER_ID_1>,<STAFF_USER_ID_2>'
```

3. **登録確認とスタッフ管理 URL の共有・保管（標準運用）**
   - 反映後、登録したスタッフが再度 `https://liff.line.me/<LIFF_ID>?view=admin` を開くと **「スタッフ管理メニュー」**（`枠登録` / `日別状況` / `メニュー管理`）が表示されます。
   - **標準運用**: お客さま画面（`?tab=register` / `?tab=manage` / `?view=apply`）には誤操作防止・本番運用統一のため、スタッフ管理画面へのリンクを一切表示しません。スタッフ管理 URL（`https://liff.line.me/<LIFF_ID>?view=admin`）は、**公式 LINE 管理者だけが見られるエリア（LINE Official Account Manager の管理側・管理者向けメモ・社内ブックマーク等）** に記載・共有し、スタッフはそこから管理画面へアクセスします（お客さま応募時の確認 Push カードからはそのまま応募確認画面 `?view=admin-review&...` を開けます）。

> スタッフを追加・削除・入れ替えしたい場合は、有効にしたい全員分の ID をカンマ区切り（1〜5 名）で指定して同じコマンドを再実行してください。

---

## 5. 導線の設置（URL 設置 ／ 任意で専用リッチメニュー登録）

### 5-1. 既存のリッチメニュー・Lステップ等を使っている店舗（推奨・上書き不要）

既存のリッチメニューや Lステップを運用している店舗では、**リッチメニューを上書きする必要はありません**。既存リッチメニューの空きボタン、あいさつメッセージ、Lステップのリンク、店舗サイト等に以下の LIFF URL を 1 つ貼るだけで導入できます（LIFF 画面内のタブで「キャンセル待ち登録」と「確認・解除」を切り替えられます）。

- **お客さま用（標準・画面内タブで登録／確認・解除を切替）**: `https://liff.line.me/<LIFF_ID>?tab=register`
- **お客さま用（確認・解除タブを直接開きたい場合）**: `https://liff.line.me/<LIFF_ID>?tab=manage`
- **スタッフ：店舗管理メニュー**（※お客さま画面にはリンクを出しません。**公式 LINE 管理者だけが見られるエリア（LINE Official Account Manager の管理側・管理者向けメモ等）** に記載・共有してアクセスします）: `https://liff.line.me/<LIFF_ID>?view=admin`

### 5-2. 任意導入：`scripts/setup-richmenu.mjs` による店舗別リッチメニュー登録（1 ボタン構成）

専用のリッチメニューを用意したい店舗向けに、LIFF URI 型の **1 ボタン構成（全面 1 エリア）** リッチメニューを登録して全ユーザーの既定に設定するスクリプトを用意しています。LIFF 画面内で「キャンセル待ち登録」と「確認・解除」をタブ切り替えできるため、リッチメニューはシンプルな 1 ボタンです。

- 全面 1 ボタン（`bounds: { x: 0, y: 0, width: 2500, height: 843 }`）: **「キャンセル待ち」**（`type: uri`、`https://liff.line.me/<LIFF_ID>?tab=register`）
- チャットバー表示: **「メニュー」**

LIFF ID は `--liff-id <LIFF_ID>` または環境変数 `LINE_TENANT_LIFF_ID_<ID大文字・_>`（`default` の場合は `LINE_LIFF_ID`）から指定します。アクセストークンはコマンド引数では渡せず、環境変数 `LINE_TENANT_ACCESS_TOKEN_<ID大文字・_>` から読み込みます。以下は `TENANT_ID='demo-salon'` の例です。

#### 画像の事前プレビュー（任意・LINE API 呼び出しなし）

```sh
node scripts/setup-richmenu.mjs \
  --tenant "$TENANT_ID" \
  --liff-id '<LIFF_ID>' \
  --store-name '<店舗名>' \
  --color '#1E6B52' \
  --dry-run \
  --out /tmp/richmenu.png
```

生成された `/tmp/richmenu.png`（2500x843・1MB 以下・1 ボタンデザイン）と標準出力の 1 エリア URI 定義 JSON を確認し、問題なければ次のいずれかで登録します。

#### 店舗名・テーマ色を指定して自動生成＆登録

`--store-name` は 60 文字以内、`--color` は `#RRGGBB` 形式（省略時の既定値は `#1E6B52`）です。

```sh
# demo-salon の例（他店舗では LINE_TENANT_ACCESS_TOKEN_<ID大文字・_> に置き換えてください）
LINE_TENANT_ACCESS_TOKEN_DEMO_SALON=$(
  gcloud secrets versions access latest \
    --secret="line-tenant-access-token-${TENANT_ID}" \
    --project='<GCP_PROJECT_ID>'
) node scripts/setup-richmenu.mjs \
  --tenant "$TENANT_ID" \
  --liff-id '<LIFF_ID>' \
  --store-name '<店舗名>' \
  --color '#1E6B52'
```

#### 自前の PNG / JPEG 画像を指定して登録する場合

自前画像の条件: **PNG または JPEG**、**1MB 以下**、**幅 800〜2500px**、**高さ 250px 以上**、**アスペクト比（幅 / 高さ）1.45 以上**。画像全面（1 エリア）が **「キャンセル待ち」**（`https://liff.line.me/<LIFF_ID>?tab=register`）の LIFF URI として割り当てられます。

```sh
LINE_TENANT_ACCESS_TOKEN_DEMO_SALON=$(
  gcloud secrets versions access latest \
    --secret="line-tenant-access-token-${TENANT_ID}" \
    --project='<GCP_PROJECT_ID>'
) node scripts/setup-richmenu.mjs \
  --tenant "$TENANT_ID" \
  --liff-id '<LIFF_ID>' \
  --image ./custom-richmenu.png
```

> 再実行時は、新しいリッチメニューを既定に設定した後に、このスクリプトが以前作成した対象店舗の旧リッチメニュー（内部名 `refill-ai:<店舗ID>`）のみ自動削除します。スクリプト外で作成したリッチメニューは削除しません。

---

## 6. `scripts/check-tenant.mjs` で疎通確認（7 項目）

公開サービス・非公開ワーカー・LINE API の設定が一通り正しく反映されているか、7 項目を一括チェックします。

#### staging の場合

```sh
node scripts/check-tenant.mjs --env staging "$TENANT_ID"
```

#### prod の場合

手順 1-2 で設定した `PROD_BASE_URL`（`https://akiume.sagaraka.jp`）を使い、公開画面と API を独自ドメイン経由で確認します。

```sh
node scripts/check-tenant.mjs --env prod \
  --project "$PROD_GCP_PROJECT_ID" \
  --region "$GCP_REGION" \
  --public-service "$PROD_CLOUD_RUN_SERVICE" \
  --worker-service "$PROD_WORKER_SERVICE" \
  --base-url "$PROD_BASE_URL" \
  "$TENANT_ID"
```

### チェック項目と判定の見方

| # | チェック項目 | FAIL / SKIP 時の主な確認先 |
| --- | --- | --- |
| 1 | 公開 `/health` (HTTP 200) | 公開サービス名・プロジェクト ID・公開サービスの稼働状況 |
| 2 | 公開 `GET /liff/<店舗ID>` (HTTP 200・HTML／LIFF ID 埋込) | 対象環境の公開ベース URL と手順 3 の `LINE_TENANT_LIFF_ID_<ID>` 反映状況 |
| 3 | 公開 `GET /api/liff/<店舗ID>/me` 無認証 (HTTP 401) | 公開サービスのルーティング・`--base-url` / `STAGING_BASE_URL`（staging の Cloud Run 公開 URL） / `PROD_BASE_URL`（`https://akiume.sagaraka.jp`） |
| 4 | アクセストークン有効性 (`GET /v2/bot/info`) | 長期チャネルアクセストークンの発行漏れ・入力ミス・Secret Manager 権限 |
| 5 | 既定リッチメニュー設定確認 (`GET /v2/bot/user/all/richmenu`・URI 型) | 手順 5-2 の実行結果。専用リッチメニューを使わない店舗では未設定 `[SKIP]` 警告で問題なし |
| 6 | 公開＆ワーカー双方の `LINE_TENANT_LIFF_ID_<ID>` 一致 | 手順 3 の `onboard-tenant.sh --liff-id` 再実行（公開・ワーカー双方のズレ解消） |
| 7 | 公開＆ワーカー双方の `LINE_TENANT_STAFF_USER_IDS_<ID>` 設定・一致 | 手順 4 の `--staff-ids-only` 実行（未設定時は `[SKIP]` 警告、不一致時は `[FAIL]`） |

- **完了の目安**:
  - 専用リッチメニュー＋スタッフ ID まで登録済みの場合: **`結果: PASS 7 / FAIL 0 / SKIP 0`**（終了コード `0`）
  - 既存リッチメニュー運用（項目 5 が未設定で `[SKIP]`）の場合: **`FAIL 0`**（終了コード `0`）であれば接続完了です。
- **補足**: `--base-url` や環境変数で公開ベース URL を指定していない場合は、プロジェクト ID とサービス名を使って `gcloud` から Cloud Run の公開 URL を取得します。Secret 値・両サービスの環境変数も `gcloud` 経由で取得し、アクセストークンやスタッフユーザー ID などの機密値は出力時に自動で `[REDACTED]` マスクされます。

---

## 7. スタッフによる初期確認・メニュー登録（任意）とキャンセル枠登録

登録済みスタッフの LINE から、**公式 LINE 管理者だけが見られるエリア（LINE Official Account Manager の管理側・管理者向けメモ等）** に記載・共有した管理 LIFF URL（`https://liff.line.me/<LIFF_ID>?view=admin`）を開くと、**「スタッフ管理メニュー」**（`枠登録` / `日別状況` / `メニュー管理`）が表示されます（お客さま画面からは管理画面へのリンクを出さない運用です）。

### 7-1. メニュー設定の方針を選ぶ（登録なし／登録あり両対応）

- **メニュー未登録（0 件）のまま運用する場合**: メニューを 1 件も登録しなくてもそのまま運用できます。お客さまはキャンセル待ち登録画面で「ご希望の施術内容」を自由記述（1〜200 文字）で入力します。
- **店舗独自のメニューを選択式で使う場合**: 管理画面の **「メニュー管理」** タブを開き、メニュー名（1〜40 文字）と所要時間（15〜480 分の整数、ボタン `30分` / `45分` / `60分` / `90分` / `120分` または直接入力）を指定して **「メニューを追加」** をタップします。

> 店舗メニューを登録している場合、キャンセル枠登録時に指定した枠長に収まるメニュー（所要時間 ≦ 枠長）のキャンセル待ち登録者へ Push お知らせが届きます。休止にしたいメニューは各行の **「休止にする」** / **「受付中にする」** で切り替えられます。

### メニューの初回一括登録（運営代行）

導入時の初期設定の手間を省くため、運営代行を希望した店舗に限り、**メニューが 0 件の初回 1 回だけ** CLI スクリプト（`scripts/import-menus.mjs`）でメニューを一括登録できます。本番アプリには LLM やスクレイピング機能を持たせず、下書き作成は運営の手元のみで行います。

#### 運用の流れ

1. **メニュー資料の受け取り**: 店舗からメニュー表の写真・ホットペッパー等のスクショ・PDF・文章などを受け取ります。
2. **AI で `menu.json` 下書きを作成**: [`docs/menu-draft-prompt.md`](./menu-draft-prompt.md) のプロンプトを使い、受け取った資料から JSON 配列の下書きを作成します。
3. **要確認項目の確認・確定**: 所要時間や単価が読み取れなかった項目・所要時間に幅がある項目・期間限定クーポン扱いなどの要確認箇所（`needs_review` 等）を店舗へ確認し、`menu.json` を確定させます。
4. **CLI で初回一括登録を実行**: ADC ログインとビルドを済ませたうえで、対象環境・店舗 ID・確定した JSON ファイルを指定して実行します。

```sh
# 初回のみ：ADC ログインとビルド
gcloud auth application-default login
npm ci && npm run build

# staging へ初回一括登録（STAGING_GCP_PROJECT_ID を設定済みの場合。--project で明示指定も可）
npm run menu:import -- --env staging --store '<店舗ID>' --file menu.json

# prod へ初回一括登録（PROD_GCP_PROJECT_ID を設定済みの場合。--project で明示指定も可）
npm run menu:import -- --env prod --store '<店舗ID>' --file menu.json
```

5. **登録後の運用**: 以降のメニュー追加・修正・単価変更・休止／再開は、店舗スタッフが管理 LIFF（**「メニュー管理」** タブ）から直接行います（**運営による一括登録代行は初回 1 回のみ**です）。

> **安全ガードと仕様**
> - すでにメニューが 1 件以上登録されている店舗では、「初回専用です。追加・修正は管理画面から行ってください」と表示して何も登録せず終了します（`--force` などの強制上書きオプションはありません）。
> - 存在しない店舗 ID や、入力 JSON に 1 件でも不正（空名・41 文字以上・所要時間が 15〜480 の整数以外・単価が 0〜1,000,000 の整数以外・メニュー名重複など）がある場合は、該当行と理由を一覧表示し 1 件も登録しません。
> - 登録前に店舗 ID・環境・現在の登録件数（`0件`）・登録予定一覧を表示し、`y` 入力で 1 回のトランザクションで全件一括登録します（確認を省略する場合は `--yes` を指定）。
> - 下書きに残った `needs_review` や `source_text` などの未知キーは登録データから自動除外され、警告として表示されます。

### 7-2. キャンセル枠の登録方法

キャンセルが発生したら、管理画面の **「枠登録」** タブから以下を選択して登録します。

1. **日付（カレンダー選択）**・**開始時刻**: 現在時刻より **1 時間（60 分）以上先** の開始日時を選択します。
2. **枠長（分）**: **`30分` / `45分` / `60分` / `90分` / `120分`** のボタン、または 15〜480 分の整数で指定します。
3. **「キャンセル枠を登録して募集開始」** をタップします。

登録が確定すると、同じ希望日の条件に合うキャンセル待ち登録者（登録順の上位 3 名、既定 `REFILL_NOTIFY_LIMIT=3`）へ自動で空き枠案内（LIFF 応募 URL 付き Flex カード）が Push 送信され、開始 1 時間前の自動締切タスクも自動で予約されます。

接続・初期設定が終わったら、[実機確認チェックリスト](./line-e2e-checklist.md) に沿って実機 LINE で一気通貫の動作確認を行ってください。
本番の新規店舗では、配布用 LIFF URL から開いたキャンセル待ち画面の表示ホストが `akiume.sagaraka.jp` であることも確認します。

---

## 8. 本番環境（prod）の基盤構築・デプロイ運用

本番環境（`main` ブランチ対象）は、基盤（Terraform）とアプリ（Cloud Run）を分離して安全に運用します。

### 8-1. 本番 Terraform（手動承認フロー）

本番インフラ定義は [`infra/envs/prod/`](../infra/envs/prod/README.md) で管理しています。対象は Firestore `(default)` データベース（`prevent_destroy = true`）・`applications` コレクショングループの `expiresAt` TTL ポリシー・Cloud Tasks キュー `refill-prod-line-receipts`・ワーカー用 SA `refill-line-worker`・OIDC 配信用 SA `refill-line-dispatch`・最小権限 IAM です。

- 本番への `terraform apply` は GitHub Actions の自動実行には含めず、**手動承認フロー**で実施します。
- PR レビュー時の plan 確認コマンド（prod 読み取り資格と Terraform 1.9.8・`gh`・`jq` を使用）:

```sh
terraform -chdir=infra/envs/prod fmt -check
./scripts/plan-prod.sh
```

- 初回構築時の手順（`receipt_worker_service_name` の 2 段階設定を含む）は [infra/envs/prod/README.md](../infra/envs/prod/README.md) を参照してください。

### 8-2. 本番アプリデプロイ（`.github/workflows/deploy-prod.yml`）

本番の公開サービスおよび非公開ワーカーのデプロイは [`.github/workflows/deploy-prod.yml`](../.github/workflows/deploy-prod.yml) で実行します。

- **トリガー**: `main` ブランチへの PR マージ（`push`）または `main` 先頭リビジョンに対する `workflow_dispatch`。
- **承認ゲート**: GitHub の **`prod` Environment**（`main` ブランチ限定ポリシー・手動承認必須・WIF 認証）を通過してから `release` ジョブが実行されます。
- **GitHub `prod` Environment に設定する変数・シークレット**:
  - Variables: `GCP_PROJECT_ID`、`GCP_REGION`、`PROD_CLOUD_RUN_SERVICE`、`PROD_WORKER_SERVICE`、`LINE_WORKER_URL`、任意で `LINE_TASK_QUEUE`（既定 `refill-prod-line-receipts`）・`LINE_TASK_SERVICE_ACCOUNT`（既定 `refill-line-dispatch@<GCP_PROJECT_ID>.iam.gserviceaccount.com`）
  - Secrets: `GCP_WORKLOAD_IDENTITY_PROVIDER`、`GCP_SERVICE_ACCOUNT`
- **実行シーケンス**:
  1. [`scripts/deploy-prod.sh`](../scripts/deploy-prod.sh): コミット済みの `GITHUB_SHA` ソースから公開サービス（`PROD_CLOUD_RUN_SERVICE`、SA `refill-runtime`、ビルド SA `refill-build`、`APP_ENV=prod`）をデプロイ。`--update-env-vars` のみを使うため、店舗別の `LINE_TENANT_ACCESS_TOKEN_*`・`LINE_TENANT_LIFF_ID_*`・`LINE_TENANT_STAFF_USER_IDS_*` 設定は破壊しません。
  2. [`scripts/deploy-prod-worker.sh`](../scripts/deploy-prod-worker.sh): 公開サービスと **同一の immutable image digest（`@sha256:...`）** を使って非公開ワーカー（`PROD_WORKER_SERVICE`、SA `refill-line-worker`、`--ingress=internal --invoker-iam-check`、`REFILL_SERVICE_ROLE=line-receipt-worker`、`APP_ENV=prod`）をデプロイ。`--update-env-vars` のみを使うため、店舗別の Secret 参照や環境変数はそのまま保持されます。
  3. 公開サービスの `latestReadyRevisionName` 一致確認および `scripts/check-health.sh` による `/health`（HTTP 200・`{"status":"ok"}`）確認。

### 8-3. 運用パラメータ（任意調整）

以下の環境変数を調整できます（既定値のままで運用可能です）。

| 環境変数 | 既定値 | 対象 | 役割 |
| --- | --- | --- | --- |
| `REFILL_NOTIFY_LIMIT` | `3` | 公開サービス / 非公開ワーカー | キャンセル枠登録時・次バッチ自動 Push・送信前プレビューで 1 回に案内を送る人数（正の整数。変更時は両サービスの値を揃えてください） |
| `APPLICATION_REVIEW_TIMEOUT_MINUTES` | `30` | 公開サービス / 非公開ワーカー | スタッフが応募確認に無回答の場合、次の応募者へ自動繰り上げするまでの分数（正の整数。未設定時は `APPLICATION_TIMEOUT_MINUTES` も参照。変更時は両サービスの値を揃えてください） |
| `MONTHLY_REPORT_SCHEDULER_JOB_NAME` | `refill-staging-monthly-report`（staging）／`refill-prod-monthly-report`（prod） | 非公開ワーカー | `POST /internal/monthly-report` が検証する `X-CloudScheduler-JobName` の想定ジョブ名（既定値で `scripts/setup-monthly-report-scheduler.sh` と一致） |

### 8-4. 月次レポート Push（Cloud Scheduler）の初回セットアップと運営向け CLI

毎月 1 日 09:00（`Asia/Tokyo`）に非公開ワーカーの `POST /internal/monthly-report` を OIDC 認証付きで 1 回呼び出し、レポート Push が ON の各店舗の登録スタッフ全員（上限 5 名）へ先月分の回復売上レポート（Flex 1 通）を配信します（お客さまには送信されません。送信済みスタッフは `tenants/<店舗ID>/reportDispatches/<YYYY-MM>` に記録され、再実行・再試行でも二重送信されません）。

#### 1. 事前確認：請求先アカウントの Cloud Scheduler ジョブが計 3 本以内であること

Cloud Scheduler は **請求先アカウントあたり月 3 ジョブまで無料** です。`staging`（1 本）＋ `prod`（1 本）の計 2 本で無料枠（3 本以内）に収まるよう、作成前に同じ請求先アカウントに紐づく全プロジェクトの既存 Cloud Scheduler ジョブ本数を確認してください。

```sh
# 1. 請求先アカウントに紐づくプロジェクト一覧を確認
gcloud billing accounts list
gcloud billing projects list --billing-account='<BILLING_ACCOUNT_ID>' --format='value(projectId)'

# 2. 各プロジェクトで Cloud Scheduler ジョブ本数を確認（計 3 本以内に収まること）
for project in '<STAGING_GCP_PROJECT_ID>' '<PROD_GCP_PROJECT_ID>'; do
  echo "=== ${project} ==="
  gcloud scheduler jobs list --project="$project" --location="$GCP_REGION" \
    --format='table(name,schedule,timeZone,state)' 2>/dev/null || true
done
```

#### 2. 初回のみ：Cloud Scheduler API 有効化と OIDC IAM 確認

対象プロジェクトで `cloudscheduler.googleapis.com` を有効化し、Cloud Scheduler サービスエージェントが OIDC 配信用サービスアカウント（staging: `refill-smoke-dispatch`、prod: `refill-line-dispatch`）の OIDC トークンを発行できることを確認します。

```sh
# 対象プロジェクトで Cloud Scheduler API を有効化（未有効時のみ）
gcloud services enable cloudscheduler.googleapis.com --project='<GCP_PROJECT_ID>'

# Cloud Scheduler サービスエージェントの OIDC 発行権限を確認・付与（初回のみ）
PROJECT_NUMBER=$(gcloud projects describe '<GCP_PROJECT_ID>' --format='value(projectNumber)')
gcloud iam service-accounts add-iam-policy-binding \
  '<OIDC_SERVICE_ACCOUNT>' \
  --project='<GCP_PROJECT_ID>' \
  --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-cloudscheduler.iam.gserviceaccount.com" \
  --role='roles/iam.serviceAccountTokenCreator'
```

> 補足: OIDC 配信用サービスアカウントへの対象非公開ワーカー Cloud Run サービス単位の `roles/run.invoker` 付与は、次の `scripts/setup-monthly-report-scheduler.sh` 内で冪等に実行されます。

#### 3. Cloud Scheduler ジョブの作成・更新（冪等実行）

`scripts/setup-monthly-report-scheduler.sh` は何度実行してもジョブが重複せず、同一設定（`0 9 1 * *`・`Asia/Tokyo`・OIDC・再試行設定・対象ワーカー単位の `roles/run.invoker`）へ収束します。

```sh
# staging 環境
bash scripts/setup-monthly-report-scheduler.sh staging \
  --project "$STAGING_GCP_PROJECT_ID" \
  --region "$GCP_REGION" \
  --worker-service "$STAGING_WORKER_SERVICE"

# prod 環境
bash scripts/setup-monthly-report-scheduler.sh prod \
  --project "$PROD_GCP_PROJECT_ID" \
  --region "$GCP_REGION" \
  --worker-service "$PROD_WORKER_SERVICE"

# 設定確認（0 9 1 * * / Asia/Tokyo / OIDC / 1 本のみ）
gcloud scheduler jobs describe refill-staging-monthly-report \
  --project="$STAGING_GCP_PROJECT_ID" \
  --location="$GCP_REGION"

# 動作確認のための手動 1 回実行（staging 等）
gcloud scheduler jobs run refill-staging-monthly-report \
  --project="$STAGING_GCP_PROJECT_ID" \
  --location="$GCP_REGION"
```

#### 4. 運営向け CLI（`scripts/monthly-report.mjs`）による全店舗の月次集計確認

Firestore を **読み取り専用**（ADC：`gcloud auth application-default login`）で参照し、全店舗の月次数字（募集枠数・埋まった件数・埋まり率・回復金額・金額未入力件数・応募数・新規/再来・キャンセル待ち登録増加数・レポート Push ON/OFF・送信状態）を表形式または CSV で一覧表示します。出力に氏名・LINE `userId`・アクセストークンは一切含まれません。

```sh
# 初回のみ：ADC ログインとビルド
gcloud auth application-default login
npm ci && npm run build

# 全店舗の表形式一覧（--month 省略時は実行時点の JST 前月）
node scripts/monthly-report.mjs --project '<GCP_PROJECT_ID>' --month '2026-03'

# CSV 出力（スプレッドシート貼り付け・集計用）
node scripts/monthly-report.mjs --project '<GCP_PROJECT_ID>' --month '2026-03' --csv
```

### 8-5. Stripe 課金・ハイブリッド開通運用

LP・個別 DM・広告のいずれも、Stripe Checkout でカードを登録し、30 日間無料でお試しいただけます。期間終了後は選択した月額 2,980 円または年額 29,800 円（いずれも税込）で自動更新されます。初期費用は 0 円で、いつでも解約できます。初期設定はアキウメ運営用公式 LINE で運営が代行します。既存の公式 LINE 運用（LINE Webhook 不使用・`POST /webhook` は引き続き 404）は一切変更しません。

#### 1. Stripe 環境変数一覧（公開 Cloud Run サービス）

| 環境変数 | 用途 | 備考 |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | Stripe API 呼び出し用シークレットキー（Secret Manager 経由の `--update-secrets` 推奨） | 未設定時は `POST /api/billing/checkout` および管理 LIFF Customer Portal API が安全に `503` を返却 |
| `STRIPE_WEBHOOK_SECRET` | Stripe Webhook 署名検証用シークレット（`whsec_...`、Secret Manager 経由の `--update-secrets` 推奨） | 未設定時は `POST /webhook/stripe` が `503` を返却 |
| `STRIPE_PRICE_ID_MONTHLY` | 通常プラン月額（2,980 円税込）の Stripe Price ID | `POST /api/billing/checkout`（`plan: "monthly"`）で使用 |
| `STRIPE_PRICE_ID_YEARLY` | 通常プラン年額（29,800 円税込）の Stripe Price ID | `POST /api/billing/checkout`（`plan: "yearly"`）で使用 |
| `PUBLIC_BASE_URL`（または `LP_PUBLIC_BASE_URL` / `LP_SITE_URL`） | Checkout 完了後の `/signup/thanks`・`/#pricing` および Portal 戻り先（LIFF ID 未設定時）に使用する公開 HTTPS オリジン（例：`https://akiume.sagaraka.jp`） | 優先順 `PUBLIC_BASE_URL` → `LP_PUBLIC_BASE_URL` → `LP_SITE_URL`。パス・クエリ・フラグメント・userinfo を含まない厳密な `https://` ベアオリジンのみ有効。リクエスト `Host` ヘッダや平文 HTTP へはフォールバックせず、未設定・不正時は `POST /api/billing/checkout` が `503 billing_not_configured` を返却 |
| `LP_OFFICIAL_LINE_URL` | `/signup/thanks` に表示するアキウメ運営用公式 LINE 友だち追加 URL | `https://` のみ有効。未設定・不正時は既定値 `https://lin.ee/vywUXpXy`（`@575jzzcj`）へフォールバック |

> **Cloud Run への環境変数反映ルール（[`docs/lp.md`](./lp.md) と共通）**
> 既存の店舗設定や LP 環境変数を保持するため、Price ID 等の非機密環境変数は必ず **`--update-env-vars`** に値へ含まれないカスタム区切り文字（例：`^||^`）を付けて更新し、`--env-vars-file` は絶対に使用しないでください。`STRIPE_SECRET_KEY` と `STRIPE_WEBHOOK_SECRET` は Secret Manager へ登録のうえ `--update-secrets` で注入し、ソースコードやドキュメントへ実値を記載しないでください。

```sh
# 例: 公開サービスへ Stripe Price ID 群を追加・更新する（既存環境変数は維持）
gcloud run services update '<PUBLIC_SERVICE>' \
  --project='<GCP_PROJECT_ID>' \
  --region="$GCP_REGION" \
  --update-env-vars='^||^STRIPE_PRICE_ID_MONTHLY=<PRICE_ID_MONTHLY>||STRIPE_PRICE_ID_YEARLY=<PRICE_ID_YEARLY>'
```

#### 2. Stripe 商品（`tax_code`）・Customer Portal の事前設定

Checkout Session および管理 LIFF の Customer Portal を起動する前に、Stripe ダッシュボード（**テストモード・本番モードそれぞれ**）で以下 2 点を事前設定してください。

1. **商品（Product）の `tax_code` 設定／Managed Payments 確認**
   - Managed Payments が適用される Checkout Session では適格な商品税コード（`tax_code`）が必須となり、対象 Product に未設定のまま Checkout Session を作成すると、Stripe API が HTTP 400（`the product tax code is missing`）を返して失敗します。
   - Stripe 公式の Checkout API 手順では、セッション単位で Managed Payments を適用する際に `managed_payments[enabled]=true` を指定する仕様です（本アプリの現行 Checkout 作成処理は `managed_payments[enabled]` を送信していませんが、アカウント／商品側の Managed Payments 設定や将来の有効化により適用される構成に備え、テスト・本番いずれの月額／年額商品（`STRIPE_PRICE_ID_MONTHLY` / `STRIPE_PRICE_ID_YEARLY` に対応する各 Product）にも事前に適格な税コード（例：`txcd_10103001`：事業者向け SaaS）を設定し、Stripe 管理画面の Managed Payments 設定もあわせて確認してください）。
2. **Customer Portal の事前有効化・保存**
   - Stripe 管理画面の「設定（Settings）」→「Billing」→「カスタマーポータル（Customer portal）」をテストモード・本番モードそれぞれで開き、設定を事前有効化・**保存**してください（未保存のまま管理 LIFF から Portal Session を作成するとエラーになります）。
   - サブスクリプションのキャンセル動作は、現在の請求期間（または無料お試し期間）の終了まで利用を継続できる **期末解約（`at_period_end`）** を推奨します。

#### 3. Stripe Webhook エンドポイント設定

新規設定時は、Stripe ダッシュボードで対象環境の公開サービスに以下のエンドポイントを登録し、発行された署名シークレットを `STRIPE_WEBHOOK_SECRET` へ設定します（LINE Webhook 用の `POST /webhook`・`POST /webhook/line` は引き続き 404 です）。

- **エンドポイント URL** は対象環境の公開ベース URL に `/webhook/stripe` を付けたものです。
  - **prod** では手順 1-2 の `PROD_BASE_URL`（`https://akiume.sagaraka.jp`）、または本番の公開 Cloud Run サービスの URL を使います。
  - **staging** では `STAGING_BASE_URL`（手順 1-2 で確認する staging の Cloud Run 公開 URL）を使います。
- **購読イベント（6 件）**:
  - `checkout.session.completed`
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `invoice.payment_failed`
  - `invoice.paid`

すでに稼働中の場合は、Stripe ダッシュボードで既存の Webhook 登録を参照し、LIFF の独自ドメイン切り替え時もその登録を維持します。

> 署名は raw body に対して `Stripe-Signature`（HMAC-SHA256 / 許容タイムスタンプ差 300 秒）で厳格検証し、不正署名は HTTP 400 で拒否します。処理済みイベントは Firestore `stripeWebhookEvents/{eventId}` で冪等管理され、一時障害で 5xx となった場合はクレームが解放されて Stripe リトライで自動回復します。

#### 4. セルフサーブ申込後のハイブリッド開通フロー

1. 店舗が 30 日間無料お試し Checkout を完了すると、`/signup/thanks?session_id=...` に遷移し、アキウメ運営用公式 LINE（`https://lin.ee/vywUXpXy` / `@575jzzcj`）友だち追加ボタンと初期設定代行案内、および問い合わせ用参照コード（`REF-XXXXXXXX`）が表示されます。
2. 同時に `checkout.session.completed` Webhook が Firestore `billingSignups/{checkoutSessionId}` へ未紐付け（`linkedTenantId: null`）で記録します。
3. 公式 LINE で店舗名とメニュー表のスクショ（および参照コード）を受領したら、手順 2〜4 に沿って開通します。
   - 手順 2 で本番 Endpoint URL `https://akiume.sagaraka.jp/liff/<店舗ID>` を登録し、LIFF ID を取得します。
   - 取得した LIFF ID を手順 3 の `scripts/onboard-tenant.sh` に `--liff-id` で渡して店舗を登録し、手順 4 でスタッフを登録します。初回メニュー登録も代行する場合は `scripts/import-menus.mjs` を使います。
4. **完全な Checkout Session ID（`cs_test_...` / `cs_live_...`）を複数条件で確定する**:
   - **重要**: サンクス画面に表示される短縮参照コード `REF-XXXXXXXX` は、Checkout Session ID の末尾 8 文字（英数字大文字）を抜粋したものであり、**一意の ID ではありません**。同名店舗や末尾一致による誤紐付けを防ぐため、必ず以下のいずれかで **複数条件（店舗名・申込日時・金額／プラン・Session ID 末尾 8 文字）を照合** して完全な `cs_...` ID を 1 件に確定してください。
     - **Stripe Dashboard**: 「支払い（Payments）」→「Checkout Sessions」から、受領した **店舗名（`custom_fields: store_name`）・申込日時・金額／プラン** および **Session ID 末尾 8 文字（大文字小文字無視）** がすべて一致する 1 件を開き、完全な `cs_...` ID をコピーします。
     - **Firestore コンソール（`billingSignups` コレクション）**: `linkedTenantId == null` の未紐付けドキュメントから、`storeName`・`createdAt`・`planType` およびドキュメント ID（`cs_...`）の末尾 8 文字がすべて一致する 1 件を特定します。
5. 確定した完全な `<CHECKOUT_SESSION_ID>` を使い、`scripts/link-billing-tenant.mjs` を必ず `--dry-run` で確認してから本実行します（Firestore 側で排他的に `billingSignups/{sessionId}.linkedTenantId` と `tenants/{tenantId}/billing/current` を確定した後に、Stripe Subscription の `metadata.tenantId` を更新します）。

```sh
# まず --dry-run で紐付け対象（planType / billingStatus / 既存紐付け有無）を確認（副作用なし）
node scripts/link-billing-tenant.mjs \
  --session '<CHECKOUT_SESSION_ID>' \
  --tenant '<店舗ID>' \
  --project '<GCP_PROJECT_ID>' \
  --dry-run

# 本実行（STRIPE_SECRET_KEY を環境変数で供給）
STRIPE_SECRET_KEY='<STRIPE_SECRET_KEY>' \
node scripts/link-billing-tenant.mjs \
  --session '<CHECKOUT_SESSION_ID>' \
  --tenant '<店舗ID>' \
  --project '<GCP_PROJECT_ID>'
```

#### 5. 個別案内・再課金用の Checkout URL 発行

既存店舗の個別案内には `--plan monthly` または `--plan yearly` を指定します。どちらも既定で 30 日間無料です。再課金で無料期間を付けない場合のみ `--no-trial` を追加してください。`metadata.tenantId` と `subscription_data.metadata.tenantId` が自動で付与されるため、決済完了時にそのまま `tenants/{tenantId}/billing/current` へ自動同期されます。

```sh
# 選択したプランの Price ID を環境変数に設定して計画を確認
node scripts/create-checkout-link.mjs --tenant '<店舗ID>' --plan monthly --dry-run

# STRIPE_SECRET_KEY も安全に環境へ設定したうえで発行
node scripts/create-checkout-link.mjs --tenant '<店舗ID>' --plan monthly
```

#### 6. 未払い・解約時の動作と管理 LIFF での確認

- **社内検証・デモ店舗**（`demo-salon`、`e2e-test-salon` 等）では、`tenants/{tenantId}/billing/current` が未作成の場合、課金対象外の `unbilled`（検証・課金連携前）として扱います。新規募集は可能で、Customer Portal は表示されません。一般向けの無料お試し（`trialing`）とは区別してください。
- **`trialing` / `active`（`cancelAtPeriodEnd: true` を含む）**: 通常どおり新規キャンセル枠の募集が可能。Stripe Customer Portal の期末解約（`cancel_at` 返却形式を含む）または `cancel_at_period_end: true` により解約予約済みの場合は `cancelAtPeriodEnd: true`・`cancelAt` として同期され、管理 LIFF の契約状況カードに「○月○日までご利用可能・解約予定」と表示されて終了予定日（`cancelAt` / `currentPeriodEnd` / `trialEnd`）到達まで利用できます。解約予約を取り消した場合は通常表示へ復帰します。
- **未払い（`past_due` / `unpaid`）**: 猶予期間なしで即座に新規キャンセル枠の募集 API（`POST /api/liff/:tenantId/admin/slots`）を HTTP `402 { error: 'billing_suspended' }` で停止します。管理 LIFF 上部に未払い警告バナーと「お支払い方法の更新」ボタン（Stripe Customer Portal）が表示されます。お支払い完了（`invoice.paid` / `customer.subscription.updated`）で自動回復します。
- **契約終了（`canceled`）**: 契約期間終了による `customer.subscription.deleted` 到達時点で新規キャンセル枠の募集を HTTP `402 { error: 'billing_suspended' }` で停止します。
- **既存データ閲覧の保護**: 未払い・解約状態であっても、既存の待機者・募集中枠・応募確認・過去レポート閲覧はそのまま利用できます。
- **スタッフ限定アクセス**: 管理 LIFF の契約ステータス確認（`GET /api/liff/:tenantId/admin/billing`）および Stripe Customer Portal 起動（`POST /api/liff/:tenantId/admin/billing/portal`）は登録済みスタッフのみ利用可能で、非スタッフは HTTP 403 で拒否されます。

---

## 9. 利用終了時の後片付け

テスト終了や店舗の解約などで接続を解除する際は、以下の順で参照と設定を外します（`<GCP_PROJECT_ID>`・`<PUBLIC_SERVICE>`・`<WORKER_SERVICE>` は対象環境に合わせて置き換えてください）。

1. **公開サービス・非公開ワーカー双方から店舗の Secret 参照と環境変数を解除する**

```sh
# demo-salon の例（<ID大文字・_> は対象店舗に合わせて置き換えてください）
for service in '<PUBLIC_SERVICE>' '<WORKER_SERVICE>'; do
  gcloud run services update "$service" \
    --project='<GCP_PROJECT_ID>' \
    --region="$GCP_REGION" \
    --remove-secrets='LINE_TENANT_ACCESS_TOKEN_DEMO_SALON' \
    --remove-env-vars='LINE_TENANT_LIFF_ID_DEMO_SALON,LINE_TENANT_STAFF_USER_IDS_DEMO_SALON'
done
```

2. **LINE 側の導線・アプリを停止する**
   - 既存リッチメニューや案内ページから LIFF URL を取り外します（専用リッチメニューを使っていた場合は解除・削除）。
   - LINE Developers コンソールで対象 LIFF アプリを削除し、必要に応じて Messaging API チャネルの長期アクセストークンを失効させます（既存公式 LINE の Webhook・Lステップ等の設定は変更不要です）。
3. **不要になった Secret Manager シークレットと Firestore データを整理する（任意）**
   - 対象店舗を再利用しない場合は、`line-tenant-access-token-<店舗ID>` のバージョン無効化またはシークレット削除を GCP コンソール／`gcloud secrets` で実施してください。
   - Firestore の `tenants/<店舗ID>` 配下の業務データ（`slots`・`menus`・`waitlists`・`waitlistProfiles`・`refillDispatches`・`waitlistGuards`）は自動削除されません。必要に応じて保管方針に従って整理してください（`applications` は TTL ポリシーにより `expiresAt` 経過後 24 時間以内に自動削除されます）。
