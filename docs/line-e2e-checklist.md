# E2E 検証・実機確認チェックリスト（自動 E2E スイート＋実機 LINE スモーク）

`refill-ai` の品質保証は、**「自動 E2E スイート（GitHub Actions `Run staging E2E` / `npm run e2e:lp` + 条件付き `npm run e2e:staging`）で自動検証する範囲」** と、**「初回オンボーディング・実機 LINE スモーク（手動）で確認する最小範囲」** の役割分担で運用します。

> - 本チェックリストでは機密値・実在のユーザー ID・個人情報を記載しません。コマンド例の変数値は対象環境（staging / prod）の値に置き換えて実行してください。
> - **自動実行の前提**：`Deploy staging` 内の `Run staging E2E`（`.github/workflows/staging-e2e.yml`）では、`npm run e2e:lp` は常時実行されますが、`npm run e2e:staging` は `require_staging_flow: false` の条件付き実行です。GitHub `staging` Environment Secret `E2E_AUTH_SECRET` が未登録の場合は `::notice::Skipping npm run e2e:staging` でスキップして成功終了し得るため、**対象 run のステップログで 7 シナリオ実行 PASS（非スキップ）を確認できた場合のみ自動検証済み** とみなします（スキップ時は調整済み排他枠内でのローカル補完または開発者等による手動 `workflow_dispatch --ref staging -f require_staging_flow=true` が必要）。

---

## 役割分担サマリー

| 検証領域 | 担当 | 実行条件・タイミング | 主な担保内容 |
| --- | --- | --- | --- |
| **LP・プライバシーポリシー回帰** | 自動 E2E（`npm run e2e:lp`） | `staging` マージ毎に **常時自動実行**（`Deploy staging` → `Run staging E2E`）＋必要時ローカル | `/`・`/privacy` 4 ブレークポイントの DOM／レイアウト（横スクロール 0px）・主要アセット＆画像読み込み／主要アイコン `img.decode()`・ヘッダ／FAQ／デモ拡大モーダル＋スクショ 8 枚撮影 |
| **LIFF 全画面＆LINE フロー回帰** | 自動 E2E（`npm run e2e:staging`） | `staging` マージ毎に **条件付き自動実行**（`E2E_AUTH_SECRET` 設定済み時に実行・非スキップ確認必須）＋必要時ローカル（排他枠）／手動 `workflow_dispatch` | 認証認可境界・メニュー 0 件自由入力＆管理・日付指定＆ゆる登録・実 Cloud Tasks Push・段階案内・応募／見送り／タイムアウト／OK 確定・自動解除・JST 1 日 1 回制限・レポート金額後入力・自動締切・LIFF 7 画面視覚チェック＆スクショ 14 枚撮影 |
| **初回開通・実機 LINE 固有の確認** | **手動スモーク（本書 第 2 部）** | 新規店舗オンボーディング時（実店舗は `monthlyStats` 非加算の読み取り中心確認のみ、書き込みを伴う 1 周スモークはテスト専用店舗限定）・Flex／LIFF OAuth／実配信に関わる変更時 | `check-tenant.mjs` 疎通・実 LINE 友だち追加・実 LIFF OAuth ログイン遷移・スタッフ ID 登録・（テスト専用店舗限定）実 LINE トーク上の Flex 表示＆ボタン遷移・実端末 Push 到達・Cloud Run 実ログ PII 確認 |

---

## 第 1 部：自動 E2E スイートで自動検証される範囲（非スキップ確認前提）

`staging` へ PR がマージされると、`.github/workflows/deploy-staging.yml`（`Deploy staging`）が `merge` → `release` → `e2e`（`.github/workflows/staging-e2e.yml` の `Run staging E2E`）の順で実行します。実行前後には `scripts/check-health.sh` で配備公開リビジョンの一致を照合し、スクリーンショットと HTML レポートを Artifact `staging-e2e-artifacts-<run_id>-<run_attempt>`（14 日保持、`e2e-artifacts/lp/`, `e2e-artifacts/liff/`［`e2e:staging` 実行時］, `playwright-report/lp/`, `playwright-report/staging/`［`e2e:staging` 実行時］, 失敗時 `e2e-artifacts/lp/test-results/`・`e2e-artifacts/test-results/`・`test-results/`）へ保存します。

### ローカル補完実行コマンド（`refill-qa` / 開発者）

> **並行リセット競合の防止（必須）**：GitHub Actions の `concurrency: staging-e2e` は `.github/workflows/staging-e2e.yml` ジョブ間のみの排他であり、ローカルの `npm run e2e:staging` は参加しません。Actions の `Run staging E2E` や他のローカル実行と並行実行すると、双方の `beforeAll` / `afterAll` の `POST /api/liff/e2e-test-salon/_e2e/reset` が互いの枠・Push ログを消去します。
> - ローカルでの `npm run e2e:staging` は、**開始から終了まで `staging` マージ・手動 `workflow_dispatch`・他のローカル実行を止められる調整済み排他枠内でのみ実施** してください。
> - 未完了 run の確認は `e2e:lp` の前ではなく **`e2e:staging` 実行直前** に行い、排他確認・生シークレット検証・`npm run e2e:staging` 実行を **単一のサブシェル（先頭 `set -euo pipefail`）** 内で直結実行してください（API 取得失敗・GitHub API 1 ステータス 1,000 件上限到達・未完了 run 1 件以上・NUL バイト／形式違反・`cat` 失敗のいずれでも即非ゼロ終了し、`npm run e2e:staging` へ絶対に進みません）。

1. **LP E2E（認証不要・排他不要）**：
```sh
E2E_BASE_URL="https://refill-ai-staging-viacaemjva-an.a.run.app"
E2E_BASE_URL="$E2E_BASE_URL" npm run e2e:lp
```

2. **staging マルチユーザー E2E（調整済み排他枠内・単一サブシェルで排他確認＋生バイト検証＋実行）**：
```sh
(
  set -euo pipefail
  set +x

  # 1. e2e:staging 実行直前の排他確認（API 失敗 / 1,000 件上限到達 / 未完了 run >= 1 で即中止）
  active_total=0
  for st in queued in_progress waiting pending requested; do
    api_pages=$(gh api --paginate --slurp "repos/yuto90/refill-ai/actions/runs?per_page=100&status=${st}")
    over_limit=$(printf '%s' "$api_pages" | jq '[.[].total_count // 0 | select(. >= 1000)] | length')
    if [[ ! "$over_limit" =~ ^[0-9]+$ || "$over_limit" -gt 0 ]]; then
      echo "Aborting local e2e:staging: status=${st} reached GitHub API 1000-run cap." >&2
      exit 1
    fi
    count=$(printf '%s' "$api_pages" | jq '[.[].workflow_runs[]
        | select(
            .path == ".github/workflows/deploy-staging.yml"
            or .path == ".github/workflows/staging-e2e.yml"
            or .name == "Deploy staging"
            or .name == "Staging E2E"
          )
      ] | length')
    if [[ ! "$count" =~ ^[0-9]+$ ]]; then
      echo "Failed to inspect active staging runs for status=${st}" >&2
      exit 1
    fi
    active_total=$((active_total + count))
  done
  if (( active_total > 0 )); then
    echo "Aborting local e2e:staging: ${active_total} active Deploy staging / Staging E2E run(s) found." >&2
    exit 1
  fi

  # 2. 生シークレット専用ファイル（権限 600・リポジトリ外、source 禁止）の生バイト検証
  SECRET_FILE="/etc/refill-qa/e2e-auth-secret"
  if [[ ! -f "$SECRET_FILE" || ! -r "$SECRET_FILE" ]]; then
    echo "Secret file is missing or unreadable: ${SECRET_FILE}" >&2
    exit 1
  fi
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const buf = readFileSync(process.argv[1]);
    if (buf.includes(0)) process.exit(1);
    const val = buf.toString("utf8");
    if (!/^[A-Za-z0-9._~+\/:=-]{32,}$/.test(val)) process.exit(1);
  ' "$SECRET_FILE"

  # 3. 検証通過後のみ cat の終了コードを直接評価して読み込み、e2e:staging を実行
  E2E_AUTH_SECRET=$(cat "$SECRET_FILE")
  export E2E_AUTH_SECRET
  E2E_BASE_URL="https://refill-ai-staging-viacaemjva-an.a.run.app" \
    E2E_TENANT_ID="e2e-test-salon" \
    npm run e2e:staging
)
```

### 1-1. LP 自動 E2E（`e2e/lp.spec.mjs`：10 テスト・8 スクショ・常時実行）

- **`/`・`/privacy` の 4 ブレークポイント表示検証（8 テスト・8 スクショ）**：
  - `375x812`・`390x844`・`1280x800`・`1440x900` の各ビューポートで HTTP 200・タイトル・`main#main-content` 可視・全 `<img>` の読み込み完了と有効寸法（`complete && naturalWidth > 0 && naturalHeight > 0`）・横スクロール 0px（`scrollWidth <= clientWidth`）・コンソール／ページ／HTTP 4xx-5xx／ネットワーク失敗 0 件を検証し、`e2e-artifacts/lp/` にフルページスクショ 8 枚（`lp-*.png`, `privacy-*.png`）を保存。
- **主要アセット検証（1 テスト）**：
  - `/` で `/lp/assets/styles.css`・`/lp/assets/lp.js` の HTTP 200・適用状態、イラスト画像（2 件以上）の読み込み完了、ヘッダ／フッタのインラインブランドロゴ SVG、およびヘッドアイコン群（`/lp/assets/favicon.svg`・`/lp/assets/apple-touch-icon.png`・`/lp/assets/og-image.png`）の実 Chromium `img.decode()` を検証。
  - `/privacy` で `/lp/assets/styles.css` の HTTP 200、ヘッダ／フッタのインラインブランドロゴ SVG、および `/lp/assets/favicon.svg` の実 Chromium `img.decode()` を検証。
- **インタラクティブ UI 検証（1 テスト）**：
  - スティッキーヘッダのスクロール状態（`.is-scrolled`）、FAQ `<details.lp-faq-item>` の開閉と `aria-expanded` 同期、デモ拡大モーダル `#lp-demo-dialog` の開閉（閉じるボタン＆`Escape` キー）を検証。
- ※LP 自動 E2E は **DOM・レイアウト（横スクロール 0px）・エラー 0 件・全 `<img>` 読み込み完了＆主要ヘッドアイコンの `img.decode()` 検証＋フルページスクショ 8 枚撮影** であり、画像ピクセル差分比較（visual regression diff）は行いません。配色・文字詰め等のデザイン見た目確認は Artifact スクショの目視確認と区別してください。

### 1-2. staging マルチユーザー LIFF／LINE フロー自動 E2E（`e2e/staging-flow.spec.mjs`：全 7 シナリオ直列・LIFF 14 スクショ・条件付き自動実行）

- **実行環境と安全境界**：
  - 通常操作・データ変更・リセットの対象は staging 専用テスト店舗 **`e2e-test-salon` のみ**（`default`・`demo-salon`・`prod` ホストは操作対象外・拒否。シナリオ 1 で `demo-salon` に対する `e2e.*` トークンの `401` 遮断と `POST /api/liff/demo-salon/_e2e/reset` の `404` 遮断という拒否境界確認のみを行う）。
  - テストアカウント：スタッフ `Ue2e_staff_1`（`E2E_STAFF_USER_ID` 既定値）、顧客 `Ue2e_cust_a`（E2Eテスト花子 / 再来）・`Ue2e_cust_b`（E2Eテスト太郎 / 新規）・`Ue2e_cust_c`（E2Eテスト美咲 / 再来）（JST 日跨ぎ時の正の対照用 `Ue2e_cust_d`）。
  - `beforeAll` / `afterAll` の双方で `POST /api/liff/e2e-test-salon/_e2e/reset` を呼び出し、テストデータを自動初期化・クリーンアップする。
  - `test.use({ trace: 'off' })` により署名済み `e2e.*` トークンを Playwright trace に残さない。
  - `e2e/helpers/liff-test-client.mjs` が `https://static.line-scdn.net/liff/edge/2/sdk.js` を同一オリジン限定でモック差し替えし、Push 配信は実 Cloud Tasks → 非公開ワーカー（`/internal/refill-notify` 等）経由で `e2e-test-salon` 専用 Push キャプチャ（`GET /api/liff/e2e-test-salon/_e2e/push-logs`）へ記録・検証する。

| # | シナリオ | 自動検証される具体内容 |
| --- | --- | --- |
| **1** | **認証・認可境界** | 未認証 `401`（`/me`, `/admin/summary`, `/_e2e/reset`）、改ざん `e2e.*` トークン `401`、非スタッフ `403`（`/admin/*`, `/_e2e/*`）、保護テナント `demo-salon` への `e2e.*` トークン `401` 遮断（偽造署名含む）＆ `POST /api/liff/demo-salon/_e2e/reset` `404` 遮断確認、非スタッフ `?view=admin` で「スタッフ権限が未登録です」表示 |
| **2** | **プロフィール登録（0 件自由入力）＆メニュー管理** | 初期メニュー 0 件（`hasMenus: false`）での顧客 A 自由記述プロフィール＋キャンセル待ち登録、管理 LIFF（`?view=admin&section=menus`）でのメニュー追加（`カット＋カラー` 60 分 9,800 円・`ヘッドスパ` 30 分 単価未設定）・単価保存／クリア・休止／受付中トグルと `/config` 公開メニュー反映 |
| **3** | **日付指定＆ゆる登録フルライフサイクル** | 顧客 A のプロフィール再設定＆日付指定キャンセル待ち登録、顧客 B・C のゆる登録（6 マス全選択→60 日有効期限検証→確認・解除タブ「延長（今日から60日）」で `version`/`updatedAt`/`expiresAt` 更新確認→`?flex=stop` で停止→再登録） |
| **4** | **枠登録→実 Cloud Tasks 初回 Push→段階案内→応募→見送り／タイムアウト繰り上げ** | スタッフ管理 LIFF からの枠登録（対象者プレビュー「日付指定 1 人」「ゆる登録 2 人」確認）→非公開ワーカー `/internal/refill-notify` からの初回日付指定 Push（`source: 'worker'`・LIFF URI・PII 非含有、B/C 未通知確認）→`/_e2e/trigger`（`refill-escalate`）で B/C へゆる登録 Flex 通知（`?flex=stop` ボタン・PII 非含有）→B/A/C が `?view=apply` から応募→スタッフ応募確認 Push（`ゆる登録から`・altText/URI PII 非含有）→管理確認画面（`?view=admin-review`）で B「見送り」→A 繰り上げ→`/_e2e/trigger`（`application-timeout`）で A タイムアウト→C 繰り上げ |
| **5** | **スタッフ OK 確定→自動解除→JST 1 日 1 回制限→回復売上レポート＆UI 金額後入力** | 管理確認画面で C を「OK（予約を確定する）」→勝者 C へ予約確定 Flex（「またゆるく待つ」ボタン `?tab=register&mode=flex`・PII 非含有）＆他応募者 A/B へ「埋まりました」通知（PII 非含有）→勝者 C の日付指定＆ゆる登録双方の自動解除確認→Slot 2 作成による JST 1 日 1 回制限検証（A 受信・同日既通知 B 非重複、JST 日跨ぎ時は `Slot 2b`＋顧客 D で厳密検証）→管理レポート画面（`?view=admin&section=report`）で金額未入力（`¥0` / `金額未入力：1件`）へ `5500` をブラウザ入力・保存→KPI `¥5,500`・`金額未入力：0件`・API `amountSource: 'manual'` 反映確認 |
| **6** | **開始 1 時間前の自動締切** | Slot 3 作成＋顧客 B 応募→`/_e2e/trigger`（`slot-auto-close`）で `status: 'closed'` / `closedReason: 'auto_closed'` / `closedApplicationCount: 1`、応募画面 `canApply: false` (`slot_closed`)、顧客 B・スタッフ双方への自動締切 Push（PII 非含有）を検証 |
| **7** | **LIFF 7 画面 × 2 ビューポート視覚検証（14 スクショ）** | `customer-register`（`?tab=register`）・`customer-flex`（`?tab=register&mode=flex`）・`customer-manage`（`?tab=manage`）・`customer-apply`（`?view=apply&slotId=...`）・`admin-summary`（`?view=admin&section=summary`）・`admin-menus`（`?view=admin&section=menus`）・`admin-report`（`?view=admin&section=report`）の計 7 画面 × `390x844` / `1280x800` で HTTP 200 応答・主要可視要素の表示・横スクロール 0px・コンソール／ページ／HTTP／ネットワークエラー 0 件を検証し、`e2e-artifacts/liff/` に 14 枚のフルページスクショを保存 |

- ※LIFF シナリオ 7 は **7 画面 × 2 ビューポートの HTTP 200 応答・主要可視要素の表示・横スクロール 0px・エラー 0 件の検証＋フルページスクショ 14 枚撮影** であり、LP のような明示的な画像 `img.decode()` チェックや画像ピクセル差分比較は行いません。デザイン細部の見た目確認は Artifact スクショの目視確認と区別してください。

### 1-3. 自動 E2E でモック化されている境界（第 2 部で実機確認する理由）

- LIFF SDK（`static.line-scdn.net/liff/edge/2/sdk.js`）および LINE ログイン OAuth 画面遷移はモック化されている。
- LINE Messaging API への実外部送信は `e2e-test-salon` 専用 Push キャプチャに置換されている（実 LINE トーク画面での Flex レンダリング・実端末プッシュ通知到達は対象外）。
- 30 分無応募の段階切替・30 分無回答タイムアウト・開始 1 時間前自動締切の待機時間は `POST /api/liff/e2e-test-salon/_e2e/trigger` で短縮している。

---

## 第 2 部：初回オンボーディング・実機 LINE スモーク（手動）で確認する最小範囲

[新店舗の導入手順](./onboarding.md) に沿って staging または prod へ開通した店舗で、自動 E2E のモック外となる **実 LINE チャネル・実 LIFF OAuth・実端末 Flex／Push 到達** を最小手順で確認します。

### 実施前の前提と副作用隔離ルール（`monthlyStats`・`recoveries` 保護・必須）

- **`monthlyStats` および `recoveries` への永久加算の注意**：
  - キャンセル待ち登録（`waitlistAdded`）・枠作成（`slotsPosted`）・応募（`applications`）は実行時点で Firestore の `monthlyStats` に加算され、**待ち解除や募集取り消しを行っても減算されない**（本番実店舗の月次レポートの募集数・応募数・埋まり率に試験データが残る）。
  - さらにスタッフの **「OK（予約を確定する）」** 操作は枠を `reserved` にし `recoveries` へ永久記録され取り消せないため、月次レポートの確定件数・回復金額にも試験データが永久残留する。
- **店舗種別ごとの実施範囲（厳守）**：
  - **実店舗（本番開通直後・稼働店舗）**：`monthlyStats`・`recoveries` を一切加算しない **読み取り中心の非破壊確認のみ** とし、**手順 2-1（`check-tenant.mjs`・非公開境界・セキュリティヘッダ）、手順 2-2（実 LINE 友だち追加・実 LIFF OAuth・スタッフ ID 登録・管理画面／メニュー・プロフィール画面の表示確認）、および手順 2-4（Cloud Run 実ログ確認）** のみを実施する。**手順 2-3（待ち登録・枠作成・応募・`OK 確定`）は実店舗では一切実行しないこと。**
  - **テスト専用店舗（staging テスト店舗や本番実運用データから分離された検証専用店舗）**：月次集計が実運用データと混ざらないため、**手順 2-1〜2-4 のすべて（手順 2-3 の 1 周スモーク含む）** を実施可。
- **実機 LINE アカウント（最小 2 台・役割厳密分離）**：
  - **スタッフ役**（公式 LINE 友だち追加済み。手順 2-2 で管理 LIFF から自分のスタッフ ID をコピーし登録するアカウント）
  - **お客さま役**（公式 LINE 友だち追加済み・**スタッフ未登録を維持するアカウント**。スタッフ ID 登録時に誤って含めないこと）
- **時間条件（実コード基準）**：キャンセル枠の登録・Push 配信・応募受付は、対象枠の開始時刻が **現在時刻から 1 時間（60 分）以上先** の場合のみ動作する。

### 2-1. 開通・チャネル設定＆非公開境界の確認（実店舗・テスト店舗共通・非破壊）

まず対象環境（staging または prod）の変数を設定する（`PUBLIC_URL` は対象環境の公開 Cloud Run サービス URL を `gcloud run services describe` で取得する）。

```sh
TENANT_ID="your-salon-id"
GCP_PROJECT_ID="your-gcp-project-id"
GCP_REGION="asia-northeast1"
PUBLIC_SERVICE="your-public-service"   # staging 例: refill-ai-staging
WORKER_SERVICE="your-worker-service"   # staging 例: refill-staging-smoke
PUBLIC_URL=$(gcloud run services describe "$PUBLIC_SERVICE" \
  --project="$GCP_PROJECT_ID" --region="$GCP_REGION" --format='value(status.url)')
```

- [ ] **`node scripts/check-tenant.mjs` の必須項目が実際に `PASS`（かつ `FAIL 0`）であること**：
  - `check-tenant.mjs` は、`GCP_PROJECT_ID` や `--public-service` が未指定だと項目 6（`LINE_TENANT_LIFF_ID_*`）や項目 7（`LINE_TENANT_STAFF_USER_IDS_*`）が `SKIP` になり、既定リッチメニュー未設定時は項目 5 が `SKIP`、スタッフ未登録（0 名）時は項目 7 が `SKIP` になる。**`FAIL 0` 単独で合格とせず、必要な確認項目が実際に `PASS` していることを確認すること**（項目 1〜4・6 は必須 `PASS`、専用リッチメニュー未導入時のみ項目 5 の `SKIP` を許容、スタッフ登録前は項目 7 の `SKIP` を許容し手順 2-2 のスタッフ登録後に再実行して項目 7 が `PASS` になることを確認）。
  ```sh
  # staging の場合
  node scripts/check-tenant.mjs --env staging \
    --project "$GCP_PROJECT_ID" \
    --region "$GCP_REGION" \
    --public-service "$PUBLIC_SERVICE" \
    --worker-service "$WORKER_SERVICE" \
    "$TENANT_ID"

  # prod の場合（--env prod と prod プロジェクト・サービス名を明示）
  node scripts/check-tenant.mjs --env prod \
    --project "$GCP_PROJECT_ID" \
    --region "$GCP_REGION" \
    --public-service "$PUBLIC_SERVICE" \
    --worker-service "$WORKER_SERVICE" \
    "$TENANT_ID"
  ```
  - うまくいかないときの確認先：[docs/onboarding.md#6-scriptscheck-tenantmjs-で疎通確認7-項目](./onboarding.md#6-scriptscheck-tenantmjs-で疎通確認7-項目)
- [ ] **公開サービスの廃止ルートおよび非公開ワーカー専用ルートがすべて `HTTP 404` を返すこと**：
  ```sh
  # 廃止ルート（/webhook/line*, /internal/line-receipt）および非公開ワーカー専用ルート（/internal/*）
  for path in \
    /webhook/line \
    "/webhook/line/${TENANT_ID}" \
    /internal/line-receipt \
    /internal/refill-notify \
    /internal/refill-escalate \
    /internal/application-timeout \
    /internal/slot-auto-close \
    /internal/monthly-report; do
    code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${PUBLIC_URL%/}${path}")
    printf '%s -> HTTP %s\n' "$path" "$code"
  done
  ```
  - 8 パスすべてが `HTTP 404` を返すこと（非公開ワーカーは `--ingress=internal --invoker-iam-check` で外部から直接到達不可）。
- [ ] **セキュリティヘッダ＆未認証遮断の確認**：
  - `GET "${PUBLIC_URL%/}/api/liff/${TENANT_ID}/me"`（無認証）が `HTTP 401`、未登録店舗 `GET "${PUBLIC_URL%/}/liff/nonexistent-tenant"` が `HTTP 404` を返すこと。
  - `curl -sSI "${PUBLIC_URL%/}/liff/${TENANT_ID}"` の応答ヘッダに `Content-Security-Policy`・`X-Content-Type-Options: nosniff`・`Cache-Control: no-store`・`Referrer-Policy: no-referrer` が含まれること。

### 2-2. 実 LINE 友だち追加・実 LIFF OAuth 遷移・スタッフ ID 登録（実店舗・テスト店舗共通・`monthlyStats` 非加算）

- [ ] **実 LINE からの LIFF 初回 OAuth 遷移＆未登録スタッフ遮断（お客さま役／登録前スタッフ役）**：
  1. 公式 LINE を友だち追加した端末から `https://liff.line.me/<LIFF_ID>?view=admin` を開く（任意導入リッチメニュー利用時はリッチメニュー「キャンセル待ち」→ `?tab=register` の表示遷移も確認。**実店舗では登録ボタンを押さず画面表示のみ確認する**）。
  2. LINE の初回権限同意（OAuth）後に LIFF が正常に開き、未登録アカウントでは **「スタッフ権限が未登録です」** と **「自分のスタッフ ID」**・**「スタッフ ID をコピー」** ボタンが表示され、店舗管理操作ができないこと。
  3. スタッフとして登録するアカウントの ID だけをコピーする（お客さま役として使うアカウントの ID は登録せず、未登録状態を維持する）。
- [ ] **スタッフ ID 登録と管理画面・設定表示の確認（スタッフ役）**：
  - **重要（全置換の注意）**：`scripts/onboard-tenant.sh --staff-ids-only` は追記ではなく、公開サービス・非公開ワーカー双方の `LINE_TENANT_STAFF_USER_IDS_<ID>` を **全置換** する。既存スタッフがいる店舗で追加・変更する場合は、**残す既存スタッフ全員分＋追加分の ID をカンマ区切り（最大 5 名）ですべて指定** すること（詳細手順：[docs/onboarding.md#4-スタッフ-id-の取得と登録最大-5-名](./onboarding.md#4-スタッフ-id-の取得と登録最大-5-名)）。
  ```sh
  # 有効にしたいスタッフ全員分の ID をカンマ区切りで指定（1〜5 名、お客さま役 ID は含めない）
  STAFF_USER_IDS="Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

  # staging の場合（prod の場合は --env prod を指定）
  bash scripts/onboard-tenant.sh --env staging \
    --project "$GCP_PROJECT_ID" \
    --region "$GCP_REGION" \
    --public-service "$PUBLIC_SERVICE" \
    --worker-service "$WORKER_SERVICE" \
    "$TENANT_ID" \
    --staff-ids-only \
    --staff-ids "$STAFF_USER_IDS"
  ```
  1. 登録後に手順 2-1 の `node scripts/check-tenant.mjs` を再実行し、**項目 7（`LINE_TENANT_STAFF_USER_IDS_*`）が `PASS`** になることを確認する。
  2. 登録済みスタッフ役の LINE から `https://liff.line.me/<LIFF_ID>?view=admin` を開き、**「スタッフ管理メニュー」**（`枠登録` / `日別状況` / `メニュー管理` / `レポート` の 4 タブ）および登録済みメニュー一覧が正常に表示されること（実店舗ではここで試験枠を作成しない）。
  3. 同じスタッフ役でお客さま画面（`?tab=register` / `?tab=manage`）を開いても、ヘッダに「スタッフ管理」等の管理画面遷移導線が露出せず、設定済みメニュー選択肢（または 0 件時の自由入力欄）が正常に表示されること。

### 2-3. 【テスト専用店舗限定・実店舗禁止】実 LINE トーク画面の Flex Message 表示・ボタン遷移・実端末 Push 到達（1 周スモーク）

> **重要**：本節の全手順（1. 待ち登録、2. 枠登録、3. 応募、4. `OK 確定`）は `monthlyStats` および `recoveries` に永久加算されるため、**本番実店舗では一切実行せず、月次集計が実運用データと混ざらないテスト専用店舗（staging テスト店舗や本番から分離された検証専用店舗）のみで実施してください。**

1. [ ] **お客さまキャンセル待ち登録（お客さま役）**：
   - お客さま役の LINE から `https://liff.line.me/<LIFF_ID>?tab=register` を開き、テスト用お名前・ご来店区分・メニュー（**店舗メニュー登録ありの場合は後続の 60 分枠に収まる所要時間 60 分以下のメニューを選択**。メニュー未登録時は自由記述）・ご希望日 `<日付1>`（現在から 2 時間以上先の枠を作る日）を登録する。
2. [ ] **枠登録→実 LINE Push 受信＆Flex 表示確認（スタッフ役→お客さま役）**：
   - スタッフ役が `?view=admin` の **「枠登録」** タブから `<日付1>` の現在より 2 時間以上先の枠（`60分`、またはお客さま役が選んだメニューの所要時間以上の枠長）を登録する。
   - お客さま役の **実 LINE トーク画面** に空き枠案内の Flex カード（altText `キャンセル待ちの空き枠が出ました`、日時・枠長・ボタン **「この枠に応募する」**）が届き、文字切れ・レイアウト崩れがないこと。
3. [ ] **実 Flex ボタン遷移からの 1 タップ応募→スタッフ応募確認 Flex 受信（お客さま役→スタッフ役）**：
   - お客さま役が Flex カードの **「この枠に応募する」** をタップして LIFF（`?view=apply&slotId=<SLOT_ID>`）へ遷移し、**「この内容で応募する」** をタップする。
   - 登録スタッフ全員（最大 5 名）の **実 LINE トーク画面** に応募確認 Flex カード **「キャンセル枠への応募が届きました」**（ボタン **「応募を確認する（OK / 見送り）」**）が届くこと。
   - スマートフォンの通知プレビュー（altText）にお客さま氏名や自由記述が含まれていないこと（`キャンセル枠への応募が届きました（<日時範囲>）`）。
4. [ ] **スタッフ OK 確定→確定 Flex 表示＆「またゆるく待つ」遷移（スタッフ役→お客さま役）**：
   - スタッフ役が Flex カードの **「応募を確認する（OK / 見送り）」** から LIFF（`?view=admin-review&...`）を開き、**「OK（予約を確定する）」** → **「OK で確定する」** をタップする。
   - お客さま役の **実 LINE トーク画面** に予約確定 Flex カードが届き、下部の **「またゆるく待つ」** ボタンからゆる登録画面（`?tab=register&mode=flex`）へ遷移できること。
5. [ ] **スモーク後の後処理**：
   - 途中で未確定のまま残した試験枠があれば管理画面 **「日別状況」** から **「募集取り消し」** で閉じる。
   - お客さま役の `?tab=manage` で試験キャンセル待ち・ゆる登録をすべて解除し、試験用に一時追加したダミーメニューがあれば削除または休止にする。

### 2-4. Cloud Run 実ログの個人情報・機密値非出力確認（実店舗・テスト店舗共通・非破壊）

- [ ] [付録: ログ確認コマンド早見表](#付録-ログ確認コマンド早見表) の `gcloud logging read` で公開サービス・非公開ワーカー双方の直近ログを確認し、お客さま氏名・自由記述の施術内容・LINE `userId`・ID トークン（`Authorization: Bearer ...`）・チャネルアクセストークンが一切出力されていないこと。

---

## 第 3 部：必要時のみ手動確認する補足シナリオ（テスト専用店舗限定）

以下は単体テスト／API テストまたは自動 E2E（非スキップ時）でロジックを担保していますが、実機 LINE の Flex 表示や実 Cloud Tasks の実時間スケジュールを追加確認したい場合のみ、**テスト専用店舗（本番実店舗では禁止）** で実施します。

- **ゆる登録の Flex 表示と停止導線**（ロジック＆UI は `e2e/staging-flow.spec.mjs` シナリオ 3〜5 で検証、実トーク描画のみ補足確認）：テスト専用店舗でお客さま役が `?tab=register&mode=flex` で 6 マスから登録し、日付指定 0 人の該当時間帯枠をスタッフが登録した際、実 LINE トークに **「ゆる登録（<時間帯>）からのご案内です」** と **「この案内を止める」** ボタン（`?flex=stop`）が崩れず表示され、タップで停止できること。
- **枠の一時停止／再開・募集取り消し**（API／サービス挙動は `scripts/test-liff-admin-api.mjs`・`scripts/test-application-flow.mjs` で単体検証、ブラウザ実機導線は必要時確認）：`?view=admin` → **「日別状況」** で別テスト枠の **「一時停止」** → **「募集再開」** および応募者あり状態での **「募集取り消し」**（応募者への募集終了 Push 到達）を確認。
- **後からキャンセル待ち登録時の空き枠カード案内**（API 返却は `scripts/test-liff-customer-api.mjs` および `e2e/staging-flow.spec.mjs` シナリオ 4 で検証、UI カード表示は必要時確認）：募集中の枠がある日付へ未登録のお客さまが後から `?tab=register` で登録した際、新規 Push なしで画面内および `?tab=manage` に **「この日に募集中の空き枠があります」** カードが表示され応募できること。
- **月次レポート通知 ON/OFF スイッチ**（API／永続化ロジックは `scripts/test-liff-admin-api.mjs`・`scripts/test-monthly-report.mjs` で単体検証。なお `e2e/staging-flow.spec.mjs` シナリオ 5 のブラウザ操作は回復金額の後入力・KPI 反映を検証）：`?view=admin&section=report` で **「毎月1日のレポート通知」** スイッチを `OFF` → 画面開き直しで保持確認 → `ON` へ戻す。
- **実時間待機でのタイムアウト／段階切替／自動締切確認（隔離された検証専用サービス／キュー限定）**：
  - 自動 E2E（`e2e/staging-flow.spec.mjs`）は `/_e2e/trigger` で待機時間を短縮検証しているため、実 Cloud Tasks の遅延スケジュールそのものを実機確認したい場合のみ実施する。
  - 共有 staging 上で `APPLICATION_REVIEW_TIMEOUT_MINUTES` を一時短縮すると、同一サービス上の他店舗や後続の自動 E2E（`staging-e2e.yml`）へ影響し、投入済み Cloud Tasks に固定された `scheduleTime` も残るため、**タイムアウト短縮検証は隔離された検証専用サービス／キューでのみ実施する**。
  - **変更前の記録→実施→復元手順**：
    1. 変更前に公開サービス・非公開ワーカー双方で `APPLICATION_REVIEW_TIMEOUT_MINUTES` の **現在の設定有無（未設定か設定済みか）と値** を記録する。
    2. 双方を同じ短縮値（例: `2`）へ変更して動作確認し、**投入済みテストタスクがすべて完了したことを確認** する。
    3. 確認後、変更前の記録どおり双方を復元する（元が **未設定** だった場合は `--remove-env-vars=APPLICATION_REVIEW_TIMEOUT_MINUTES` で削除復元、値が設定されていた場合は元の値へ `--update-env-vars` で復元）。
    4. 復元後の新リビジョン配信と環境変数の一致を確認してから隔離を解除する。
  - なお、2 分短縮でのタイムアウト動作スモークと、既定 30 分設定での実時間確認は別確認として区別し混同しないこと。開始 1 時間前自動締切（`/internal/slot-auto-close`）は現在時刻の約 65〜70 分後開始の枠で確認する。

---

## 付録: ログ確認コマンド早見表

うまくいかないときの原因調査やセキュリティ確認には、以下のコマンドで直近のログを確認できます（変数は手順 2-1 と同様に staging または prod の実値へ設定してください）。

```sh
GCP_PROJECT_ID="your-gcp-project-id"
PUBLIC_SERVICE="your-public-service"
WORKER_SERVICE="your-worker-service"

# 公開サービス（LIFF ページ・LIFF API・即時 Push 通知）の直近ログ
gcloud logging read \
  "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${PUBLIC_SERVICE}\"" \
  --project="$GCP_PROJECT_ID" --freshness=30m --limit=30 \
  --format='value(timestamp,severity,textPayload,jsonPayload)'

# 非公開ワーカー（少人数 Push・段階案内・タイムアウト繰り上げ・自動締切）の直近ログ
gcloud logging read \
  "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${WORKER_SERVICE}\"" \
  --project="$GCP_PROJECT_ID" --freshness=30m --limit=30 \
  --format='value(timestamp,severity,textPayload,jsonPayload)'
```
