# refill-ai の Orca 運用

GitHub Issue を作業の正本とし、状態ラベルは一つだけ付ける。設計担当は開発者の依頼で動き、実装担当と検証担当は対象 Issue を定期的に確認する。

| 担当 | Orca の名前 | 開始条件 | 次の状態 |
| --- | --- | --- | --- |
| 設計 | 設計・Issue管理Bot | 開発者との要件合意 | `status:ready-for-dev` |
| 実装 | 実装Bot | `status:ready-for-dev` または `status:qa-failed` | `status:in-progress` → 対象 SHA のデプロイ成功後に `status:in-staging` |
| 検証 | E2E動作検証Bot | `status:in-staging` と同じ SHA のデプロイ成功記録 | PASS は `status:ready-for-prod`、FAIL は2回まで `status:qa-failed`、3回目は `status:needs-human` |

各担当の目的と手順は同じディレクトリの `*/SOUL.md` にある。Orca の Bot ホームの Files で対象の SOUL.md を確認する。リポジトリ内のファイルを変更しただけで、以前作成した Bot の設定が更新されることはない。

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

GitHub コネクタは操作により所有者として動き、Git の push はホストのログインを使用する。同じ OS ユーザーから読める鍵や管理者の GitHub CLI 認証は、Bot ごとの SOUL.md では分離できない。個人の管理者コネクタに接続した Mac ではチャット試験までとし、以下の分離が整ったホストで書き込みを有効にする。[Orca の権限仕様](https://orca.dev/docs/bots/security)

| 担当 | refill-ai 限定の GitHub App トークンに与えるリポジトリ権限 |
| --- | --- |
| 設計 | Issues の読み書き。仕様・コードを参照する場合のみ Contents の読み取り |
| 実装 | Issues・Contents・Pull requests の読み書き、Actions・Checks の読み取り |
| QA | Issues の読み書き（PR の通常コメントを含む）、Actions・Contents・Pull requests の読み取り |

各ロールの OS アカウントまたは同等に隔離された実行環境を使い、個人の Git 認証・Orca コネクタ・クラウド管理者の認証・他ロールのトークンにアクセスできないようにする。GitHub App のインストール対象はこの1リポジトリに限定する。署名鍵は Bot 外に置き、ロールに必要な権限だけを指定して短命トークンを発行する。Bot はオーナーからの要求のみ受ける。QA 用の LINE シークレットは QA の検証プロセスだけに渡す。[GitHub App の登録](https://github.com/settings/apps/new) ・ [インストールトークンの仕様](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

main の更新を人間に限定するには、main を対象とする Ruleset で Restrict updates を使い、人間だけが持つ Repository admin ロールに For pull requests only を設定する。Bot を管理者や例外には追加しない。別の Ruleset に共通の PR・force-push 制限を置き、承認方法を決めてから有効にする。開発者が1人でも、別の権限主体が作ったリリース PR は開発者がレビューできる。開発者自身が作る PR に独立した1承認を必須とする場合は別の人間のレビュアーを用意する。コードオーナー承認を使う場合は main 上で対象全体と CODEOWNERS 自身を人間オーナーに割り当てる。[リポジトリの Rulesets](https://github.com/yuto90/refill-ai/settings/rules) ・ [GitHub の制限と例外](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)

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
