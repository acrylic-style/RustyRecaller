# 同期 API の起動

セルフホストの同期には RustyRecaller SaaS のアカウントは不要です。

## Docker Compose で試す

リポジトリのルートで、新規セットアップなら次を実行します。DB パスワード、カーソル用の秘密、OPAQUE のサーバー設定を生成し、`.env` に書き込みます。

```sh
npm ci
npm run env:init
```

既に `.env` がある場合、このコマンドは上書きしません。不足分は [.env.example](../.env.example) の生成コマンドで補ってください。既存 DB のパスワードと OPAQUE のサーバー設定は引き継ぎます。Compose 内の `DATABASE_URL` は `POSTGRES_PASSWORD` から構成されます。

`SYNC_API_IMAGE` は公開済みリリースの GHCR パスとタグを指定します。例は `ghcr.io/acrylic-style/rustyrecaller-sync-api:0.1.0` です。

```sh
docker compose up -d --wait
curl -fsS http://localhost:3000/health
```

ローカルのソースからビルドする場合は次のコマンドを使います。開発用は別のボリュームを作り、API は既定で localhost の 3001 番ポートで待機します。

```sh
docker compose --env-file .env -f compose.dev.yaml up --build -d --wait
curl -fsS http://localhost:3001/health
```

接続先を同じマシンで試す場合は `http://localhost:3000` または `http://localhost:3001` をデスクトップのログイン画面に入力します。別の端末から使うときは、運用者が TLS を終端するリバースプロキシを用意し、その HTTPS URL を設定します。

初回起動時に DB マイグレーションが適用されます。`OPAQUE_SERVER_SETUP` と `CURSOR_SECRET` は永続的な秘密として保持してください。`HISTORY_RETENTION_DAYS=0` は無期限、`HISTORY_RETENTION_DAYS=1095` は受信後1095日です。

## 任意のローカル推論

```sh
docker compose --profile ai up -d --wait
docker compose exec ollama ollama pull qwen2.5:3b
```

同じマシンのデスクトップで「On-device model」を選び、API ベース URL に `http://localhost:11434/v1`、モデル欄に `qwen2.5:3b` を指定します。

## Cloudflare Workers

### Compose の PostgreSQL を Hyperdrive に接続する

DB ホスト名（例 `db.example.com`）を SAN に含む証明書を発行し、リポジトリ直下の
`data/postgres-tls/` に証明書チェーンを `server.crt`、パスフレーズなしの秘密鍵を
`server.key` として置きます。別ディレクトリを使う場合は
`POSTGRES_TLS_DIR` にホスト側の絶対パスを設定します。

```sh
docker compose -f compose.yaml -f compose.tls.yaml up -d --wait db
```

同じ Compose で同期 API も運用している場合は、起動時に両方のファイルを指定して
`up -d --wait db api` を実行します。既存の DB データディレクトリを使います。
TLS 用の接続ルールは DB の既存の `pg_hba.conf` に代わって適用され、TCP 接続には
TLS と SCRAM パスワード認証が必要です。証明書を置き換えた後は DB を再起動すると反映されます。

Hyperdrive では証明書と同じホスト名を指定します。公開 CA の証明書は既定の
`require`、プライベート CA の場合は CA 証明書を登録して `verify-full` を使います。
公開接続を使う場合は TCP 5432 の到達性を確認し、ファイアウォールで
[Cloudflare の Hyperdrive 接続元](https://developers.cloudflare.com/hyperdrive/configuration/firewall-and-networking/) に絞ります。

外部 PostgreSQL を用意し、同期・端末失効が即時に反映されるようクエリキャッシュを無効にした Hyperdrive を作ります。`sync-api/wrangler.jsonc` のバインディング ID を実際の ID に置き換えます。

```sh
npm ci
export DATABASE_URL='postgres://user:password@database.example.com:5432/rustyrecaller?sslmode=require'
npm run migrate -w sync-api
npm run worker:build -w sync-api
```

運用環境では `CURSOR_SECRET` と `OPAQUE_SERVER_SETUP` を Worker の secrets に登録します。標準 AI を有効にする場合は `OPENAI_API_KEY` を secret に、`AI_MODEL` を環境変数に設定します。保持日数は `HISTORY_RETENTION_DAYS` で変更でき、既定値は1095です。

ローカル開発では、`sync-api/.dev.vars` に開発用の秘密を置き、`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` にローカルの DB 接続文字列を設定して `npm run worker:dev -w sync-api` を実行します。Wrangler がローカルの PostgreSQL に直接接続します。

### 同期の結合検証

テスト専用の DB に接続した API を起動して、次を実行します。テスト用アカウントを作成し、暗号化同期と削除・端末失効を検証した後にアカウントを削除します。Node.js と Wrangler の両方に同じコマンドを使えます。

```sh
SYNC_TEST_URL=http://127.0.0.1:3001 npm run verify:sync -w sync-api
```

## SaaS のバックアップと復元

SaaS の初期運用案は、マネージド PostgreSQL の暗号化されたバックアップと WAL を7日保持する構成です。実際に DB 提供元で設定した日数を API の `BACKUP_RETENTION_DAYS` に設定します。たとえば7日なら `BACKUP_RETENTION_DAYS=7` とすると、アカウント削除画面に表示されます。この環境変数は DB のバックアップを設定・削除しません。同期の DB には Secret Key や AI の入出力を保存しません。

復旧時は同期 API と期限切れ処理を止め、バックアップを公開経路から隔離した DB に復元します。すべての成功応答済みの削除・失効を含む復旧点まで WAL を適用します。元の DB またはそこまで追従したレプリカが読み取り可能であれば、書き込み停止後にマニフェストを採取し、復元先を検査します。

```sh
DATABASE_URL="$AUTHORITATIVE_DATABASE_URL" node sync-api/scripts/verify-restore.mjs capture /secure/restore-manifest.json
DATABASE_URL="$ISOLATED_RESTORE_DATABASE_URL" node sync-api/scripts/verify-restore.mjs check /secure/restore-manifest.json
```

マニフェストにはアカウント・端末・イベントの ID が含まれるため、バックアップと同じアクセス制御で保管します。検査は削除済みアカウント、失効済み端末、削除マーカーと同期カーソルの巻き戻りを検出し、認証情報・有効な暗号文・同期操作を含む凍結時点の指紋も比較します。復元先で API やジョブを起動する前に実行してください。現在のマニフェストが取れない場合は、提供元の WAL 到達点で削除・失効を含むことを確認できるまで、復元先への同期を再開しません。実際の復元と切替は、DB 提供元を決めた後に公開前の演習で確認します。

## 標準 AI のデータ保持

標準 AI は OpenAI の `/v1/chat/completions` に `store: false` を指定して送信します。不正利用監視ログの既定保持期間は最大30日で、例外やプロジェクト単位のデータ設定が適用されます。公開前に本番キーが属するプロジェクトの設定と契約を確認し、追加の保持条件がある場合は送信プレビューの表示に反映します。[OpenAI API のデータ管理](https://developers.openai.com/api/docs/guides/your-data)

## AI 要約のエラー調査

開発用 Compose では次のコマンドで API のログを確認します。

```sh
docker compose --env-file .env -f compose.dev.yaml logs -f api
```

標準 AI が 502 を返した場合は、画面に表示された Request ID と同じ `requestId` の `ai_summary_failed` を探します。`reason` で上流 HTTP エラー、接続失敗、タイムアウト、応答形式や参照の検証失敗を区別できます。取得できた場合は上流のステータス、リクエスト ID、既知のエラーコード（`upstreamErrorCode`）も出力します。Workers では Wrangler のライブテールで確認できます。要約本文、認証情報、上流エラー本文はアプリのログに出力しません。BYOK と端末内モデルはデスクトップから提供元に直接接続します。
