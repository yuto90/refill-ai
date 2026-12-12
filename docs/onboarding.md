# 新店舗の導入手順（staging オンボーディング）

新しい店舗の公式 LINE アカウントを staging 環境へ接続し、予約受付・スタッフ管理・疎通確認まで完了させる手順です。

> 本手順書では機密値・個人情報を記載せず、すべて `<...>` 形式のプレースホルダで表記しています。実際の値は実行する端末上で入力・設定してください。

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
- **GCP 権限**（staging プロジェクト上）:
  - Secret Manager: シークレットの作成・バージョン追加・IAM ポリシー設定・バージョン読み取り
  - Cloud Run: 公開 Webhook サービスおよび非公開ワーカーの参照（`describe`）・更新（`update`）

最初に依存インストール、`gcloud` ログイン、および本手順で共通して使うシェル変数を設定します。

```sh
# 1. リポジトリ直下で依存パッケージをインストール
npm ci

# 2. gcloud のログインと対象プロジェクトを確認
gcloud auth login
gcloud config set project '<GCP_PROJECT_ID>'
gcloud auth list

# 3. 以降のコマンドで使う変数を設定（値は自分の staging 環境に合わせて置き換えてください）
export GCP_PROJECT_ID='<GCP_PROJECT_ID>'
export GCP_REGION='asia-northeast1'
export GCP_SECRET_LOCATION='asia-northeast1'
export STAGING_CLOUD_RUN_SERVICE='<STAGING_CLOUD_RUN_SERVICE>'
export STAGING_WORKER_SERVICE='refill-staging-smoke'
export TENANT_ID='demo-salon'
```

> ヒント: GitHub リポジトリの `staging` Environment へ参照権限がある場合は、`gh variable list --repo yuto90/refill-ai --env staging` で `GCP_PROJECT_ID`・`GCP_REGION`・`STAGING_CLOUD_RUN_SERVICE` の設定名と値を確認できます。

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

> **既存のテスト公式 LINE アカウントを `demo-salon` 等で登録し直す場合の注意**
>
> - 既存のテスト公式 LINE アカウントを、本番と同じ `/webhook/line/<店舗ID>` 形式（例: `demo-salon`）で staging に登録し直しても問題ありません。
> - 手順 3 で `scripts/onboard-tenant.sh` を実行すると、LINE 側の Webhook URL が `https://<PUBLIC_URL>/webhook/line/demo-salon` へ切り替わります。
> - 既存テストチャネル用の `default` 側設定（`LINE_CHANNEL_SECRET`・`line-channel-secret`・`/webhook/line`・`/webhook/line/default`、および GitHub の `STAGING_LINE_SECRET_VERSION`）は別管理のため競合しません。**`default` 側の設定は削除せずそのままでかまいません**。
> - もし後日 `default` 側へ戻す場合は、LINE Developers コンソールの Webhook URL を `https://<PUBLIC_URL>/webhook/line` へ戻してください。

---

## 3. `scripts/onboard-tenant.sh` の実行

`scripts/onboard-tenant.sh` は、以下の設定をまとめて実行します。

- Secret Manager へのシークレット・アクセストークン登録（レプリカリージョン: `GCP_SECRET_LOCATION`、既定 `asia-northeast1`）
- 公開サービス実行 SA・非公開ワーカー実行 SA への `roles/secretmanager.secretAccessor` 付与
- 公開サービスへの `LINE_TENANT_SECRET_<ID>`、非公開ワーカーへの `LINE_TENANT_ACCESS_TOKEN_<ID>` の**数値版固定**参照設定（他店舗の参照は維持）
- LINE API（`PUT /v2/bot/channel/webhook/endpoint`）による Webhook URL（`https://<PUBLIC_URL>/webhook/line/<店舗ID>`）の設定

### 実行コマンド

```sh
bash scripts/onboard-tenant.sh "$TENANT_ID"
```

実行すると非表示プロンプトが 2 回表示されます。手順 2 で控えた値を貼り付けて Enter を押してください（画面には表示されません）。

1. `チャネルシークレットを入力してください（非表示）:`
2. `チャネルアクセストークン（長期）を入力してください（非表示）:`

> - セキュリティ上、シークレットおよびアクセストークンはコマンド引数（`--secret` や `--token` 等）では指定できません。
> - 非対話で実行する場合は、標準入力の 1 行目にチャネルシークレット、2 行目にチャネルアクセストークン（長期）を渡します。
> - スタッフの LINE ユーザー ID が最初から分かっている場合は、`bash scripts/onboard-tenant.sh "$TENANT_ID" --staff-ids '<STAFF_USER_ID_1>,<STAFF_USER_ID_2>'` のように同時登録もできます（最大 5 名）。
> - シークレットやトークンをローテーションしたい場合は、同じコマンドを再実行すれば新しい版番号で安全に上書きされます（`--staff-ids` を省略した場合、既存のスタッフ ID 設定はそのまま保持されます）。

完了すると、Webhook URL・更新された Secret 版番号・次のコマンド案内が表示されます。

---

## 4. LINE Developers / LINE Official Account Manager での手動確認

`scripts/onboard-tenant.sh` は Webhook URL の設定のみ行い、オン／オフの切り替えは行いません。以下を画面で確認してください。

1. **LINE Developers コンソール** → 対象チャネル → **「Messaging API 設定」**
   - **Webhook URL** が `https://<PUBLIC_URL>/webhook/line/<店舗ID>` になっていること。
   - **「Webhook の利用（Use webhook）」がオン** になっていること（オフだと Webhook が届きません）。
2. **LINE Official Account Manager** → 対象アカウント → **「応答設定」**
   - **「応答メッセージ」がオフ** になっていること（オンのままだと LINE の自動応答が重複して返信されます）。
   - **「Webhook」がオン** になっていること。
   - **「あいさつメッセージ」** は任意です（店舗の方針に合わせてオン／オフどちらでも問題ありません）。

---

## 5. `scripts/setup-richmenu.mjs` によるリッチメニュー登録

左「新規予約」（`action=start_booking`）・右「予約の変更・キャンセル」（`action=start_cancel`）の 2 分割リッチメニューを登録し、全ユーザーの既定に設定します。

アクセストークンはコマンド引数では渡せず、対象店舗の環境変数（`LINE_TENANT_ACCESS_TOKEN_<ID大文字・_>`、`default` の場合は `LINE_CHANNEL_ACCESS_TOKEN`）から読み込みます。以下は `TENANT_ID='demo-salon'`（環境変数名 `LINE_TENANT_ACCESS_TOKEN_DEMO_SALON`）の例です。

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
    --project="$GCP_PROJECT_ID"
) node scripts/setup-richmenu.mjs \
  --tenant "$TENANT_ID" \
  --store-name '<店舗名>' \
  --color '#1E6B52'
```

### 5-3. 自前の PNG / JPEG 画像を指定して登録する場合

自前画像の条件: **PNG または JPEG**、**1MB 以下**、**幅 800〜2500px**、**高さ 250px 以上**、**アスペクト比（幅 / 高さ）1.45 以上**。左半分が「新規予約」、右半分が「予約の変更・キャンセル」として割り当てられます。

```sh
LINE_TENANT_ACCESS_TOKEN_DEMO_SALON=$(
  gcloud secrets versions access latest \
    --secret="line-tenant-access-token-${TENANT_ID}" \
    --project="$GCP_PROJECT_ID"
) node scripts/setup-richmenu.mjs \
  --tenant "$TENANT_ID" \
  --image ./custom-richmenu.png
```

> 再実行時は、新しいリッチメニューを既定に設定した後に、このスクリプトが以前作成した対象店舗の旧リッチメニュー（内部名 `refill-ai:<店舗ID>`）のみ自動削除します。スクリプト外で作成したリッチメニューは削除しません。

---

## 6. スタッフ ID の取得と登録（最大 5 名）

店舗管理メニュー（「管理」）とスタッフ通知（新規予約・日時変更・キャンセル・空き枠再販の先着確定）を使うため、スタッフの LINE ユーザー ID を非公開ワーカーへ登録します。

1. **スタッフ本人に ID を取得してもらう**
   - スタッフの個人 LINE から対象店舗の公式 LINE を友だち追加し、トーク画面で **`スタッフID`** と送信します（`スタッフ ID` や `スタッフid` のように空白・大小文字・全角が混ざっても認識されます）。
   - 公式 LINE から以下が返信されます。
     ```text
     あなたの LINE ユーザー ID：<STAFF_USER_ID>
     スタッフとして登録する場合は、この ID を店舗の管理者に伝えてください。
     ```
2. **`--staff-ids-only` モードで非公開ワーカーに登録する**
   - 集めた ID をカンマ区切り（1〜5 名）で指定して実行します。このモードでは Secret Manager・公開サービス・LINE API は変更せず、非公開ワーカーの `LINE_TENANT_STAFF_USER_IDS_<ID大文字・_>` のみ更新します。

```sh
bash scripts/onboard-tenant.sh "$TENANT_ID" \
  --staff-ids-only \
  --staff-ids '<STAFF_USER_ID_1>,<STAFF_USER_ID_2>'
```

> スタッフを追加・削除・入れ替えしたい場合は、有効にしたい全員分の ID をカンマ区切り（最大 5 名）で指定して同じコマンドを再実行してください。

---

## 7. `scripts/check-tenant.mjs` で疎通確認（全項目 PASS）

すべての設定が正しく反映されているか一括チェックします。

```sh
node scripts/check-tenant.mjs "$TENANT_ID"
```

次の 7 項目がすべて `[PASS]` になり、末尾が **`結果: PASS 7 / FAIL 0 / SKIP 0`**（終了コード `0`）になれば接続完了です。

| # | チェック項目 | FAIL / SKIP 時の主な確認先 |
| --- | --- | --- |
| 1 | 公開 `/health` (HTTP 200) | `STAGING_CLOUD_RUN_SERVICE`・`GCP_PROJECT_ID`・公開サービス稼働状況 |
| 2 | 無署名 `POST /webhook/line/<店舗ID>` (HTTP 401) | 公開サービスのルーティング・`STAGING_BASE_URL` |
| 3 | 署名付き空イベント `POST /webhook/line/<店舗ID>` (HTTP 200) | 手順 3 の公開サービス Secret 反映・チャネルシークレットの入力ミス |
| 4 | アクセストークン有効性 (`GET /v2/bot/info`) | 長期チャネルアクセストークンの再発行漏れ・入力ミス |
| 5 | LINE Webhook URL 一致・有効 (`GET /v2/bot/channel/webhook/endpoint`) | 手順 3 の実行と手順 4 の「Webhook の利用」オン設定 |
| 6 | 既定リッチメニュー設定済み (`GET /v2/bot/user/all/richmenu`) | 手順 5 の `scripts/setup-richmenu.mjs` 実行結果 |
| 7 | 非公開ワーカー `LINE_TENANT_STAFF_USER_IDS_<ID>` | 手順 6 の `--staff-ids-only` 実行（未設定時は `[SKIP]` 警告） |

> 補足: `GCP_PROJECT_ID` と `STAGING_CLOUD_RUN_SERVICE` を環境変数で設定していれば、`STAGING_BASE_URL` や各 Secret 値は `gcloud` 経由で自動取得されます。シークレットやユーザー ID は出力時に自動で `[REDACTED]` マスクされます。

---

## 8. スタッフによるメニュー・空き枠の初期登録

登録済みスタッフの個人 LINE から対象店舗の公式 LINE へ **`管理`** と送信すると、Flex カード「店舗管理メニュー」が表示されます。

### 8-1. 空き枠を登録する

メニューの **「空き枠を登録」** を押すと入力形式ガイドが表示されます。トークへ以下の 1 行形式で送信してください（所要分を省略すると **30 分枠** になります。所要分は 15〜480 の整数、1 回の送信で最大 48 枠まで）。

- **一括登録**: `枠追加 YYYY-MM-DD HH:MM-HH:MM [所要分]`
- **単発登録**: `枠追加 YYYY-MM-DD HH:MM [所要分]`

送信例:

```text
枠追加 2026-05-01 10:00-13:00
枠追加 2026-05-01 10:00-13:00 60
枠追加 2026-05-01 14:30 45
```

### 8-2. メニューを登録する（任意）

- **メニュー未登録のまま運用する場合**: メニューを 1 件も登録しなくても、デフォルトの **「通常予約（30分）」** でそのまま予約受付・キャンセル待ちが動作します（お客さまの予約画面ではメニュー選択を省略して日付選択へ進みます）。
- **店舗独自のメニューを使う場合**: 「管理」→ **「メニュー管理」** を確認のうえ、トークへ以下の形式で送信します（メニュー名は 1〜40 文字、所要分は 15〜480 の整数）。

```text
メニュー追加 カット 45
```

> 登録したメニューの所要分より短い空き枠は予約候補に表示されないため、メニュー所要分以上の枠長で空き枠を登録してください（例: 45 分メニューなら 45 分または 60 分枠）。

初期登録が終わったら、[全機能の実機確認チェックリスト](./line-e2e-checklist.md) に沿って実機 LINE で一気通貫の動作確認を行ってください。

---

## 9. 利用終了時の後片付け

テスト終了や店舗の解約などで接続を解除する際は、以下の順で参照と設定を外します（公開サービスの Secret 参照解除の詳細は [README.md](../README.md#line-webhook) も参照してください）。

1. **公開サービスから店舗の Secret 参照を解除する**

```sh
# demo-salon の例（LINE_TENANT_SECRET_<ID大文字・_> に置き換えてください）
gcloud run services update "$STAGING_CLOUD_RUN_SERVICE" \
  --project="$GCP_PROJECT_ID" \
  --region="$GCP_REGION" \
  --remove-secrets='LINE_TENANT_SECRET_DEMO_SALON'
```

2. **非公開ワーカーからアクセストークン参照とスタッフ ID 環境変数を解除する**

```sh
gcloud run services update "$STAGING_WORKER_SERVICE" \
  --project="$GCP_PROJECT_ID" \
  --region="$GCP_REGION" \
  --remove-secrets='LINE_TENANT_ACCESS_TOKEN_DEMO_SALON' \
  --remove-env-vars='LINE_TENANT_STAFF_USER_IDS_DEMO_SALON'
```

3. **LINE 側の設定を停止する**
   - LINE Developers コンソールの対象チャネルで **「Webhook の利用（Use webhook）」をオフ** にします。
   - 必要に応じて既定リッチメニューの解除・削除、およびチャネルアクセストークンの失効を行います。
4. **不要になった Secret Manager シークレットを整理する（任意）**
   - 対象店舗を再利用しない場合は、`line-tenant-secret-<店舗ID>` と `line-tenant-access-token-<店舗ID>` のバージョン無効化またはシークレット削除を GCP コンソール／`gcloud secrets` で実施してください。
   - Firestore の `tenants/<店舗ID>` 配下の業務データ（`slots`・`menus`・`reservations`・`waitlists` 等）は自動削除されません。必要に応じて保管方針に従って整理してください（`webhookEvents` は TTL により期限切れ後 24 時間以内に自動削除されます）。
