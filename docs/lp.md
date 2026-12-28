# アキウメ 紹介 LP・プライバシーポリシー・特定商取引法に基づく表記 運用ガイド

既存の公開 Cloud Run アプリ（Hono）に同居している、**アキウメ**（初期公開ドメイン：`https://akiume.sagaraka.jp`）の業種汎用 LP（WhatYa 風モダンチャット SaaS デザインベース）、プライバシーポリシー（`/privacy`）、および特定商取引法に基づく表記（`/tokushoho`）の運用・差し替え手順です。

## デザインシステム・構成概要

- **世界観・配色**：WhatYa 風モダンチャット SaaS × `gemini-frontend-design` 基準
  - ベース背景：純白（`#FFFFFF`）× 極薄グレー（`#F5F7FA`）の交互セクション構成
  - 文字色：チャコールブラック（`#1A1A1A`）＋補助グレー（`#666666`）で WCAG AA（4.5:1）コントラストを確保
  - メインアクセント：LINE エメラルド（`#06C755` グラフィックアクセント／`#05863A`・`#047A34` WCAG AA 準拠の CTA・テキスト）
  - マルチアクセント：シアン（`#00A2DE` / `#00A6E6`）・ビビッドピンク（`#E7316E`）・サニーイエロー／ゴールド（`#FACC15` / `#F59E0B` / `#F6AC0E`）をヒーローの多層エメラルド〜シアン有機ウェーブ＆ゴールドリボン・スマホ上部グラデーション・料金カード上部グラデーションラインに使用
- **タイポグラフィ**：Google Fonts の `Noto Sans JP`（400 / 500 / 700）単一ファミリー構成＋`font-variant-numeric: tabular-nums`
- **確定ブランドロゴ（Puzzle & Slot 案）**：
  - 「空き枠をぴったり埋める」を象徴する、角丸カレンダー（上部 2 本リング＋エメラルドヘッダー＋4×3 マス）の右下空き枠へチェック（`✓`）付きパズルピースがピタッとはまる純粋なベクター SVG（[`src/lp/logo.ts`](../src/lp/logo.ts)）
  - ブランドロゴ専用カラー：プライマリエメラルド `#00B884`・ブライトミント `#00C897`・深緑アウトライン `#1A3636`・ロゴタイプ濃紺 `#1E2D3D`・ゴールドスパークル `#F6C728`
  - ヘッダー（`/`・`/privacy`・`/tokushoho` 共通）はシンボル＋「アキウメ」＋`akiume` のすっきり横型ロックアップ（375px/390px スマホでもタグライン非表示で右ボタンと 1 行に収まる）、フッター（`/`・`/privacy`・`/tokushoho` 共通）は `akiume | LINE自動予約補充システム` タグライン付き横型ロックアップを配置
- **生きた HTML/CSS/SVG ＋ 文字なし黒インク線画イラスト**：
  - ヘッダー＆フッターの確定ブランドロゴ SVG・FV の多層エメラルド〜シアン有機ウェーブ背景（PC／スマホ双方専用設計＋下端白ウェーブトランジション）・2 段導入（斜線アクセント＋エメラルドピル）・緑強調＆イエロー蛍光マーカー付き 3 行 H1・エメラルド導入相談 CTA・ダークスレート筐体スマホ（LINE 通知／スタッフ承認／当日予約タイムライン＋周囲のグラスモーフィズム浮遊アクセント）・3 ステップ各スマホ UI（PC は 3 列横並び、モバイルは縦タイムライン）・曜日・時間帯ゆる登録セクション（白ベゼルスマホの 2×3 6 マスグリッドモック＋3 つのポイント）・毎月の回復売上 LINE レポート棒グラフ・4 つの安心アイコン・スタンダードプラン 1 カード中央配置の料金セクション・開閉式 FAQ 11 問はすべて生きた HTML/CSS/SVG で実装
  - クリーンな文字なし黒インク線画イラスト 2 点（`illust-worry.jpg`・`illust-happy.jpg`）を `public/lp/` に配置し、`ALLOWED_LP_ASSETS` 経由で配信

## 公開ルート・アセット一覧

| パス | 内容 | 備考 |
| --- | --- | --- |
| `GET /` | アキウメ紹介 LP（業種汎用・PC＋390px モバイル最適化） | サーバー側で HTML を生成（`text/html; charset=utf-8`、`Cache-Control: public, max-age=300`） |
| `GET /privacy` | プライバシーポリシー | LP フッターと相互リンク（`Cache-Control: public, max-age=300`） |
| `GET /tokushoho` | 特定商取引法に基づく表記 | LP フッターと相互リンク（`Cache-Control: public, max-age=300`）。運営統括責任者・所在地・電話番号は環境変数から安全に表示し、未設定時は「ご請求をいただいた場合、遅滞なく開示いたします。」へフォールバック |
| `GET /signup/thanks` | 30 日間無料お試し申込完了サンクス画面 | 環境にかかわらず常に `noindex, nofollow`（`<meta name="robots">`＋`X-Robots-Tag`）・`Cache-Control: no-store`。アキウメ運営用公式 LINE（`https://lin.ee/vywUXpXy` / `@575jzzcj`）友だち追加ボタンと初期設定代行案内、妥当な `session_id` 時のみ短縮参照コード（PII 非表示）を表示 |
| `GET /robots.txt` | クローラー制御 | `APP_ENV=prod` のみ `Allow: /`、それ以外は `Disallow: /` |
| `GET /lp/assets/<ファイル名>` | LP 専用静的アセット | 許可リスト方式（`Cache-Control: no-cache`・`X-Content-Type-Options: nosniff`）。未登録名・サブディレクトリ・`..`・`%` はすべて 404 |

### 許可済み静的アセット（`ALLOWED_LP_ASSETS`）

| ファイル名 | Content-Type | 用途 |
| --- | --- | --- |
| `styles.css` | `text/css; charset=utf-8` | LP・プライバシーポリシー・特定商取引法に基づく表記 共通スタイルシート |
| `analytics.js` | `text/javascript; charset=utf-8` | GA4 有効時の初期化・イベント計測・プラン引き継ぎ |
| `lp.js` | `text/javascript; charset=utf-8` | ヘッダースクロール分離・FAQ 開閉 `aria-expanded` 同期・動画/GIF 拡大ダイアログ・`#pricing` スムーズスクロール・Stripe Checkout 呼び出し（二重クリック防止・エラー表示・bfcache 復元） |
| `favicon.svg` | `image/svg+xml` | 16px/32px ブラウザタブ視認性特化の簡略化 Puzzle & Slot ファビコン（ライト／ダーク背景両対応の緑グラデ角丸バッジ） |
| `apple-touch-icon.png` | `image/png` | 180×180 iOS ホーム画面アイコン（全面 `#00C897` → `#008E76` グラデ背景＋確定シンボル中央配置・余白約 17% 確保） |
| `og-image.png` | `image/png` | 1200×630 OGP シェア画像（確定 Puzzle & Slot 横型ロックアップ反映済み） |
| `illust-worry.jpg` | `image/jpeg` | お悩みセクション用・文字なし黒インク線画＋パステルブルー雲イラスト |
| `illust-happy.jpg` | `image/jpeg` | 月次レポートセクション用・文字なし黒インク線画＋パステルミント雲イラスト |
| `demo.mp4` / `demo.webm` / `demo.gif` / `demo.webp` / `demo-poster.png` | 各メディア MIME | 任意の動画・GIF デモ差し替え用 |

> **検索インデックス制御について**
> `APP_ENV=prod` 以外の環境（staging やローカル等）では、`/`・`/privacy`・`/tokushoho` に `<meta name="robots" content="noindex, nofollow">` を出力し、`/robots.txt` も `Disallow: /` を返します。本番（`APP_ENV=prod`）では `noindex` を出力せず `/robots.txt` も `Allow: /` になります。なお、`/signup/thanks` は環境にかかわらず常に `<meta name="robots" content="noindex, nofollow">` および `X-Robots-Tag: noindex, nofollow` を付与します。

> **CSP について**
> Google Fonts（`Noto Sans JP`）読み込みのため `style-src 'self' https://fonts.googleapis.com` と `font-src 'self' https://fonts.gstatic.com` のみを最小限許可しています。GA4 無効時は `script-src 'self'` を維持し、外部 JS や解析タグは一切読み込みません。`connect-src` は既定で `'none'` とし、Stripe セルフサーブ課金が有効な LP（`/`）のみ同一オリジン `POST /api/billing/checkout` 用に `connect-src 'self'` を許可します。

### 公開ページの Google アナリティクス 4（GA4）

`LP_GA4_MEASUREMENT_ID` は前後の空白を除去し、`/^G-[A-Z0-9]{6,20}$/` に一致する場合だけ有効です。未設定・空文字・空白のみ・形式不正の場合はタグ、初期化 JS、計測用の属性、Google 向けの CSP 追加許可を出力しません。計測対象は `/`、`/privacy`、`/tokushoho`、`/signup/thanks` です。導入店舗の `/liff/:tenantId` は対象外です。

有効時は外部の `gtag/js` を非同期で読み込み、同一オリジンの `analytics.js` が `data-ga4-id` を読み取って初期化します。`defer` で `lp.js` より先に実行します。インラインスクリプト、nonce、`unsafe-inline`、`unsafe-eval` は使いません。HTML のキャッシュは `public, max-age=300`、サンクスページのみ `no-store` を維持します。

| CSP | GA4 有効時に既存の許可へ追加する送信先 |
| --- | --- |
| `script-src` | `https://www.googletagmanager.com` |
| `connect-src` | `https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com`（`'none'` を置換。Stripe 有効時の `/` は `'self'` も維持） |
| `img-src` | `https://www.google-analytics.com https://*.google-analytics.com https://www.googletagmanager.com` |

| イベント | 発火条件とパラメータ |
| --- | --- |
| `page_view` | 公開4ページの `config` による自動送信。全イベントで `page_location` はオリジンとパスだけ、参照元はオリジンだけに限定し、`session_id` などのクエリは送信しません。 |
| `consult_click` | 相談フォームへのリンク。既存の `data-sub-cta`（hero・pricing・final）とフォールバックの `data-cta`（header・hero・final）から `cta_location` を取得し、通常のクリックと中クリックを beacon で計測します。右クリックは対象外です。 |
| `trial_click` | 二重クリック防止後に月額（monthly、2,980 円）または年額（yearly、29,800 円）の `plan`、`value`、`currency`（JPY）を送ります。 |
| `signup_complete` | サンクスページで `session_id` が1つだけあり、`/^cs_(?:test\|live)_[A-Za-z0-9_]{8,128}$/` に一致した場合に送信します。`thanks_variant`（trial・no_trial）と、Checkout 応答のセッション ID と一致する有効な記録がある場合だけ、金額・通貨・プランを付けます。 |

Checkout 遷移直前に、応答のセッション ID の SHA-256 ダイジェストごとにプランと保存時刻を sessionStorage に記録します。最新16件を上限とし、保存から2時間以上経過した記録や未来の時刻、不正な値は読み書き時に除外します。サンクスページでは一致した記録だけを消費します。計測や保存に失敗しても申込処理は続行します。

重複防止のため、セッション ID の SHA-256 ダイジェストを使ったキーを sessionStorage と localStorage に記録します。両方のストレージが使えない場合、再読み込み時の重複排除は保証できません。CV は有効形式の URL への到達を示す指標で、決済や契約の確定は Stripe 側で確認してください。

将来 Google 広告（`AW-...`）を追加するときは、`resolveLpAnalyticsConfig(env)` に専用の検証を追加し、`buildLpContentSecurityPolicy` のオプションと `analytics.js` の共通ローダー・`trackEvent` で送信先を拡張します。

**本番設定**　対象のプロジェクトと公開サービスを確認し、運用端末で本番の測定 ID を `LP_GA4_MEASUREMENT_ID` に指定してから次のコマンドで更新します。反映後に公開4ページと LIFF のタグ・CSP を確認します。**staging の Cloud Run には本番 ID を設定せず、未設定のまま運用します。** ローカルではサーバーと Playwright の両方にダミー値 `G-TEST1234AB` を指定し、相談フォーム URL を設定して `npm run e2e:lp` を実行します。Google 向け通信はモックされます。

```sh
gcloud run services update "${PROD_CLOUD_RUN_SERVICE:?}" \
  --project="${PROD_GCP_PROJECT_ID:?}" --region=asia-northeast1 \
  --update-env-vars "LP_GA4_MEASUREMENT_ID=${LP_GA4_MEASUREMENT_ID:?}"
```

---

## 1. 文言・料金・FAQ・法務ページの差し替え

LP の全 8 セクション（FV・お悩み・3 ステップ・曜日・時間帯のゆる登録・月次レポート＆4 つの安心・スタンダードプラン料金・開閉式 FAQ 11 問・最終 CTA、および共通ヘッダー＆フッター）ならびに `/privacy`・`/tokushoho` の文言はすべて [`src/lp/content.ts`](../src/lp/content.ts) の `DEFAULT_LP_CONTENT` に集約されています（HTML テンプレート [`src/lp/render.ts`](../src/lp/render.ts) に日本語文言の直書きはありません）。

### 初期設定・メニュー登録の運営代行訴求と表現ルール

導入時の手入力ハードルを下げるため、新規セクションを増やさず既存の 3 か所（**料金セクション**・**FAQ 11 問中 5 問目**・**最終 CTA**）に「メニュー表を送るだけ・初期設定は運営が無料で代行」の訴求を組み込んでいます（実運用は初回メニュー一括登録 CLI を用いた運営代行）。文言を改訂する際は以下を厳守してください。

- **AI 自動設定をうたわない**：「AIが自動設定」「写真1枚で自動」などの表現は使用せず、「メニュー表を送るだけ・初期設定は運営が代行」の表現で統一すること
- **他社製品名を出さない**：予約サイト名や他社 LINE 配信ツール名などの他社製品名は一切記載しないこと
- **申込条件を統一する**：LP・個別 DM・広告ではカード登録付きの 30 日間無料お試しのみを案内します。終了後は月額 2,980 円または年額 29,800 円（いずれも税込）で自動更新、初期費用 0 円、いつでも解約可能、初期設定は公式 LINE で運営が代行します。
- **旧キャンペーンの表記を禁止する**：先着枠、カード登録不要、異なる無料期間や特別料金を案内しないでください。社内検証・デモ用の `unbilled` は募集対象外です。
- **テストで自動検証**：上記ルールおよび FAQ 11 問の並び順は [`scripts/test-lp-pages.mjs`](../scripts/test-lp-pages.mjs) で検証しています

1. `src/lp/content.ts` の該当箇所を編集します。
2. ローカルでビルド・テストを実行して崩れや不備がないか確認します。

```sh
npm run build
node --test scripts/test-lp-pages.mjs
```

3. `staging` ブランチ向け PR を作成してマージすると自動で staging へ反映されます。

---

## 2. 相談フォーム URL・サイト URL・お問い合わせ先の設定（環境変数）

LP 用の環境変数は `scripts/deploy-staging.sh` や `scripts/deploy-prod.sh` には含めていません。両スクリプトは `--update-env-vars` を使用するため、Cloud Run サービス側で一度設定した LP 用環境変数は以降のアプリデプロイでも上書きされず保持されます。

| 環境変数 | 用途 | バリデーション・フォールバック |
| --- | --- | --- |
| `LP_CONSULT_FORM_URL` | 外部相談フォーム（Google フォーム／Tally 等）の URL。Stripe セルフサーブ有効時は FV・料金・最終 CTA のサブ導線として表示し、Stripe 未設定（フォールバック）時はヘッダー・FV・最終 CTA のメイン導線に反映 | `https://` のみ有効。未設定または不正値のときは `src/lp/content.ts` の `cta.defaultConsultFormUrl` を使用。Stripe 未設定かつ両方空なら「相談フォーム準備中」の無効ボタンを表示 |
| `LP_CONTACT_FORM_URL` | `/`・`/privacy`・`/tokushoho` 共通フッターの「お問い合わせ」リンク先 URL（新規タブ `target="_blank" rel="noopener noreferrer"`）。相談フォーム用 `LP_CONSULT_FORM_URL` とは独立 | `https://` のみ有効。未設定・空白・不正値のときは `src/lp/content.ts` の `footer.defaultContactFormUrl`（既定値：`https://docs.google.com/forms/d/e/1FAIpQLSch5tzu2sH-UBcIrWm7A-jDTqfJlY3dRkxfcu_ulTUexb1N3Q/viewform`）へフォールバック（Cloud Run 側の環境変数追加なしで動作） |
| `LP_DEMO_MEDIA_URL` | 3 ステップセクションに表示する動画（`.mp4` / `.webm`）または画像（`.gif` / `.webp` / `.png` / `.jpg`）の URL | `/lp/assets/<許可ファイル名>` または `https://` URL のみ有効。未設定・不正値時は `src/lp/content.ts` の `hero.demoMedia` → 既定の生きた HTML/CSS スマホモック UI にフォールバック |
| `LP_SITE_URL`（または `LP_PUBLIC_BASE_URL`） | `canonical`・`og:url`・`og:image` に使う公開オリジン URL（例：`https://akiume.sagaraka.jp`） | `https://` のみ有効。`LP_SITE_URL` を優先し、未設定時は `LP_PUBLIC_BASE_URL`、それも未設定時はリクエストのオリジンを使用 |
| `LP_CONTACT_EMAIL` | 共通フッターのメールアドレス `mailto:` 表示（`/`・`/privacy`・`/tokushoho`）、`/privacy` 本文「6. 開示・訂正・削除等の請求窓口」、および `/tokushoho` の「お問い合わせメールアドレス」 | 有効なメールアドレスなら `mailto:` リンクを出力。未設定・空白・不正値時は、フッターではメールアドレス表記と区切り線を省略、`/privacy` 本文は相談フォーム URL（空なら準備中表示）へフォールバック、`/tokushoho` 本文は既定値 `sagaraka.office@gmail.com` の `mailto:` リンクへフォールバック |
| `LP_TOKUSHOHO_REPRESENTATIVE` | `/tokushoho` の「運営統括責任者」欄に表示する責任者氏名 | 前後空白をトリムして非空なら HTML エスケープ済みテキストで直接表示。未設定・空文字・空白のみの場合は「`ご請求をいただいた場合、遅滞なく開示いたします。`」へフォールバック |
| `LP_TOKUSHOHO_ADDRESS` | `/tokushoho` の「所在地」欄に表示する事業者所在地 | 前後空白をトリムして非空なら HTML エスケープ済みテキストで直接表示。未設定・空文字・空白のみの場合は「`ご請求をいただいた場合、遅滞なく開示いたします。`」へフォールバック |
| `LP_TOKUSHOHO_PHONE` | `/tokushoho` の「電話番号」欄に表示する連絡先電話番号 | 前後空白をトリムして非空なら HTML エスケープ済みテキストで直接表示（プロトコル注入・表示崩れ防止のため `tel:` リンク化しない）。未設定・空文字・空白のみの場合は「`ご請求をいただいた場合、遅滞なく開示いたします。`」へフォールバック |
| `LP_OFFICIAL_LINE_URL` | `/signup/thanks` に表示するアキウメ運営用公式 LINE 友だち追加ボタンの URL | `https://` のみ有効。未設定・空白・不正値のときは既定値 `https://lin.ee/vywUXpXy`（ベーシック ID `@575jzzcj`）へフォールバック |

> Stripe セルフサーブ課金（`POST /api/billing/checkout`・`POST /webhook/stripe`・管理 LIFF Customer Portal）用の環境変数（`STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` / `STRIPE_PRICE_ID_*`）およびハイブリッド開通手順は [`docs/onboarding.md`](./onboarding.md) の「Stripe 課金・ハイブリッド開通運用」を参照してください。LP の 30 日間無料 Stripe Checkout メイン CTA は、`STRIPE_SECRET_KEY`・`STRIPE_PRICE_ID_MONTHLY`・`STRIPE_PRICE_ID_YEARLY`・公開オリジン（`PUBLIC_BASE_URL` / `LP_PUBLIC_BASE_URL` / `LP_SITE_URL`）のすべてが有効なときのみ自動有効化され、いずれかが未設定または不正な環境では壊れた決済ボタンを出さず既存の相談フォーム導線へ安全にフォールバックします。Cloud Run へ環境変数を追加・更新する際も、下記と同じ `--update-env-vars` とカスタム区切り文字（値に含まれない `^||^` 等）を使用し、`--env-vars-file` は使用しないでください。

> **個人情報・シークレットの取り扱いルール（厳守）**
> 実在の運営統括責任者氏名・所在地・電話番号などの個人情報は、ソースコード・テスト・ドキュメント・コメントを含め **Git リポジトリへ一切コミットしないこと**。必ず Cloud Run の環境変数（`LP_TOKUSHOHO_REPRESENTATIVE` / `LP_TOKUSHOHO_ADDRESS` / `LP_TOKUSHOHO_PHONE`）としてデプロイ環境へ直接設定してください。

### Cloud Run への設定コマンド例（prod / `akiume.sagaraka.jp`）

既存の Cloud Run サービスの環境変数（`APP_ENV`、LINE / LIFF 設定、Cloud Tasks 設定等）を保持したまま `LP_TOKUSHOHO_*` や `LP_CONTACT_EMAIL` を追加・更新するには、必ず **`--update-env-vars`** を使用します。

> **カスタム区切り文字の選択と `--env-vars-file` 禁止ルール（厳守）**
> - 値にカンマ（`,`）が含まれる場合（住所等）や複数キーをまとめて更新する場合は、gcloud のカスタム区切り文字（例：`^||^`）を指定してください。区切り文字は **設定するどの環境変数の値にも含まれない文字列** を選ぶこと（`@` はメールアドレスに含まれ、`,` は住所等に含まれるため区切り文字には使用不可）。
> - **`--env-vars-file` は既存サービスの環境変数をすべて削除して置き換えるため、LP 項目だけの部分更新には絶対に使わないこと。**

#### 既存サービスへ特商法 4 項目（`LP_CONTACT_EMAIL` + `LP_TOKUSHOHO_*`）を追加・更新する例

```sh
gcloud run services update <PROD_CLOUD_RUN_SERVICE> \
  --project="<PROD_GCP_PROJECT_ID>" \
  --region="asia-northeast1" \
  --update-env-vars="^||^LP_CONTACT_EMAIL=sagaraka.office@gmail.com||LP_TOKUSHOHO_REPRESENTATIVE=<運営統括責任者氏名>||LP_TOKUSHOHO_ADDRESS=<所在地>||LP_TOKUSHOHO_PHONE=<電話番号>"
```

#### 初回に `LP_CONSULT_FORM_URL`・`LP_SITE_URL` もまとめて設定する例

```sh
gcloud run services update <PROD_CLOUD_RUN_SERVICE> \
  --project="<PROD_GCP_PROJECT_ID>" \
  --region="asia-northeast1" \
  --update-env-vars="^||^LP_CONSULT_FORM_URL=https://docs.google.com/forms/d/e/EXAMPLE/viewform||LP_SITE_URL=https://akiume.sagaraka.jp||LP_CONTACT_EMAIL=sagaraka.office@gmail.com||LP_TOKUSHOHO_REPRESENTATIVE=<運営統括責任者氏名>||LP_TOKUSHOHO_ADDRESS=<所在地>||LP_TOKUSHOHO_PHONE=<電話番号>"
```

設定後は、本番またはステージングの `GET /tokushoho` を開いて表記内容・表示崩れ・フォールバック解除を確認してください。なお、`scripts/deploy-staging.sh` および `scripts/deploy-prod.sh` は `--update-env-vars` を用いるため、一度 Cloud Run へ設定した `LP_TOKUSHOHO_*` や `LP_CONTACT_EMAIL` は以降の通常デプロイでも維持されます。

---

## 3. デモ動画・GIF 差し替え手順

既定では、3 ステップそれぞれの生きた HTML/CSS スマホ画面モックが表示されます。動画（自動再生・ミュート・ループ・`playsinline`・拡大ダイアログ）または GIF を追加表示する場合は、以下のいずれかを使用します。

1. `public/lp/` に許可済みファイル名（`demo.mp4`, `demo.webm`, `demo.gif`, `demo.webp`, `demo-poster.png`）を配置し、`src/lp/content.ts` の `hero.demoMedia` を更新するか、`LP_DEMO_MEDIA_URL=/lp/assets/demo.mp4` を設定する。
2. 外部 HTTPS URL のメディアを使う場合は `LP_DEMO_MEDIA_URL=https://...` を設定する（レスポンスの CSP へ対象オリジンが `media-src` または `img-src` に自動追加されます）。

---

## 4. OGP 画像・`apple-touch-icon` の再生成

OGP 画像（`public/lp/og-image.png`・1200×630 PNG）および iOS ホーム画面アイコン（`public/lp/apple-touch-icon.png`・180×180 PNG）は、`@resvg/resvg-js` とバンドル済み日本語フォントを使った生成スクリプトで再現可能に作成・コミットされています。

```sh
node scripts/lp/generate-og-image.mjs
node scripts/lp/generate-apple-touch-icon.mjs
```

---

## 5. ローカル確認コマンド

```sh
npm run build
node --check public/lp/lp.js
node --check public/lp/analytics.js
node --test scripts/test-lp-pages.mjs

# ローカルサーバー起動例
APP_ENV=staging \
LP_CONSULT_FORM_URL="https://example.com/consult-form" \
LP_SITE_URL="https://akiume.sagaraka.jp" \
npm start
```
