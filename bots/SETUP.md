# refill-ai の Orca 運用

GitHub Issue を作業の正本とし、状態ラベルは一つだけ付ける。設計担当は開発者の依頼で動き、実装担当と検証担当は対象 Issue を定期的に確認する。

| 担当 | Orca の名前 | 開始条件 | 次の状態 |
| --- | --- | --- | --- |
| 設計 | 設計・Issue管理Bot | 開発者との要件合意 | `status:ready-for-dev` |
| 実装 | 実装Bot | `status:ready-for-dev` または `status:qa-failed` | `status:in-progress` → 対象 SHA のデプロイ成功後に `status:in-staging` |
| 検証 | E2E動作検証Bot | `status:in-staging` と同じ SHA のデプロイ成功記録 | PASS は `status:ready-for-prod`、FAIL は2回まで `status:qa-failed`、3回目は `status:needs-human` |

各担当の目的と手順は同じディレクトリの `*/SOUL.md` および `runbooks/*.md` にある。Orca の Bot ホームの Files で対象の SOUL.md を確認する。リポジトリ内のファイルを変更しただけで、以前作成した Bot の設定が更新されることはない。

## Mac で使う既存の Bot

開発者は Mac の Orca で表の3体のチャットを使います。各 Bot の名前、会話履歴、SOUL、選択したモデルをそのまま利用できます。GitHub への自動書き込みを伴う作業は、担当 Bot から同じ Mac 上の役割別ワーカーに引き渡します。ワーカーは作業単位で起動でき、別の会話用 Bot を作る必要はありません。

`orca host list` で接続先を確認し、`orca orchestration worker-start` の `--on` に担当ロールのサーバー、`--repo` にそのサーバーへ登録したプロジェクトを指定します。ワーカーはリポジトリ限定の GitHub App と専用の作業ディレクトリを使います。引き渡しに失敗した場合は対象 Issue を保留し、開発者に知らせてください。[Orca のワーカー操作](https://orca.dev/docs/cli/orchestration)

## Mac での試運転

1. Mac で Orca を起動し、デスクトップの Bots 一覧と `orca bot list` で既存の3体を照合する。
2. `staging` をチェックアウトした専用 clone を Orca に登録する。元の開発ディレクトリにある未コミット作業と環境変数ファイルをワーカーにコピーしない。
   ```sh
   orca repo add --path "$PWD" --kind git
   orca repo set-base-ref --repo "path:$PWD" --ref origin/staging
   ```
3. 各 Bot のチャットに「ツールや外部サービスを使わず、担当と次に扱う状態ラベルをこのチャットに1行で返信」と送る。上の表と照合する。実装担当と QA の引き継ぎは、本項のチャット疎通とは別に実 Issue で確認する。
4. 開発者がローカルに保管する初期設計のうち、該当する受け入れ条件だけを Issue に記録する。テンプレート選択画面への掲載にはデフォルトブランチへの反映が必要。staging の間は `.github/ISSUE_TEMPLATE/dev-task.yml` の項目を本文に転記できる。

## 書き込み権限と main の保護

GitHub コネクタは操作により所有者として動き、Git の push はホストのログインを使用する。同じ OS ユーザーから読める鍵や管理者の GitHub CLI 認証は、Bot ごとの SOUL.md では分離できない。Mac 側の Bot は指示と結果を受け渡し、GitHub の更新は専用ワーカー内で実行する。[Orca の権限仕様](https://orca.dev/docs/bots/security)

| 担当 | refill-ai 限定の GitHub App トークンに与えるリポジトリ権限 |
| --- | --- |
| 設計 | Issues の読み書き。仕様・コードを参照する場合のみ Contents の読み取り |
| 実装 | Issues・Contents・Pull requests の読み書き、Actions・Checks の読み取り |
| QA | Issues・Pull requests の読み書き（Issue のラベル更新と PR の検証コメント）、Actions・Contents の読み取り |

QA App で PR に通常の検証コメントを投稿する場合も Pull requests の読み書きが必要。このリポジトリで Issues の読み書き・Pull requests の読み取りだけを付けた QA App は、Issue に投稿できたが、PR への同じ REST API 呼び出しでは 403 になった。QA の Contents は読み取りのため、ブランチ更新やマージ権限は付与しない。

各ロールの OS アカウントまたは同等に隔離された実行環境を使い、個人の Git 認証・Orca コネクタ・クラウド管理者の認証・他ロールのトークンにアクセスできないようにする。GitHub App のインストール対象はこの1リポジトリに限定する。署名鍵は Bot 外に置き、ロールに必要な権限だけを指定して短命トークンを発行する。Bot はオーナーからの要求のみ受ける。QA 用の `E2E_AUTH_SECRET`（staging の `e2e-test-salon` 専用）は QA の検証プロセスだけに最小権限で渡し、本番・実店舗の LINE チャネルアクセストークンは渡さない。[GitHub App の登録](https://github.com/settings/apps/new) ・ [インストールトークンの仕様](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

main には承認1件を必須とするルールと、オーナーだけが PR 経由で更新できるルールを併用します。Bot が本番候補の PR を起票し、人間が差分を確認して承認・マージします。オーナー自身が起票した PR には別の適格なレビュアーが必要です。[リポジトリのルール](https://github.com/yuto90/refill-ai/settings/rules)

## `refill-qa`（VM / コンテナ）への Playwright Chromium 導入手順

`Deploy staging` の `Run staging E2E`（`.github/workflows/staging-e2e.yml`）が主軸の自動 E2E だが、`refill-qa` 側で補完実行（`npm run e2e:lp` / `npm run e2e:staging`）を行うため、QA 専用の隔離 VM / コンテナへ Playwright Chromium を導入しておく。

1. **Node.js バージョン要件の確認**：
   - `package.json` の `engines.node`（`22.x`）と一致する Node.js 22.x が `refill-qa` ユーザー環境に入っていることを確認する（`node -v`）。
2. **依存関係と Chromium バイナリの導入**：
   ```sh
   npm ci
   npx playwright install --with-deps chromium
   ```
   - 補足：`package.json` で `@playwright/test` は `devDependencies` のみに定義されており、本番 Cloud Run のランタイム依存（`dependencies`）や本番イメージには Playwright・Chromium を同梱しない。`npx playwright install --with-deps chromium` は QA 実行環境（および GitHub Actions ランナー）のみで行う。
   - Linux VM で `refill-qa` が `sudo` 権限を持たない場合は、管理者が OS 依存パッケージを先に導入したうえで `refill-qa` ユーザーで `npx playwright install chromium` を実行する（ブラウザキャッシュは `refill-qa` のホーム配下に保持する）。
3. **動作確認（認証不要の LP E2E）**：
   ```sh
   E2E_BASE_URL=https://refill-ai-staging-viacaemjva-an.a.run.app npm run e2e:lp
   ```
   10 テストすべてが PASS し、`e2e-artifacts/lp/` に 8 枚のスクリーンショットが生成されることを確認する。

## staging E2E 環境の初回セットアップと `E2E_AUTH_SECRET` の最小権限運用

### 1. 管理者側（GCP 権限あり）での初回セットアップ

GCP 権限を持つ管理者が staging プロジェクトに対して `scripts/setup-staging-e2e.sh` を実行し、テスト専用店舗 `e2e-test-salon` と Secret Manager シークレット（既定: `e2e-auth-secret`）をセットアップする。

1. **事前ドライラン（変更なしで確認）**：
   ```sh
   APP_ENV=staging bash scripts/setup-staging-e2e.sh \
     --project <STAGING_PROJECT_ID> \
     --public-service refill-ai-staging \
     --worker-service refill-staging-smoke \
     --dry-run
   ```
2. **本実行（冪等・実 LINE チャネルアクセストークン不要）**：
   ```sh
   APP_ENV=staging bash scripts/setup-staging-e2e.sh \
     --project <STAGING_PROJECT_ID> \
     --public-service refill-ai-staging \
     --worker-service refill-staging-smoke
   ```
   - 公開サービス・非公開ワーカー双方へ `--update-secrets` / `--update-env-vars` で `E2E_AUTH_SECRET`・`E2E_ALLOWED_TENANTS=e2e-test-salon`・`LINE_TENANT_LIFF_ID_E2E_TEST_SALON`・`LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON` を安全に追記する（既存の `demo-salon` 設定やシークレットは破壊しない）。
   - シークレットをローテーションする場合は `--rotate` を付けて再実行し、後続の GitHub Secret および `refill-qa` 側の値も同時に更新する。
   - `scripts/setup-staging-e2e.sh` は `APP_ENV=prod`（`production` / `prod` を含む値）、`PROD_GCP_PROJECT_ID`、`prod` を含むプロジェクト／サービス／SA／シークレット名、および保護テナント（`default`, `demo-salon`）を `--dry-run` を含め即座に拒否する。
3. **GitHub Actions `staging` Environment Secret への同期**：
   ```sh
   gcloud secrets versions access latest --secret=e2e-auth-secret --project=<STAGING_PROJECT_ID> \
     | gh secret set E2E_AUTH_SECRET --env staging
   ```
   これにより、`Deploy staging` 内の `Run staging E2E`（`.github/workflows/staging-e2e.yml`）で `npm run e2e:staging` が自動実行されるようになる。

### 2. `refill-qa` への `E2E_AUTH_SECRET` 受け渡しルール

- `refill-qa` ローカル補完実行で `npm run e2e:staging` を動かす場合、管理者は `E2E_AUTH_SECRET` を **他ユーザーから参照できない権限 `600` のローカル環境変数ファイル**（例: `chmod 600` で `refill-qa` 専用ディレクトリに配置）または実行プロセスの環境変数経由でのみ安全に渡す。
- **厳守事項**：
  - リポジトリへの平文コミット・一時ファイル残置は厳禁（`.gitignore` 対象外へも置かない）。
  - チャット・PR コメント・Issue・ログ・標準出力・シェル履歴に `E2E_AUTH_SECRET` や署名済み `e2e.*` トークンを一切出力しない（`set -x` 禁止）。
  - 設計・実装ロールのワーカー環境へは共有しない。

### 3. 厳格な権限境界と本番非適用チェック

| 境界項目 | 実装・運用上の保証 |
| --- | --- |
| `refill-qa` の権限範囲 | GCP 管理権限・Terraform 権限・Secret Manager 参照権限・本番環境アクセスを一切持たない。 |
| テナント限定（`e2e-test-salon` のみ） | サーバー側（`src/services/e2e-auth.ts`）は **3 条件 AND ゲート**（`APP_ENV === 'staging'` かつ `E2E_AUTH_SECRET` 32 文字以上 かつ `E2E_ALLOWED_TENANTS` に保護テナントを除く 1 件以上の有効テナント）でのみ E2E 認証を有効化。`default`・`demo-salon` は設定時点で起動拒否（`protected_tenant_forbidden`）、`e2e.*` トークンによる `/api/liff/demo-salon/*` 呼び出しは `401` 遮断、`/api/liff/demo-salon/_e2e/*` は `404` 遮断。 |
| 本番環境（`APP_ENV=prod`）での起動拒否 | `APP_ENV=prod` で `E2E_AUTH_SECRET` または `E2E_ALLOWED_TENANTS` が 1 文字でも存在すると、公開アプリ（`createPublicApp`）・非公開ワーカー（`createLineWorker`）双方とも起動時に `E2eConfigError (prod_e2e_forbidden)` で即座に起動を拒否する。 |
| 本番非適用チェック（自動テスト常時検証） | `bash scripts/test-deploy-prod.sh` が `scripts/deploy-prod.sh`・`scripts/deploy-prod-worker.sh`・`.github/workflows/deploy-prod.yml`・`infra/envs/prod/` に `E2E_*` 設定が存在しないことを検証し、`node --test scripts/test-e2e-auth.mjs` が `APP_ENV=prod` 起動拒否と保護テナント遮断を常時検証する。 |

## 引き継ぎルールの登録

`scripts/setup-github-labels.sh` で状態ラベルを作成する。Orca の GitHub ラベルイベントは自分で付けたラベルを除外するため、定期チェックを使う。既存のルールは `orca automations list` で確認し、二重登録を避ける。対象が空のときと GitHub の読み取りエラー時は precheck がモデルの起動をスキップする。手動の Run now は precheck を通らない。[Orca の自動化](https://orca.dev/docs/cli/automations)

無人の実装・検証は、それぞれの隔離環境にある `refill-ai` プロジェクトの定期実行として登録します。Mac 上の同じ役割の Bot スケジュールは停止し、二重起動を避けます。実装は10分ごと、検証は5分ずらして10分ごとに対象を調べます。

- 各環境に GitHub App 用の Git/CLI 認証、信頼済みの `scripts/orca-next-issue.sh`、担当の `SOUL.md` を配置します。
- `orca automations create` の `--provider`、`--project` と `--precheck` を使い、実装なら `orca-next-issue.sh implementer`、検証なら `orca-next-issue.sh qa` を指定します。対象 Issue の作成者、現在の状態、ラベルを付けた人または App を確認します。
- Orca の Automations で環境ごとに登録先と有効状態を確認します。Mac のスリープや Docker の停止中は自動処理も停止します。

ロール別認証・main 保護の確認後、該当ルールを Orca の Automations で有効にする。最初の1件は開発者が追跡し、Issue 番号、PR、マージ SHA、Deploy staging の release ジョブ、QA の判定を順に照合する。`in-progress` のままセッションが中断した場合は既存作業と PR を確認し、その作業を再開する。調査中は同じ Issue へ二重にワーカーを割り当てない。

## Linux VM に移行する場合

Ubuntu 24.04 の x86-64 または ARM64 を使用できる。公式リリースのサーバー専用アーカイブと検証用 SHA-256 を確認して展開し、Bot を動かす各 OS ユーザーで Orca・エージェントを認証する。対象ユーザーの systemd サービスがログアウト後も稼働するよう lingering を設定する。ループバックへの bind と SSH トンネルか専用のプライベートネットワークで接続する。同一 VM で OS ユーザーを分ける場合はユーザーごとに異なるポートを割り当てる。VM の権限はプロジェクト管理者や本番リソースにアクセスできない構成にする。[公式 Linux サーバー手順](https://orca.dev/docs/remote-servers)
