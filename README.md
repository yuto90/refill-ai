# refill-ai

## staging の Cloud Run 公開設定

staging サービスには `allUsers` に対する `roles/run.invoker` をサービス単位で設定します。この設定はリビジョンを更新しても引き継がれます。サービス自体を削除して作り直す場合は、初期設定として同じロールを再付与してください。

通常のデプロイではサービスの IAM ポリシーを更新しません。GitHub Actions はデプロイ後にサービス URL を取得し、認証なしの `GET /health` が HTTP 200 と `{"status":"ok"}` を返すことを確認します。

## LINE Webhook

テストチャネルの受信 URL は `POST /webhook/line` です。Cloud Run ではチャネルシークレットを Secret Manager から環境変数 `LINE_CHANNEL_SECRET` として渡します。初期版は署名を検証して受領を返します。署名が不正または欠落した場合は HTTP 401、シークレットが未設定の場合は HTTP 503 を返します。

ビルド済みのアプリを起動し、同じテスト用シークレットを設定したシェルで `node scripts/verify-staging-webhook.mjs http://127.0.0.1:8080` を実行すると、署名の正常系と拒否応答を確認できます。GitHub Actions は実行ごとに生成した鍵でこの検証を行います。

テストチャネルを接続するときは、staging の Secret Manager の `line-channel-secret` に値を直接登録し、GitHub の staging Environment Variable `STAGING_LINE_SECRET_VERSION` にバージョン番号を設定します。次回のデプロイで Cloud Run がこのバージョンを参照します。ローテーション時も同じ手順で新しい番号を指定します。
