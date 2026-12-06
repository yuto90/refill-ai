#!/usr/bin/env bash
set -euo pipefail

# 3体Botオーケストレーション用の状態遷移ラベルを冪等に作成する
# 事前に `gh auth login` 済みであること。

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: gh (GitHub CLI) is not installed." >&2
  exit 1
fi

declare -a LABELS=(
  "status:ready-for-dev|0E8A16|設計完了・実装Bot着手待ち"
  "status:in-progress|FBCA04|実装Botがworktreeで実装中"
  "status:in-staging|1D76DB|ステージング反映済み・動作検証Bot検証待ち"
  "status:qa-failed|D93F0B|動作検証NG・実装Botへ差し戻し"
  "status:ready-for-prod|5319E7|動作検証PASS・開発者の本番マージ承認待ち"
  "status:needs-human|B60205|差し戻し上限超過または判断不能・開発者対応待ち"
)

for entry in "${LABELS[@]}"; do
  IFS='|' read -r name color desc <<< "$entry"
  echo "Upserting label: ${name}"
  gh label create "$name" --repo yuto90/refill-ai --color "$color" --description "$desc" --force
done

echo "Done: all orchestration labels are up to date."
