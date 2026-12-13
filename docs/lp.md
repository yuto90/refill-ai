# アキウメ（AkiUme）紹介 LP・プライバシーポリシー運用ガイド

既存の公開 Cloud Run アプリ（Hono）に同居している、**アキウメ（AkiUme）** 紹介 LP とプライバシーポリシーの運用・差し替え手順です。

## 公開ルート一覧

| パス | 内容 | 備考 |
| --- | --- | --- |
| `GET /` | アキウメ（AkiUme）紹介 LP | サーバー側で HTML を生成（`text/html; charset=utf-8`） |
| `GET /privacy` | プライバシーポリシー | LP フッターと相互リンク |
| `GET /robots.txt` | クローラー制御 | `APP_ENV=prod` のみ `Allow: /`、それ以外は `Disallow: /` |
| `GET /lp/assets/<ファイル名>` | LP 専用静的アセット | 許可リスト方式（`styles.css`, `lp.js`, `og-image.png`, `favicon.svg`, `demo.mp4`, `demo.webm`, `demo.gif`, `demo.webp`, `demo-poster.png` のみ配信。それ以外・サブディレクトリ・`..`・`%` はすべて 404） |

> **検索インデックス制御について**
> `APP_ENV=prod` 以外の環境（staging やローカル等）では、`/` と `/privacy` に `<meta name="robots" content="noindex, nofollow">` を出力し、`/robots.txt` も `Disallow: /` を返します。本番（`APP_ENV=prod`）では `noindex` を出力せず `/robots.txt` も `Allow: /` になります。

---

## 1. 文言・プライバシーポリシーの差し替え

LP の全セクション文言および `/privacy` の文言はすべて [`src/lp/content.ts`](../src/lp/content.ts) の `DEFAULT_LP_CONTENT` に集約されています（HTML テンプレート [`src/lp/render.ts`](../src/lp/render.ts) に文言の直書きはありません）。

1. `src/lp/content.ts` の該当箇所を編集します（例：見出し・本文・FAQ・モニター条件・プライバシーポリシーの運営者名・制定日／最終改定日）。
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
| `LP_CONSULT_FORM_URL` | 外部相談フォーム（Google フォーム／Tally 等）の URL。ヘッダー・FV・最終 CTA の 3 か所のボタンすべてに反映 | `https://` のみ有効。未設定または不正値のときは `src/lp/content.ts` の `cta.defaultConsultFormUrl` を使用。どちらも空なら「相談フォーム準備中」の無効ボタンを表示 |
| `LP_DEMO_MEDIA_URL` | FV デモ枠に表示する動画（`.mp4` / `.webm`）または画像（`.gif` / `.webp` / `.png` / `.jpg`）の URL | `/lp/assets/<許可ファイル名>` または `https://` URL のみ有効。未設定・不正値時は `src/lp/content.ts` の `hero.demoMedia` → 既定のモック UI にフォールバック |
| `LP_SITE_URL` | `canonical`・`og:url`・`og:image` に使う公開オリジン URL（例：`https://akiume.example.com`） | `https://` のみ有効。未設定・不正値時はリクエストのオリジンを使用 |
| `LP_CONTACT_EMAIL` | フッターおよびプライバシーポリシーのお問い合わせ窓口メールアドレス | 有効なメールアドレスなら `mailto:` リンクを出力。未設定時は相談フォーム URL へフォールバック（フォーム URL も空なら準備中表示） |

### Cloud Run への設定コマンド例（staging）

```sh
gcloud run services update <STAGING_CLOUD_RUN_SERVICE> \
  --project="<GCP_PROJECT_ID>" \
  --region="asia-northeast1" \
  --update-env-vars="LP_CONSULT_FORM_URL=https://docs.google.com/forms/d/e/EXAMPLE/viewform,LP_SITE_URL=https://staging.example.com,LP_CONTACT_EMAIL=support@example.com"
```

### Cloud Run への設定コマンド例（prod）

```sh
gcloud run services update <PROD_CLOUD_RUN_SERVICE> \
  --project="<PROD_GCP_PROJECT_ID>" \
  --region="asia-northeast1" \
  --update-env-vars="LP_CONSULT_FORM_URL=https://docs.google.com/forms/d/e/EXAMPLE/viewform,LP_SITE_URL=https://akiume.example.com,LP_CONTACT_EMAIL=support@example.com"
```

### 環境変数を解除したい場合

```sh
gcloud run services update <CLOUD_RUN_SERVICE> \
  --project="<GCP_PROJECT_ID>" \
  --region="asia-northeast1" \
  --remove-env-vars="LP_CONSULT_FORM_URL"
```

> **コード側に既定の相談フォーム URL を持たせたい場合**
> `src/lp/content.ts` の `cta.defaultConsultFormUrl` に `https://...` を記載しておけば、環境変数未設定時の既定値として使われます（環境変数 `LP_CONSULT_FORM_URL` が設定されていればそちらが常に優先されます）。

---

## 3. FV のデモ動画・GIF の差し替え手順

既定では HTML/CSS によるスマホ 2 画面モック UI（左：お客さまの LINE 通知〜応募画面、右：スタッフの「OK／見送り」確認画面）が表示されます。以下のいずれかの方法で動画（自動再生・ミュート・ループ・`playsinline`・タップで拡大）または GIF に切り替えられます。

### 方法 A：リポジトリ内の `public/lp/` にメディアを配置する（推奨・追加設定不要）

1. 用意した動画または GIF を、許可リストのファイル名で `public/lp/` に配置します。
   - 動画：`public/lp/demo.mp4`（または `public/lp/demo.webm`）
   - ポスター画像（任意）：`public/lp/demo-poster.png`
   - GIF / 画像：`public/lp/demo.gif`（または `public/lp/demo.webp`）
2. 次のいずれかで有効化します。
   - **コードで切り替え**：`src/lp/content.ts` の `hero.demoMedia` を更新します。
     ```ts
     demoMedia: {
       mode: 'video', // または 'gif'
       src: '/lp/assets/demo.mp4',
       poster: '/lp/assets/demo-poster.png', // 任意
       alt: 'アキウメ（AkiUme）のお客さま画面とスタッフ画面の操作デモ',
       caption: '左：お客さまのLINE通知〜応募画面 ／ 右：スタッフの「OK／見送り」確認画面',
     },
     ```
   - **環境変数で切り替え**（デプロイなしで即切替可）：
     ```sh
     gcloud run services update <CLOUD_RUN_SERVICE> \
       --project="<GCP_PROJECT_ID>" \
       --region="asia-northeast1" \
       --update-env-vars="LP_DEMO_MEDIA_URL=/lp/assets/demo.mp4"
     ```

### 方法 B：外部 HTTPS URL のメディアを使う

Cloud Storage 等にホスティングした HTTPS URL を `LP_DEMO_MEDIA_URL` に設定できます。レスポンスの `Content-Security-Policy` には、外部オリジンが設定された場合のみ対象オリジンが `media-src`（動画時）または `img-src`（画像・GIF 時）へ自動追加されます。

```sh
gcloud run services update <CLOUD_RUN_SERVICE> \
  --project="<GCP_PROJECT_ID>" \
  --region="asia-northeast1" \
  --update-env-vars="LP_DEMO_MEDIA_URL=https://storage.googleapis.com/<BUCKET>/akiume-demo.mp4"
```

---

## 4. OGP 画像（`public/lp/og-image.png`）の再生成・差し替え

OGP 画像（1200×630 PNG）は `@resvg/resvg-js` とバンドル済み日本語フォント（BIZ UDPGothic）を使った生成スクリプトで作成・コミットされています。

### スクリプトで文言・デザインを変更して再生成する場合

1. [`scripts/lp/generate-og-image.mjs`](../scripts/lp/generate-og-image.mjs) の文言・レイアウトを編集します。
2. 以下のコマンドで `public/lp/og-image.png` を再生成してコミットします。

```sh
node scripts/lp/generate-og-image.mjs
```

### デザイナー作成の画像に差し替える場合

1200×630 px の PNG ファイルで `public/lp/og-image.png` を上書きしてコミットしてください（ファイル名を変えなければコード変更は不要です）。

---

## 5. ローカル確認コマンド

```sh
npm run build
node --test scripts/test-lp-pages.mjs

# ローカルサーバー起動例（相談フォーム URL 付きで確認）
APP_ENV=staging \
LP_CONSULT_FORM_URL="https://example.com/consult-form" \
LP_SITE_URL="https://staging.example.com" \
npm start
```
