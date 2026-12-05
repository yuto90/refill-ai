# refill-ai

## staging の Cloud Run 公開設定

staging サービスには `allUsers` に対する `roles/run.invoker` をサービス単位で設定します。この設定はリビジョンを更新しても引き継がれます。サービス自体を削除して作り直す場合は、初期設定として同じロールを再付与してください。

通常のデプロイではサービスの IAM ポリシーを更新しません。GitHub Actions はデプロイ後にサービス URL を取得し、認証なしの `GET /health` が HTTP 200 と `{"status":"ok"}` を返すことを確認します。
