# refill-ai

refill-ai は、店舗の予約台帳と密結合しない **“隙間家具”型のキャンセル枠再販ツール** です。お店の予約スケジュール全体は保持せず、キャンセルが発生したときにスタッフが公式 LINE から登録したキャンセル枠だけを管理し、**キャンセル待ち登録者への少人数 Push お知らせ → お客さまの応募 → スタッフの OK／見送り → 確定（または自動繰り上げ・次バッチ自動 Push・開始 1 時間前自動締切）** までを LINE 上で完結させます。

## ドキュメント

- [新店舗の導入手順（staging / prod オンボーディング・本番運用）](docs/onboarding.md)
- [全機能の実機確認チェックリスト（公式 LINE）](docs/line-e2e-checklist.md)
- [本番 Terraform 基盤（infra/envs/prod）](infra/envs/prod/README.md)

---

## プロダクト概要と主要フロー

1. **お客さまのキャンセル待ち登録（リッチメニュー 2 分割）**
   - 左 **「キャンセル待ち登録」**（`action=start_waitlist_register`）: 初回のみプロフィール（お名前・店舗メニュー選択または希望施術の自由入力・新規／再来）を保存し、希望日（本日〜30 日以内）を登録します。2 回目以降はプロフィール入力を省略して希望日を選べます。
   - 右 **「登録内容の確認・解除」**（`action=manage_waitlist`）: 登録中のキャンセル待ち一覧の確認・個別解除やプロフィール変更を行います。
2. **スタッフのキャンセル枠登録・管理（公式 LINE で `管理`）**
   - 登録済みスタッフ（店舗あたり最大 5 名）が `管理` と送信すると、**「キャンセル枠を登録」**（ボタン＆カレンダーで開始日時・枠長 30/45/60/90/120 分を選択）・**「枠・応募・待機を確認」**・**「空き枠の管理・取消」**・**「メニュー管理」** の各操作を行えます。
   - 店舗メニュー未登録（0 件）でも自由記述モードでそのまま運用でき、`メニュー追加 <メニュー名> <所要分>` を送信すると選択式メニューへ切り替えられます。
3. **少人数 Push → 応募 → スタッフ OK／見送り → 確定**
   - 開始 1 時間以上先のキャンセル枠を登録すると、同じ希望日・条件一致のキャンセル待ち登録者（登録順の上位 `REFILL_NOTIFY_LIMIT` 名、既定 3 名）へ空き枠案内を Push 配信します。
   - お客さまが **「この枠に応募する」** → **「この内容で応募する」** をタップすると、先頭の応募者について登録スタッフ全員（最大 5 名）へ応募確認カード（**「OK（確定）」** / **「見送り」**）が届きます。
   - スタッフが **「OK（確定）」** を押すと対象のお客さまへ確定通知、他の応募者へ「埋まりました」通知を一括送信します。
   - スタッフが **「見送り」** を押した場合、または無回答のままタイムアウト（既定 30 分、`APPLICATION_REVIEW_TIMEOUT_MINUTES` で調整可）した場合は次の待機応募者へ自動繰り上げし、応募者が尽きた場合は未通知のキャンセル待ち登録者へ次バッチを自動 Push します。
   - 開始時刻の **1 時間前** までに決まらなかった枠は自動で募集終了（`自動締切`）し、応募者とスタッフへ終了通知を送ります。

---

## アーキテクチャ

同じビルド済みコンテナイメージ（Node.js 22 / TypeScript / Hono）を環境変数 `REFILL_SERVICE_ROLE` で切り替え、**公開 Webhook サービス** と **非公開ワーカー** の 2 サービス構成で運用します。

| コンポーネント | 役割・主なエンドポイント |
| --- | --- |
| **Cloud Run 公開サービス**（既定ロール） | `GET /health`（稼働確認）および `POST /webhook/line/:tenantId?`（店舗別チャネルシークレットで署名検証し、Firestore `webhookEvents` へ保存して Cloud Tasks へ投入）。`/internal/*` はすべて HTTP 404。 |
| **Cloud Run 非公開ワーカー**（`REFILL_SERVICE_ROLE=line-receipt-worker`） | 内部 ingress・IAM 認証必須（`--ingress=internal --invoker-iam-check`）。Cloud Tasks からの OIDC 認証リクエストのみを受理し、以下の 4 エンドポイントを処理。<br>・`POST /internal/line-receipt`: LINE イベント処理（スタッフ ID 照会・スタッフ管理・応募フロー・お客さまキャンセル待ち）<br>・`POST /internal/refill-notify`: キャンセル待ちへの少人数 Push（初回・次バッチ）<br>・`POST /internal/application-timeout`: 応募確認の無回答タイムアウト繰り上げ<br>・`POST /internal/slot-auto-close`: 開始 1 時間前の自動締切 |
| **Cloud Tasks** | 公開サービス→非公開ワーカーの受領配送、および非公開ワーカーからの再通知・タイムアウト・自動締切スケジュールタスクを単一キューで管理（staging: `refill-staging-smoke`、prod: `refill-prod-line-receipts`）。 |
| **Firestore（Native モード）＋ TTL** | 店舗単位（`tenants/<店舗ID>/...`）で `slots`・`menus`・`waitlists`・`waitlistProfiles`・`applications`・`refillDispatches`・`waitlistGuards`・`conversationStates`・`webhookEvents` を管理。`webhookEvents`・`applications`・`conversationStates` の 3 コレクショングループに `expiresAt` TTL ポリシーを設定。 |

---

## LINE Webhook と店舗管理

各店舗の LINE Developers に `POST /webhook/line/<tenant-id>` を登録します。店舗 ID は小文字英字で始まる 48 文字以内の英小文字・数字・ハイフン（`^[a-z][a-z0-9-]{0,47}$`）です。

- 公開サービスは店舗ごとのチャネルシークレットを Secret Manager から数値版固定で参照します（環境変数名 `LINE_TENANT_SECRET_<店舗ID大文字・_>`）。未登録店舗・署名欠落・署名不一致はいずれも HTTP 401 です。
- 非公開ワーカーは店舗ごとの長期アクセストークン（`LINE_TENANT_ACCESS_TOKEN_<店舗ID大文字・_>`）を Secret Manager から数値版固定で参照し、スタッフ LINE ユーザー ID（`LINE_TENANT_STAFF_USER_IDS_<店舗ID大文字・_>`、最大 5 名）でスタッフ認証・通知先を決定します。
- 既存のテストチャネルは `POST /webhook/line`（および予約 ID `default` の `/webhook/line/default`）と `LINE_CHANNEL_SECRET` を使用します（未設定時は HTTP 503）。
- 店舗の新規接続・スタッフ ID 更新・疎通確認・リッチメニュー登録はスクリプトで実行できます（詳細は [docs/onboarding.md](docs/onboarding.md)）。

```sh
# 新規店舗の接続設定（staging 例。prod は --env prod と --project / --public-service / --worker-service を明示）
bash scripts/onboard-tenant.sh --env staging demo-salon --staff-ids '<ID1>,<ID2>'

# スタッフ ID のみ後から更新（公式 LINE に「スタッフID」と送ると本人の ID が返信されます）
bash scripts/onboard-tenant.sh --env staging demo-salon --staff-ids-only --staff-ids '<ID1>,<ID2>'

# キャンセル待ち 2 分割リッチメニューの登録（左「キャンセル待ち登録」・右「登録内容の確認・解除」）
node scripts/setup-richmenu.mjs --tenant demo-salon --store-name '<店舗名>' --color '#1E6B52'

# 接続後の疎通確認（/health・Webhook 署名・LINE API・既定リッチメニュー・ワーカーのスタッフ設定の 7 項目）
node scripts/check-tenant.mjs --env staging demo-salon
```

---

## 環境変数（配送・ワーカー動作）

公開サービス・非公開ワーカー間で共通の Cloud Tasks 配送設定を使用します。

| 環境変数 | 対象 | 用途 |
| --- | --- | --- |
| `APP_ENV` | 公開 / ワーカー | `staging` または `prod`（`staging` のみ `/health` に `X-Cloud-Run-Revision` を付与） |
| `REFILL_SERVICE_ROLE` | ワーカー | `line-receipt-worker` を指定すると非公開ワーカーモードで起動 |
| `GOOGLE_CLOUD_PROJECT` / `TASKS_REGION` | 公開 / ワーカー | Cloud Tasks キューのプロジェクト ID とリージョン（既定 `asia-northeast1`） |
| `LINE_TASK_QUEUE` | 公開 / ワーカー | キュー名。ワーカーは `X-CloudTasks-QueueName` の一致を検証して別キューからの配送を拒否 |
| `LINE_WORKER_URL` | 公開 / ワーカー | 非公開ワーカーの HTTPS オリジン（配送先 URL と OIDC audience の決定に使用） |
| `LINE_TASK_SERVICE_ACCOUNT` | 公開 / ワーカー | 非公開ワーカーを呼び出す OIDC 配信用 SA のメールアドレス |
| `REFILL_NOTIFY_LIMIT` | ワーカー（任意） | 1 バッチあたりのキャンセル待ち Push 送信人数（正の整数、既定 `3`） |
| `APPLICATION_REVIEW_TIMEOUT_MINUTES` | ワーカー（任意） | 応募確認の無回答自動繰り上げまでの分数（正の整数、既定 `30`。未設定時は `APPLICATION_TIMEOUT_MINUTES` も参照） |

---

## デプロイ（staging / prod）とインフラ

### staging 環境

- **インフラ**: `infra/envs/staging/`（Firestore `(default)` DB、3 コレクションの TTL ポリシー、Cloud Tasks キュー `refill-staging-smoke`、テスト用シークレット `line-channel-secret`）
- **自動デプロイ**: `staging` ブランチへの PR マージ時に [`.github/workflows/deploy-staging.yml`](.github/workflows/deploy-staging.yml) が実行され、[`scripts/deploy-staging.sh`](scripts/deploy-staging.sh)（Terraform apply + 公開サービスデプロイ）→ [`scripts/deploy-staging-worker.sh`](scripts/deploy-staging-worker.sh)（同一 digest で非公開ワーカー `refill-staging-smoke` デプロイ）→ `scripts/check-health.sh` 検証まで自動で行います。
- **初回セットアップの IAM 要件**: 公開サービスには `allUsers` へ `roles/run.invoker`、公開サービス実行 SA（`refill-runtime`）およびワーカー実行 SA（`scripts/deploy-staging-worker.sh` で指定する SA）へ Firestore の `roles/datastore.user`・対象キューの `roles/cloudtasks.enqueuer`・配信用 SA への `roles/iam.serviceAccountUser`、配信用 SA へワーカーサービスの `roles/run.invoker` を付与します。

### prod 環境

- **インフラ**: [`infra/envs/prod/`](infra/envs/prod/README.md)（Firestore `(default)` DB、`webhookEvents` / `applications` / `conversationStates` の TTL ポリシー、Cloud Tasks キュー `refill-prod-line-receipts`、SA `refill-line-worker` / `refill-line-dispatch`、最小権限 IAM）。本番の `terraform apply` は手動承認フローで実施し、PR レビュー時は `./scripts/plan-prod.sh` で差分を確認します。
- **アプリデプロイ**: `main` ブランチへの PR マージまたは `workflow_dispatch` 時に [`.github/workflows/deploy-prod.yml`](.github/workflows/deploy-prod.yml) が GitHub **`prod` Environment**（手動承認ゲート・WIF 認証）を経て [`scripts/deploy-prod.sh`](scripts/deploy-prod.sh) → [`scripts/deploy-prod-worker.sh`](scripts/deploy-prod-worker.sh) → `scripts/check-health.sh` を実行します。既存の店舗別シークレット・スタッフ ID 環境変数は保持されます。

### Firestore TTL について

TTL は店舗配下を含む `webhookEvents`・`applications`・`conversationStates` の 3 コレクショングループ全体に適用されます。`expiresAt` は Firestore の Timestamp 型で保存され、期限切れから削除までは通常 24 時間以内です（TTL はサブコレクションを削除しません）。詳細は [Firestore の TTL 仕様](https://docs.cloud.google.com/firestore/native/docs/ttl) を参照してください。

---

## ローカルビルド・テスト

Node.js 22.x 環境で CI（[`.github/workflows/staging-app-check.yml`](.github/workflows/staging-app-check.yml)）と同等のビルド・単体テスト・HTTP 署名検証を実行できます。

```sh
# 依存インストールと TypeScript ビルド
npm ci
npm run build

# 全単体・結合テストの実行
node --test \
  scripts/test-line-receipts.mjs \
  scripts/test-firestore-adapter.mjs \
  scripts/test-store-admin.mjs \
  scripts/test-store-admin-line.mjs \
  scripts/test-line-messaging.mjs \
  scripts/test-waitlist-refill.mjs \
  scripts/test-waitlist-customer.mjs \
  scripts/test-application-flow.mjs \
  scripts/test-staff-notifier.mjs \
  scripts/test-richmenu.mjs \
  scripts/test-staff-id-lookup.mjs \
  scripts/test-line-worker.mjs \
  scripts/test-onboarding.mjs

# デプロイスクリプトの認証なし検証（staging / prod）
bash scripts/test-deploy-staging.sh
bash scripts/test-deploy-prod.sh

# ローカル起動時の Webhook 署名検証（公開サービス起動後に別シェルで実行）
LINE_CHANNEL_SECRET='<TEST_SECRET>' node scripts/verify-staging-webhook.mjs http://127.0.0.1:8080
```
