# refill-ai の Orca 運用

GitHub Issue を作業の正本とし、状態ラベルは一つだけ付ける。設計担当は開発者の依頼で動き、実装担当と検証担当は対象 Issue を定期的に確認する。

| 担当 | Orca の名前 | 開始条件 | 次の状態 |
| --- | --- | --- | --- |
| 設計 | 設計・Issue管理Bot | 開発者との要件合意 | `status:ready-for-dev` |
| 実装 | 実装Bot | `status:ready-for-dev` または `status:qa-failed` | `status:in-progress` → 対象 SHA のデプロイ成功後に `status:in-staging` |
| 検証 | E2E動作検証Bot | `status:in-staging` と同じ SHA のデプロイ成功記録 | PASS は `status:ready-for-prod`、FAIL は2回まで `status:qa-failed`、3回目は `status:needs-human` |

各担当の目的と手順は同じディレクトリの `*/SOUL.md` にある。Orca の Bot ホームの Files で対象の SOUL.md を確認する。リポジトリ内のファイルを変更しただけで、以前作成した Bot の設定が更新されることはない。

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

各ロールの OS アカウントまたは同等に隔離された実行環境を使い、個人の Git 認証・Orca コネクタ・クラウド管理者の認証・他ロールのトークンにアクセスできないようにする。GitHub App のインストール対象はこの1リポジトリに限定する。署名鍵は Bot 外に置き、ロールに必要な権限だけを指定して短命トークンを発行する。Bot はオーナーからの要求のみ受ける。QA 用の LINE シークレットは QA の検証プロセスだけに渡す。[GitHub App の登録](https://github.com/settings/apps/new) ・ [インストールトークンの仕様](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

main には承認1件を必須とするルールと、オーナーだけが PR 経由で更新できるルールを併用します。Bot が本番候補の PR を起票し、人間が差分を確認して承認・マージします。オーナー自身が起票した PR には別の適格なレビュアーが必要です。[リポジトリのルール](https://github.com/yuto90/refill-ai/settings/rules)

## 引き継ぎルールの登録

`scripts/setup-github-labels.sh` で状態ラベルを作成する。Orca の GitHub ラベルイベントは自分で付けたラベルを除外するため、定期チェックを使う。既存のルールは `orca automations list` で確認し、二重登録を避ける。対象が空のときと GitHub の読み取りエラー時は precheck がモデルの起動をスキップする。手動の Run now は precheck を通らない。[Orca の自動化](https://orca.dev/docs/cli/automations)

以下は信頼済みの運用ファイルがある clone のルートで、対象ロールのアカウントから実行する例。Bot が所属するホストにインストールする。

```sh
install -d "$HOME/.local/share/refill-ai-orca"
install -m 755 scripts/orca-next-issue.sh "$HOME/.local/share/refill-ai-orca/next-issue"
install -m 644 bots/implementer-bot/SOUL.md "$HOME/.local/share/refill-ai-orca/implementer.md"
install -m 644 bots/qa-verifier-bot/SOUL.md "$HOME/.local/share/refill-ai-orca/qa.md"
orca automations create --disabled --bot '実装Bot' --name 'refill-ai 実装待ち Issue' \
  --trigger '*/10 * * * *' --precheck '"$HOME/.local/share/refill-ai-orca/next-issue" implementer' \
  --prompt '~/.local/share/refill-ai-orca/implementer.md に従い、対象 Issue を再確認して着手する。' --runs-in new --results-to chat
orca automations create --disabled --bot 'E2E動作検証Bot' --name 'refill-ai staging 検証待ち Issue' \
  --trigger '5-55/10 * * * *' --precheck '"$HOME/.local/share/refill-ai-orca/next-issue" qa' \
  --prompt '~/.local/share/refill-ai-orca/qa.md に従い、Issue と配備済み SHA を照合して検証する。' --runs-in new --results-to chat
```

ロール別認証・main 保護の確認後、該当ルールを Orca の Automations で有効にする。最初の1件は開発者が追跡し、Issue 番号、PR、マージ SHA、Deploy staging の release ジョブ、QA の判定を順に照合する。`in-progress` のままセッションが中断した場合は既存作業と PR を確認し、その作業を再開する。調査中は同じ Issue へ二重にワーカーを割り当てない。

## Linux VM に移行する場合

Ubuntu 24.04 の x86-64 または ARM64 を使用できる。公式リリースのサーバー専用アーカイブと検証用 SHA-256 を確認して展開し、Bot を動かす各 OS ユーザーで Orca・エージェントを認証する。対象ユーザーの systemd サービスがログアウト後も稼働するよう lingering を設定する。ループバックへの bind と SSH トンネルか専用のプライベートネットワークで接続する。同一 VM で OS ユーザーを分ける場合はユーザーごとに異なるポートを割り当てる。VM の権限はプロジェクト管理者や本番リソースにアクセスできない構成にする。[公式 Linux サーバー手順](https://orca.dev/docs/remote-servers)
