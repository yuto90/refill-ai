# アキウメ 紹介 LP・プライバシーポリシー運用ガイド

既存の公開 Cloud Run アプリ（Hono）に同居している、**アキウメ**（初期公開ドメイン：`https://akiume.sagaraka.jp`）美容室向け先行版 LP とプライバシーポリシーの運用・差し替え手順です。

## デザインシステム・構成概要

- **世界観・配色**：GALN テイスト × `gemini-frontend-design` 基準
  - ベース背景：淡いローズクォーツ／ブラッシュアイボリー大理石調（`#FAF4F6` / `#FAF3F5` / `#F4E7EB` + `rose-marble-bg.jpg`）
  - セカンダリ面：純白（`#FFFFFF`）および光学フロストガラス（`backdrop-filter: blur(...)`）
  - 文字色：ブラウンチャコール（`#3A3331`）＋ミュートトープ（`#665C59`）
  - 区切り線：1px シャンパントープ細線（`#DFD1D4`）
  - 1 点アクセント：LINE エメラルド（`#06C755` アクティブ縦レール／`#048238` WCAG AA 準拠の白文字確定ボタン）
- **タイポグラフィ**：Google Fonts の 2 ファミリー構成（見出し・ロゴ：`Shippori Mincho`／本文・UI：`Noto Sans JP` + `font-variant-numeric: tabular-nums`）、本文 3 サイズ規律（最小 14px）
- **生きた HTML/CSS ＋ 文字なしクリーン画像**：
  - FV の空き枠補充モジュール（タイムライン＋光学フロストガラス承認カード）および 30 秒フロー（01/02/03 インタラクティブ連動スマホ画面）はすべて生きた HTML/CSS で実装
  - 背景写真・テクスチャは `public/lp/` 配下の文字なしクリーン画像（`hero-salon.jpg`, `flow-salon-bg.jpg`, `rose-marble-bg.jpg`）を使用

## 公開ルート・アセット一覧

| パス | 内容 | 備考 |
| --- | --- | --- |
| `GET /` | アキウメ紹介 LP（美容室向け先行版） | サーバー側で HTML を生成（`text/html; charset=utf-8`、`Cache-Control: public, max-age=300`） |
| `GET /privacy` | プライバシーポリシー | LP フッターと相互リンク（`Cache-Control: public, max-age=300`） |
| `GET /robots.txt` | クローラー制御 | `APP_ENV=prod` のみ `Allow: /`、それ以外は `Disallow: /` |
| `GET /lp/assets/<ファイル名>` | LP 専用静的アセット | 許可リスト方式（`Cache-Control: no-cache`・`X-Content-Type-Options: nosniff`）。未登録名・サブディレクトリ・`..`・`%` はすべて 404 |

### 許可済み静的アセット（`ALLOWED_LP_ASSETS`）

| ファイル名 | Content-Type | 用途 |
| --- | --- | --- |
| `styles.css` | `text/css; charset=utf-8` | LP・プライバシーポリシー共通スタイルシート |
| `lp.js` | `text/javascript; charset=utf-8` | ヘッダースクロール分離・30 秒フロー連動・FAQ 補助・動画/GIF 拡大ダイアログ |
| `favicon.svg` | `image/svg+xml` | ローズクォーツ＆チャコール＋エメラルド縦ラインのブランドファビコン |
| `og-image.png` | `image/png` | 1200×630 OGP シェア画像 |
| `hero-salon.jpg` | `image/jpeg` | FV フルブリード背景（白大理石＆丸い LED ミラーの美容室空間） |
| `flow-salon-bg.jpg` | `image/jpeg` | 30 秒フロー背景（サロン大理石カウンター＆バラ） |
| `rose-marble-bg.jpg` | `image/jpeg` | 淡いローズクォーツ大理石テクスチャ |
| `demo.mp4` / `demo.webm` / `demo.gif` / `demo.webp` / `demo-poster.png` | 各メディア MIME | 任意の動画・GIF デモ差し替え用 |

> **検索インデックス制御について**
> `APP_ENV=prod` 以外の環境（staging やローカル等）では、`/` と `/privacy` に `<meta name="robots" content="noindex, nofollow">` を出力し、`/robots.txt` も `Disallow: /` を返します。本番（`APP_ENV=prod`）では `noindex` を出力せず `/robots.txt` も `Allow: /` になります。

> **CSP について**
> Google Fonts（`Shippori Mincho`・`Noto Sans JP`）読み込みのため `style-src 'self' https://fonts.googleapis.com` と `font-src 'self' https://fonts.gstatic.com` のみを最小限許可しています。`script-src 'self'` は維持し、外部 JS や解析タグは一切読み込みません。

---

## 1. 文言・プライバシーポリシーの差し替え

LP の全 9 セクション文言および `/privacy` の文言はすべて [`src/lp/content.ts`](../src/lp/content.ts) の `DEFAULT_LP_CONTENT` に集約されています（HTML テンプレート [`src/lp/render.ts`](../src/lp/render.ts) に文言の直書きはありません）。

1. `src/lp/content.ts` の該当箇所を編集します（見出し・本文・30 秒フロー・FAQ 7 問・モニター条件・プライバシーポリシー等）。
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
| `LP_CONSULT_FORM_URL` | 外部相談フォーム（Google フォーム／Tally 等）の URL。ヘッダー・FV・最終 CTA の 3 か所すべてに反映 | `https://` のみ有効。未設定または不正値のときは `src/lp/content.ts` の `cta.defaultConsultFormUrl` を使用。どちらも空なら「相談フォーム準備中」の無効ボタンを表示 |
| `LP_DEMO_MEDIA_URL` | 30 秒フロー枠に表示する動画（`.mp4` / `.webm`）または画像（`.gif` / `.webp` / `.png` / `.jpg`）の URL | `/lp/assets/<許可ファイル名>` または `https://` URL のみ有効。未設定・不正値時は `src/lp/content.ts` の `hero.demoMedia` → 既定の生きた HTML/CSS スマホモック UI にフォールバック |
| `LP_SITE_URL`（または `LP_PUBLIC_BASE_URL`） | `canonical`・`og:url`・`og:image` に使う公開オリジン URL（例：`https://akiume.sagaraka.jp`） | `https://` のみ有効。`LP_SITE_URL` を優先し、未設定時は `LP_PUBLIC_BASE_URL`、それも未設定時はリクエストのオリジンを使用 |
| `LP_CONTACT_EMAIL` | フッターおよびプライバシーポリシーのお問い合わせ窓口メールアドレス | 有効なメールアドレスなら `mailto:` リンクを出力。未設定時は相談フォーム URL へフォールバック（フォーム URL も空なら準備中表示） |

### Cloud Run への設定コマンド例（prod / `akiume.sagaraka.jp`）

```sh
gcloud run services update <PROD_CLOUD_RUN_SERVICE> \
  --project="<PROD_GCP_PROJECT_ID>" \
  --region="asia-northeast1" \
  --update-env-vars="LP_CONSULT_FORM_URL=https://docs.google.com/forms/d/e/EXAMPLE/viewform,LP_SITE_URL=https://akiume.sagaraka.jp,LP_CONTACT_EMAIL=support@akiume.sagaraka.jp"
```

---

## 3. 30 秒フローのデモ動画・GIF 差し替え手順

既定では、ステップ 01 / 02 / 03 と連動する生きた HTML/CSS スマホ画面モック（背景：`flow-salon-bg.jpg`）が表示されます。動画（自動再生・ミュート・ループ・`playsinline`・拡大ダイアログ）または GIF に切り替える場合は、以下のいずれかを使用します。

1. `public/lp/` に許可済みファイル名（`demo.mp4`, `demo.webm`, `demo.gif`, `demo.webp`, `demo-poster.png`）を配置し、`src/lp/content.ts` の `hero.demoMedia` を更新するか、`LP_DEMO_MEDIA_URL=/lp/assets/demo.mp4` を設定する。
2. 外部 HTTPS URL のメディアを使う場合は `LP_DEMO_MEDIA_URL=https://...` を設定する（レスポンスの CSP へ対象オリジンが `media-src` または `img-src` に自動追加されます）。

---

## 4. OGP 画像（`public/lp/og-image.png`）の再生成

OGP 画像（1200×630 PNG）は `@resvg/resvg-js` とバンドル済み日本語フォントを使った生成スクリプトで作成・コミットされています。

```sh
node scripts/lp/generate-og-image.mjs
```

---

## 5. ローカル確認コマンド

```sh
npm run build
node --check public/lp/lp.js
node --test scripts/test-lp-pages.mjs

# ローカルサーバー起動例
APP_ENV=staging \
LP_CONSULT_FORM_URL="https://example.com/consult-form" \
LP_SITE_URL="https://akiume.sagaraka.jp" \
npm start
```
