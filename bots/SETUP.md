# refill-ai の Orca 運用

GitHub Issue を作業の正本とし、状態ラベルは一つだけ付ける。設計担当は開発者の依頼で動き、実装担当と検証担当は対象 Issue を定期的に確認する。

| 担当 | Orca の名前 | 開始条件 | 次の状態 |
| --- | --- | --- | --- |
| 設計 | 設計・Issue管理Bot | 開発者との要件合意 | `status:ready-for-dev` |
| 実装 | 実装Bot | `status:ready-for-dev` または `status:qa-failed` | `status:in-progress` → 対象 SHA のデプロイ成功後に `status:in-staging` |
| 検証 | E2E動作検証Bot | `status:in-staging` と同じ SHA のデプロイ成功記録 | PASS は `status:ready-for-prod`、機能不具合 FAIL は2回まで `status:qa-failed`（3回目で `status:needs-human`）、証跡不足・実機 LINE 固有の確認は保留 `status:needs-human`（カウンタ非加算） |

各担当の目的と手順は同じディレクトリの `*/SOUL.md` および `runbooks/*.md` にある。Orca の Bot ホームの Files で対象の SOUL.md を確認する。**リポジトリ内のファイルを変更しただけで、以前作成した Bot の設定や定期実行プロンプトが自動更新されることはない。** 特に既存 `E2E動作検証Bot` の SOUL／定期プロンプトは旧 Webhook 手順・一律 FAIL カウンタ加算のまま残っているため、後述「引き継ぎルールの登録」の移行手順に沿って `bots/runbooks/qa.md` 準拠へ切り替えてから有効化すること。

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

QA App で PR に通常の検証コメントを投稿する場合も Pull requests の読み書きが必要。このリポジトリで Issues の読み書き・Pull requests の読み取りだけを付けた QA App は、Issue に投稿できたが、PR への同じ REST API 呼び出しでは 403 になった。QA の Contents は読み取りのため、ブランチ更新やマージ権限は付与しない。また、QA App の Actions 権限も **読み取り（`actions: read`）のみ** とし、手動の `gh workflow run`（`workflow_dispatch`）は書き込み権限を持つ開発者／管理者が実行する。

各ロールの OS アカウントまたは同等に隔離された実行環境を使い、個人の Git 認証・Orca コネクタ・クラウド管理者の認証・他ロールのトークンにアクセスできないようにする。GitHub App のインストール対象はこの1リポジトリに限定する。署名鍵は Bot 外に置き、ロールに必要な権限だけを指定して短命トークンを発行する。Bot はオーナーからの要求のみ受ける。QA 用の `E2E_AUTH_SECRET`（staging の `e2e-test-salon` 専用）は QA の検証プロセスだけに最小権限で渡し、本番・実店舗の LINE チャネルアクセストークンは渡さない。[GitHub App の登録](https://github.com/settings/apps/new) ・ [インストールトークンの仕様](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

main には承認1件を必須とするルールと、オーナーだけが PR 経由で更新できるルールを併用します。Bot が本番候補の PR を起票し、人間が差分を確認して承認・マージします。オーナー自身が起票した PR には別の適格なレビュアーが必要です。[リポジトリのルール](https://github.com/yuto90/refill-ai/settings/rules)

## `refill-qa`（VM / コンテナ）への前提ツール・Playwright Chromium 導入手順

`Deploy staging` の `Run staging E2E`（`.github/workflows/staging-e2e.yml`）が主軸の自動 E2E だが、`refill-qa` 側で補完実行（`scripts/check-health.sh`・`npm run e2e:lp`・`npm run e2e:staging`）を行うため、QA 専用の隔離 VM / コンテナへ前提ツールと Playwright Chromium を導入しておく。

1. **Node.js・`curl`・`jq` のバージョンおよび対応機能の確認**：
   - `package.json` の `engines.node`（`22.x`）と一致する Node.js 22.x が `refill-qa` ユーザー環境に入っていることを確認する。
   - `scripts/check-health.sh` は `curl` の `%{header_json}`（curl 7.83.0 以降）と `jq` を使用するため、事前に導入・対応を確認する（Ubuntu 24.04 の標準 `curl` / `jq` で対応済み。未導入時は管理者が `apt-get install -y curl jq` 等で導入する）。
   ```sh
   node -v
   jq --version
   curl --version
   curl -sS -o /dev/null -w '%{header_json}\n' https://refill-ai-staging-viacaemjva-an.a.run.app/health | jq -e 'type == "object"' >/dev/null
   ```
2. **依存関係と Chromium バイナリの導入**：
   ```sh
   npm ci
   npx playwright install --with-deps chromium
   ```
   - 補足：`package.json` で `@playwright/test` は `devDependencies` のみに定義されており、本番 Cloud Run のランタイム依存（`dependencies`）や本番イメージには Playwright・Chromium を同梱しない。`npx playwright install --with-deps chromium` は QA 実行環境（および GitHub Actions ランナー）のみで行う。
   - Linux VM で `refill-qa` が `sudo` 権限を持たない場合は、管理者が OS 依存パッケージを先に導入したうえで `refill-qa` ユーザーで `npx playwright install chromium` を実行する（ブラウザキャッシュは `refill-qa` のホーム配下に保持する）。
3. **動作確認（認証不要の LP E2E）**：
   ```sh
   E2E_BASE_URL="https://refill-ai-staging-viacaemjva-an.a.run.app" npm run e2e:lp
   ```
   10 テストすべてが PASS し、`e2e-artifacts/lp/` に 8 枚のスクリーンショットが生成されることを確認する。

## staging E2E 環境の初回セットアップと `E2E_AUTH_SECRET` の最小権限運用

### 1. 管理者側（GCP 権限あり）での初回セットアップ

GCP 権限を持つ管理者が staging プロジェクトに対して `scripts/setup-staging-e2e.sh` を実行し、テスト専用店舗 `e2e-test-salon` と Secret Manager シークレット（既定: `e2e-auth-secret`）をセットアップする。呼び出し元シェルの環境変数（`E2E_TENANT_ID` / `E2E_ALLOWED_TENANTS` / `E2E_AUTH_SECRET_NAME`）を意図せず継承しないよう、**`--tenant`・`--allowed-tenants`・`--secret-name` を必ず明示指定** する。

1. **対象変数の定義と事前ドライラン（変更なしで確認）**：
   ```sh
   STAGING_PROJECT_ID="your-staging-project-id"
   PUBLIC_SERVICE="refill-ai-staging"
   WORKER_SERVICE="refill-staging-smoke"
   SECRET_NAME="e2e-auth-secret"
   REPO="yuto90/refill-ai"

   APP_ENV=staging bash scripts/setup-staging-e2e.sh \
     --project "$STAGING_PROJECT_ID" \
     --public-service "$PUBLIC_SERVICE" \
     --worker-service "$WORKER_SERVICE" \
     --secret-name "$SECRET_NAME" \
     --tenant "e2e-test-salon" \
     --allowed-tenants "e2e-test-salon" \
     --dry-run
   ```
   - `--dry-run` 出力で、`GCP プロジェクト`・`公開サービス`・`非公開ワーカー`・`Secret 名`、および **`E2E 許可テナント: e2e-test-salon`（単一テナントのみ）** が意図どおりであることを確認してから本実行へ進む。
2. **本実行（冪等・実 LINE チャネルアクセストークン不要）**：
   ```sh
   APP_ENV=staging bash scripts/setup-staging-e2e.sh \
     --project "$STAGING_PROJECT_ID" \
     --public-service "$PUBLIC_SERVICE" \
     --worker-service "$WORKER_SERVICE" \
     --secret-name "$SECRET_NAME" \
     --tenant "e2e-test-salon" \
     --allowed-tenants "e2e-test-salon"
   ```
   - 公開サービス・非公開ワーカー双方へ `--update-secrets` / `--update-env-vars` で `E2E_AUTH_SECRET`・`E2E_ALLOWED_TENANTS=e2e-test-salon`・`LINE_TENANT_LIFF_ID_E2E_TEST_SALON`・`LINE_TENANT_STAFF_USER_IDS_E2E_TEST_SALON` を安全に追記する（既存の `demo-salon` 設定やシークレットは破壊しない）。
   - シークレットをローテーションする場合は `--rotate` を付けて再実行し、後続の GitHub Secret および `refill-qa` 側の値も同時に更新する。
   - **誤爆防止ガードの実態（`scripts/setup-staging-e2e.sh`）**：主ガードとして ① `APP_ENV=prod`（`production` / `prod` を含む値）の拒否（実行時は `APP_ENV=staging` を明示）、② `prod` を含むプロジェクト ID・サービス名・SA・シークレット名の拒否、③ 保護テナント（`default`, `demo-salon`）の拒否を `--dry-run` 含め即座に行う。加えて `--project` と `STAGING_GCP_PROJECT_ID` が両方未指定の分岐では `PROD_GCP_PROJECT_ID` の存在も拒否する。
3. **GitHub Actions `staging` Environment Secret への同期**：
   - 上記と同じ `$STAGING_PROJECT_ID`・`$SECRET_NAME`・`$REPO` を使い、`umask 077` 下の一時ファイルへ直接出力（`gcloud` が非ゼロ終了すれば即中断）したうえで、Node.js で生バイトを検証（NUL バイト `0x00`・改行・空白を含まず、32 文字以上の許容 ASCII 文字のみ）し、検証通過後のみ `-R "$REPO"` の `staging` Environment へ標準入力経由で登録する。
   ```sh
   (
     set -euo pipefail
     set +x
     umask 077
     tmp_file=$(mktemp)
     trap 'rm -f "${tmp_file:-}"' EXIT

     gcloud secrets versions access latest \
       --secret="$SECRET_NAME" \
       --project="$STAGING_PROJECT_ID" > "$tmp_file"

     node --input-type=module -e '
       import { readFileSync } from "node:fs";
       const buf = readFileSync(process.argv[1]);
       if (buf.includes(0)) process.exit(1);
       const val = buf.toString("utf8");
       if (!/^[A-Za-z0-9._~+\/:=-]{32,}$/.test(val)) process.exit(1);
     ' "$tmp_file"

     gh secret set E2E_AUTH_SECRET --env staging -R "$REPO" < "$tmp_file"
   )
   ```
   これにより、`Deploy staging` 内の `Run staging E2E`（`.github/workflows/staging-e2e.yml`）で `npm run e2e:staging` が自動実行されるようになる。

### 2. `refill-qa` への `E2E_AUTH_SECRET` 受け渡しルール

- `refill-qa` ローカル補完実行で `npm run e2e:staging` を動かす場合、管理者は **リポジトリ外の専用パス**（例: `/etc/refill-qa/e2e-auth-secret`）へ、**生のシークレット文字列のみ** を格納するファイルを作成する（`E2E_AUTH_SECRET=...` のようなシェル代入文を書いたり `source` で評価したりしない）。
- 既存のシークレットファイルを壊さないよう、`umask 077` 下で同ディレクトリ内の一時ファイルへ `gcloud` 出力を直接書き込み、**取得成功と Node.js 生バイト検証（NUL バイト・改行・空白・形式違反の拒否）に通過した後にのみ**、`chown` / `chmod 600` して `mv -f` でアトミック置換する（失敗時は一時ファイルを削除するだけで既存ファイルは一切変更しない）。
  ```sh
  (
    set -euo pipefail
    set +x
    QA_USER="refill-qa"
    QA_GROUP="refill-qa"
    QA_SECRET_DIR="/etc/refill-qa"
    QA_SECRET_FILE="${QA_SECRET_DIR}/e2e-auth-secret"
    tmp_file=""
    trap 'rm -f "${tmp_file:-}"' EXIT

    umask 077
    install -d -m 700 -o "$QA_USER" -g "$QA_GROUP" "$QA_SECRET_DIR"
    tmp_file=$(mktemp "${QA_SECRET_DIR}/.e2e-auth-secret.XXXXXX")

    gcloud secrets versions access latest \
      --secret="$SECRET_NAME" \
      --project="$STAGING_PROJECT_ID" > "$tmp_file"

    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      const buf = readFileSync(process.argv[1]);
      if (buf.includes(0)) process.exit(1);
      const val = buf.toString("utf8");
      if (!/^[A-Za-z0-9._~+\/:=-]{32,}$/.test(val)) process.exit(1);
    ' "$tmp_file"

    chown "${QA_USER}:${QA_GROUP}" "$tmp_file"
    chmod 600 "$tmp_file"
    mv -f "$tmp_file" "$QA_SECRET_FILE"
    tmp_file=""
  )
  ```
- `refill-qa` 側で読み込んで補完実行するときは、**調整済み排他枠内** で **直前排他確認（`gh api`）→ `node` 生バイト検証 → `cat` 読み込み → `npm run e2e:staging`** を単一サブシェル（先頭 `set -euo pipefail`）で実行する（API エラー・1,000 件上限到達・未完了 run 検出・NUL バイト／形式違反・`cat` 失敗のいずれでも即非ゼロ終了し、Playwright を起動しない）：
  ```sh
  (
    set -euo pipefail
    set +x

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

    E2E_AUTH_SECRET=$(cat "$SECRET_FILE")
    export E2E_AUTH_SECRET
    E2E_BASE_URL="https://refill-ai-staging-viacaemjva-an.a.run.app" \
      E2E_TENANT_ID="e2e-test-salon" \
      npm run e2e:staging
  )
  ```
- **厳守事項**：
  - リポジトリ配下への配置・平文コミット・一時ファイル残置は厳禁。
  - シークレットファイルの `source` 実行を禁止する（生文字列ファイルとして生バイト検証後に `cat` 読み込みのみ行う）。
  - チャット・PR コメント・Issue・ログ・標準出力・シェル履歴に `E2E_AUTH_SECRET` や署名済み `e2e.*` トークンを一切出力しない（`set -x` 禁止）。
  - 設計・実装ロールのワーカー環境へは共有しない。

### 3. 厳格な権限境界と本番非適用チェック

| 境界項目 | 実装・運用上の保証 |
| --- | --- |
| `refill-qa` の権限範囲 | GCP 管理権限・Terraform 権限・Secret Manager 参照権限・本番環境アクセスを一切持たない。GitHub App も `actions: read` のみ（`workflow_dispatch` 権限なし）。 |
| テナント限定（`e2e-test-salon` のみ） | サーバー側（`src/services/e2e-auth.ts`）は **3 条件 AND ゲート**（`APP_ENV === 'staging'` かつ `E2E_AUTH_SECRET` 32 文字以上 かつ `E2E_ALLOWED_TENANTS` に保護テナントを除く 1 件以上の有効テナント）でのみ E2E 認証を有効化。`default`・`demo-salon` は設定時点で起動拒否（`protected_tenant_forbidden`）。通常操作・変更・リセットの対象は `e2e-test-salon` のみであり、`demo-salon` への `e2e.*` トークン呼び出しは `401` 遮断、`/api/liff/demo-salon/_e2e/*` は `404` 遮断（自動 E2E のシナリオ 1 でもこれら拒否確認のみ実施）。 |
| 本番環境（`APP_ENV=prod`）での起動拒否 | `APP_ENV=prod` で `E2E_AUTH_SECRET` または `E2E_ALLOWED_TENANTS` が 1 文字でも存在すると、公開アプリ（`createPublicApp`）・非公開ワーカー（`createLineWorker`）双方とも起動時に `E2eConfigError (prod_e2e_forbidden)` で即座に起動を拒否する。 |
| 本番非適用チェック（自動テスト常時検証） | `bash scripts/test-deploy-prod.sh` が `scripts/deploy-prod.sh`・`scripts/deploy-prod-worker.sh`・`.github/workflows/deploy-prod.yml`・`infra/envs/prod/` に `E2E_*` 設定が存在しないことを検証し、`node --test scripts/test-e2e-auth.mjs` が `APP_ENV=prod` 起動拒否と保護テナント遮断を常時検証する。 |

## 引き継ぎルールの登録

`scripts/setup-github-labels.sh` で状態ラベルを作成する。Orca の GitHub ラベルイベントは自分で付けたラベルを除外するため、定期チェックを使う。既存のルールは `orca automations list` で確認し、二重登録を避ける。対象が空のときと GitHub の読み取りエラー時は precheck がモデルの起動をスキップする。手動の Run now は precheck を通らない。[Orca の自動化](https://orca.dev/docs/cli/automations)

無人の実装・検証は、それぞれの隔離環境にある `refill-ai` プロジェクトの定期実行として登録します。Mac 上の同じ役割の Bot スケジュールは停止し、二重起動を避けます。実装は10分ごと、検証は5分ずらして10分ごとに対象を調べます。

- 各環境に GitHub App 用の Git/CLI 認証、信頼済みの `scripts/orca-next-issue.sh`、担当の `SOUL.md` を配置します。
- `orca automations create` の `--provider`、`--project` と `--precheck` を使い、実装なら `orca-next-issue.sh implementer`、検証なら `orca-next-issue.sh qa` を指定します。対象 Issue の作成者、現在の状態、ラベルを付けた人または App を確認します。
- Orca の Automations で環境ごとに登録先と有効状態を確認します。Mac のスリープや Docker の停止中は自動処理も停止します。

### 既存 `E2E動作検証Bot` の SOUL／定期プロンプトを新 QA ランブックへ切り替える移行手順

既存の `E2E動作検証Bot`（および `bots/qa-verifier-bot/SOUL.md` から初期作成した Orca Bot・定期実行プロンプト）は、**旧 Webhook 手順および全 FAIL 一律カウンタ加算の指示のまま残っており、`bots/runbooks/qa.md` の更新だけでは自動切替されない**。新 QA 運用（自動 E2E 主軸）を有効化する前に、必ず以下の切替を行うこと。

1. `orca automations list` および Orca の Bot ホーム Files で、既存の `E2E動作検証Bot` の `SOUL.md` と定期実行プロンプトの内容を確認する。
2. 対象 Bot の `SOUL.md` および定期実行プロンプトを最新の `bots/runbooks/qa.md` 準拠へ更新する（旧 Webhook 記述を削除し、GitHub Actions `Deploy staging` → `Run staging E2E` 主軸＋必要時手動／ローカル補完の充足条件、および **機能不具合による差し戻し `status:qa-failed`［カウンタ加算］と証跡不足・リビジョン不一致・実機 LINE 固有の保留 `status:needs-human`［カウンタ非加算］の分離** を明示する）。
3. 更新完了後に最初の 1 件の Issue で開発者が追跡し、Issue 番号・PR・マージ SHA・`Deploy staging`（`release`・`Run staging E2E`）・QA の PR コメント証跡とラベル判定が新ランブックどおり動作することを確認してから、定期実行を有効化する。

ロール別認証・main 保護・上記切替の確認後、該当ルールを Orca の Automations で有効にする。`in-progress` のままセッションが中断した場合は既存作業と PR を確認し、その作業を再開する。調査中は同じ Issue へ二重にワーカーを割り当てない。

## Linux VM に移行する場合

Ubuntu 24.04 の x86-64 または ARM64 を使用できる。公式リリースのサーバー専用アーカイブと検証用 SHA-256 を確認して展開し、Bot を動かす各 OS ユーザーで Orca・エージェントを認証する。対象ユーザーの systemd サービスがログアウト後も稼働するよう lingering を設定する。ループバックへの bind と SSH トンネルか専用のプライベートネットワークで接続する。同一 VM で OS ユーザーを分ける場合はユーザーごとに異なるポートを割り当てる。VM の権限はプロジェクト管理者や本番リソースにアクセスできない構成にする。[公式 Linux サーバー手順](https://orca.dev/docs/remote-servers)
