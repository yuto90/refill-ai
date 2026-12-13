# refill-ai

refill-ai は、店舗の予約台帳にも既存公式 LINE（Webhook・Lステップ・手動チャット等）にも一切干渉せず、**URL を 1 つ置くだけで後付けできる“隙間家具”型のキャンセル枠再販ツール** です。

Webhook を使わない純粋な **LIFF 駆動（LIFF Web 画面 ＋ 公式 LINE の Push 送信のみ）** 構成で、キャンセルが発生したときにスタッフが LIFF 管理画面から登録したキャンセル枠だけを管理し、**キャンセル待ち登録者への少人数 Push お知らせ → お客さまの 1 タップ応募 → スタッフの OK／見送り → 確定（または自動繰り上げ・次バッチ自動 Push・開始 1 時間前自動締切）** までを LINE 上で完結させます。

## ドキュメント

- [アキウメ（AkiUme）紹介 LP・プライバシーポリシー運用ガイド（文言・フォーム URL・デモ動画・OGP 差し替え）](docs/lp.md)
- [新店舗の導入手順（LIFF 駆動・staging / prod オンボーディング・本番運用）](docs/onboarding.md)
- [全機能の実機確認チェックリスト（LIFF 画面＋公式 LINE Push 通知）](docs/line-e2e-checklist.md)
- [本番 Terraform 基盤（infra/envs/prod）](infra/envs/prod/README.md)

---

## プロダクト概要と主要フロー

1. **お客さまのキャンセル待ち登録・確認・解除（LIFF 画面）**
   - **登録タブ**（`https://liff.line.me/<LIFF_ID>?tab=register`）: 初回のみプロフィール（お名前・店舗メニュー選択または希望施術の自由入力・新規／再来）を保存し、希望日（本日〜30 日以内）を登録します。2 回目以降はプロフィール入力を省略して希望日を選べます。
   - **確認・解除タブ**（画面内タブ切替、または `https://liff.line.me/<LIFF_ID>?tab=manage`）: 登録中のキャンセル待ち一覧の確認・解除やプロフィール変更を行います。
   - 既存のリッチメニュー・Lステップ・案内導線に LIFF URL を 1 つ貼るだけで導入できます（任意で URI 型の **1 ボタン構成** 専用リッチメニュー「キャンセル待ち」→ `?tab=register` を登録するスクリプトも同梱）。
2. **スタッフのキャンセル枠登録・状況確認・メニュー管理（LIFF 管理画面）**
   - **管理画面**（`https://liff.line.me/<LIFF_ID>?view=admin`）: 登録済みスタッフ（店舗あたり最大 5 名）が、**「枠登録」**（カレンダー＆時刻＆枠長ボタン 30/45/60/90/120 分または 15〜480 分の整数）・**「日別状況」**（枠・応募・待機状況の確認、枠の一時停止／再開、募集取り消し）・**「メニュー管理」**（メニュー追加、受付中／休止中の切替）を行います。
   - **管理 URL の標準運用**: お客さま画面からは管理画面へのリンクを出さず、スタッフ管理 URL（`?view=admin`）は **公式 LINE 管理者だけが見られるエリア（LINE Official Account Manager の管理側・管理者向けメモ等）** に記載・共有してアクセスします（応募確認 Push カードからはそのまま `?view=admin-review&...` を開けます）。
   - 未登録のスタッフが `?view=admin` を開くと管理操作はブロックされ、画面上に **「自分のスタッフ ID」** とコピーボタンが表示されるため、管理者へ共有して安全にスタッフ登録できます。
   - 店舗メニュー未登録（0 件）でも自由記述モードでそのまま運用できます。
3. **少人数 Push → 1 タップ応募 → スタッフ OK／見送り → 確定**
   - 開始 1 時間以上先のキャンセル枠を登録すると、同じ希望日・条件一致のキャンセル待ち登録者（登録順の上位 `REFILL_NOTIFY_LIMIT` 名、既定 3 名）へ空き枠案内の Flex カード（LIFF 応募 URL ボタン付き）を Push 配信します。
   - お客さまが **「この枠に応募する」**（`?view=apply&slotId=...`）を開いて **「この内容で応募する」** を 1 タップすると、先頭の応募者について登録スタッフ全員（最大 5 名）へ応募確認 Flex カード（`?view=admin-review&slotId=...&applicationId=...` ボタン付き）が届きます。
   - スタッフが **「OK（予約を確定する）」** を押すと対象のお客さまへ確定通知、他の応募者へ「埋まりました」通知を一括 Push 送信します。
   - スタッフが **「見送り（次の候補へ）」** を押した場合、または無回答のままタイムアウト（既定 30 分、`APPLICATION_REVIEW_TIMEOUT_MINUTES` で調整可）した場合は次の待機応募者へ自動繰り上げし、応募者が尽きた場合は未通知のキャンセル待ち登録者へ次バッチを自動 Push します。
   - 開始時刻の **1 時間前** までに決まらなかった枠は自動で募集終了（`closedReason: auto_closed`）し、応募者とスタッフへ終了通知を Push 送信します。

---

## アーキテクチャ

同じビルド済みコンテナイメージ（Node.js 22 / TypeScript / Hono）を環境変数 `REFILL_SERVICE_ROLE` で切り替え、**公開 LIFF サービス** と **非公開ワーカー** の 2 サービス構成で運用します。

| コンポーネント | 役割・主なエンドポイント |
| --- | --- |
| **Cloud Run 公開サービス**（既定ロール） | ・`GET /health`: 稼働確認（`staging` のみ `X-Cloud-Run-Revision` 付与）<br>・`GET /liff/:tenantId`: 店舗別 LIFF HTML シェル配信（CSP 等のセキュリティヘッダ付き）<br>・`GET /liff/assets/*`: 許可リスト制の静的アセット（`styles.css`・`common.js`・`customer.js`・`admin.js`）<br>・`GET /api/liff/:tenantId/config`: 無認証の公開設定（店舗 ID・LIFF ID・受付中メニュー一覧）<br>・`/api/liff/:tenantId/*`: LIFF ID トークン認証（LINE OAuth2 verify API で検証）付きお客さま API（`/me`・`/profile`・`/waitlists`・`/waitlists/:waitlistId`・`/slots/:slotId/apply`）およびスタッフ認可付き管理 API（`/admin/summary`・`/admin/slots`・`/admin/slots/:slotId/block`・`/admin/slots/:slotId/cancel`・`/admin/slots/:slotId/applications/:applicationId`・`.../approve`・`.../reject`・`/admin/menus`・`/admin/menus/:menuId`）<br>・即時 Push 通知の送信と、Cloud Tasks への遅延タスク投入を担当。`/internal/*` や未定義パスはすべて HTTP 404。 |
| **Cloud Run 非公開ワーカー**（`REFILL_SERVICE_ROLE=line-receipt-worker` または `refill-worker`） | 内部 ingress・IAM 認証必須（`--ingress=internal --invoker-iam-check`）。Cloud Tasks からの OIDC 認証リクエストのみを受理。<br>・`GET /health`: 稼働確認<br>・`POST /internal/refill-notify`: キャンセル待ちへの少人数 Push（初回・次バッチ）<br>・`POST /internal/application-timeout`: 応募確認の無回答タイムアウト自動繰り上げ／次バッチ自動 Push<br>・`POST /internal/slot-auto-close`: 開始 1 時間前の自動締切・終了通知 Push |
| **Cloud Tasks** | 公開サービス・非公開ワーカー間で遅延タスク 3 本（少人数 Push・タイムアウト・自動締切）を単一キューで管理（staging: `refill-staging-smoke`、prod: `refill-prod-line-receipts`）。 |
| **Firestore（Native モード）＋ TTL** | 店舗単位（`tenants/<店舗ID>/...`）で `slots`・`menus`・`waitlists`・`waitlistProfiles`・`applications`・`refillDispatches`・`waitlistGuards` を管理。`applications` コレクショングループに `expiresAt` TTL ポリシーを設定。 |

---

## 店舗管理とオンボーディング

各店舗は小文字英字で始まる 48 文字以内の英小文字・数字・ハイフン（`^[a-z][a-z0-9-]{0,47}$`、`default` は予約）の店舗 ID で識別します。

- LINE Developers では、対象店舗の Messaging API チャネルと **同一プロバイダー配下** に LINE ログインチャネル（公式アカウントリンク済み）と LIFF アプリ（Endpoint URL `https://<PUBLIC_URL>/liff/<店舗ID>`、Scope `openid`）を作成します。
- 公開サービス・非公開ワーカーの双方へ、Push 用長期アクセストークン（Secret Manager 数値版固定 `LINE_TENANT_ACCESS_TOKEN_<ID大文字・_>`）・LIFF ID（`LINE_TENANT_LIFF_ID_<ID大文字・_>`）・スタッフ LINE ユーザー ID（`LINE_TENANT_STAFF_USER_IDS_<ID大文字・_>`、最大 5 名）を設定します。
- 店舗の新規接続・スタッフ ID 更新・任意リッチメニュー登録・疎通確認はスクリプトで実行できます（詳細は [docs/onboarding.md](docs/onboarding.md)）。

```sh
# 新規店舗の接続設定（staging 例。prod は --env prod と --project / --public-service / --worker-service を明示）
bash scripts/onboard-tenant.sh --env staging --liff-id '<LIFF_ID>' demo-salon --staff-ids '<ID1>,<ID2>'

# スタッフ ID のみ後から更新（未登録スタッフが ?view=admin を開くと自分のスタッフ ID をコピーできます）
bash scripts/onboard-tenant.sh --env staging demo-salon --staff-ids-only --staff-ids '<ID1>,<ID2>'

# 任意：キャンセル待ち 1 ボタンリッチメニューの登録（URI 型・全面 1 エリア: ?tab=register）
node scripts/setup-richmenu.mjs --tenant demo-salon --liff-id '<LIFF_ID>' --store-name '<店舗名>' --color '#1E6B52'

# 接続後の疎通確認（/health・LIFF HTML・無認証 401・LINE API・任意リッチメニュー・両サービスの LIFF ID / スタッフ ID 一致の 7 項目）
node scripts/check-tenant.mjs --env staging demo-salon
```

---

## 環境変数

| 環境変数 | 対象 | 用途 |
| --- | --- | --- |
| `APP_ENV` | 公開 / ワーカー | `staging` または `prod`（`staging` のみ `/health` に `X-Cloud-Run-Revision` を付与） |
| `REFILL_SERVICE_ROLE` | ワーカー | `line-receipt-worker`（または `refill-worker`）を指定すると非公開ワーカーモードで起動 |
| `GOOGLE_CLOUD_PROJECT` / `TASKS_REGION` | 公開 / ワーカー | Cloud Tasks キューのプロジェクト ID とリージョン（既定 `asia-northeast1`） |
| `LINE_TASK_QUEUE` | 公開 / ワーカー | キュー名。ワーカーは `X-CloudTasks-QueueName` の一致を検証して別キューからの配送を拒否 |
| `LINE_WORKER_URL` | 公開 / ワーカー | 非公開ワーカーの HTTPS オリジン（配送先 URL と OIDC audience の決定に使用） |
| `LINE_TASK_SERVICE_ACCOUNT` | 公開 / ワーカー | 非公開ワーカーを呼び出す OIDC 配信用 SA のメールアドレス |
| `REFILL_NOTIFY_LIMIT` | ワーカー（任意） | 1 バッチあたりのキャンセル待ち Push 送信人数（正の整数、既定 `3`） |
| `APPLICATION_REVIEW_TIMEOUT_MINUTES` | 公開 / ワーカー（任意） | 応募確認の無回答自動繰り上げまでの分数（正の整数、既定 `30`。未設定時は `APPLICATION_TIMEOUT_MINUTES` も参照） |
| `LINE_TENANT_ACCESS_TOKEN_<ID>` | 公開 / ワーカー | 店舗別 Push 用長期アクセストークン（Secret Manager 数値版固定） |
| `LINE_TENANT_LIFF_ID_<ID>` | 公開 / ワーカー | 店舗別 LIFF ID（例: `2000000000-AbCdEfGh`）。ログインチャネル ID は先頭数値から自動解決（必要時は `LINE_TENANT_LOGIN_CHANNEL_ID_<ID>` で上書き可） |
| `LINE_TENANT_STAFF_USER_IDS_<ID>` | 公開 / ワーカー | 店舗別スタッフ LINE ユーザー ID（カンマ区切り、最大 5 名） |

---

## デプロイ（staging / prod）とインフラ

### staging 環境

- **インフラ**: `infra/envs/staging/`（Firestore `(default)` DB、`applications` の TTL ポリシー、Cloud Tasks キュー `refill-staging-smoke`）
- **自動デプロイ**: `staging` ブランチへの PR マージ時に [`.github/workflows/deploy-staging.yml`](.github/workflows/deploy-staging.yml) が実行され、[`scripts/deploy-staging.sh`](scripts/deploy-staging.sh)（Terraform apply + 公開サービスデプロイ）→ [`scripts/deploy-staging-worker.sh`](scripts/deploy-staging-worker.sh)（同一 digest で非公開ワーカー `refill-staging-smoke` デプロイ）→ `scripts/check-health.sh` 検証まで自動で行います。
- **初回セットアップの IAM 要件**: staging の IAM は Terraform 外で管理するため、初回構築時に公開サービスへ `allUsers` の `roles/run.invoker`、公開サービス実行 SA（`refill-runtime`）およびワーカー実行 SA（`refill-smoke-worker`）へ Firestore の `roles/datastore.user`・対象キューの `roles/cloudtasks.enqueuer`・配信用 SA（`refill-smoke-dispatch`）への `roles/iam.serviceAccountUser`、Cloud Tasks サービスエージェント（`service-<PROJECT_NUMBER>@gcp-sa-cloudtasks.iam.gserviceaccount.com`）へ配信用 SA の `roles/iam.serviceAccountUser`、配信用 SA へワーカーサービスの `roles/run.invoker` が付与されていることを確認してください（詳細は [docs/onboarding.md](docs/onboarding.md#1-3-初回環境構築時の-firestore--cloud-tasks-iam-権限確認補足)）。

### prod 環境

- **インフラ**: [`infra/envs/prod/`](infra/envs/prod/README.md)（Firestore `(default)` DB、`applications` の TTL ポリシー、Cloud Tasks キュー `refill-prod-line-receipts`、SA `refill-line-worker` / `refill-line-dispatch`、最小権限 IAM）。本番の `terraform apply` は手動承認フローで実施し、PR レビュー時は `./scripts/plan-prod.sh` で差分を確認します。
- **アプリデプロイ**: `main` ブランチへの PR マージまたは `workflow_dispatch` 時に [`.github/workflows/deploy-prod.yml`](.github/workflows/deploy-prod.yml) が GitHub **`prod` Environment**（手動承認ゲート・WIF 認証）を経て [`scripts/deploy-prod.sh`](scripts/deploy-prod.sh) → [`scripts/deploy-prod-worker.sh`](scripts/deploy-prod-worker.sh) → `scripts/check-health.sh` を実行します。`--update-env-vars` のみを使用するため、既存の店舗別 Secret・LIFF ID・スタッフ ID 環境変数は保持されます。

### Firestore TTL について

TTL は店舗配下を含む `applications` コレクショングループ全体に適用されます。`expiresAt` は Firestore の Timestamp 型で保存され、期限切れから削除までは通常 24 時間以内です（TTL はサブコレクションを削除しません）。詳細は [Firestore の TTL 仕様](https://docs.cloud.google.com/firestore/native/docs/ttl) を参照してください。

---

## ローカルビルド・テスト

Node.js 22.x 環境で CI（[`.github/workflows/staging-app-check.yml`](.github/workflows/staging-app-check.yml)）と同等のビルド・全 14 テストスイート・デプロイ検証を実行できます。

```sh
# 依存インストールと TypeScript ビルド
npm ci
npm run build

# 全単体・結合テスト（全 14 スイート）
node --test \
  scripts/test-firestore-adapter.mjs \
  scripts/test-store-admin.mjs \
  scripts/test-line-messaging.mjs \
  scripts/test-waitlist-refill.mjs \
  scripts/test-application-flow.mjs \
  scripts/test-staff-notifier.mjs \
  scripts/test-richmenu.mjs \
  scripts/test-liff-auth.mjs \
  scripts/test-liff-customer-api.mjs \
  scripts/test-liff-admin-api.mjs \
  scripts/test-liff-pages.mjs \
  scripts/test-lp-pages.mjs \
  scripts/test-line-worker.mjs \
  scripts/test-onboarding.mjs

# デプロイスクリプトの認証なし検証（staging / prod）
bash scripts/test-deploy-staging.sh
bash scripts/test-deploy-prod.sh
```
