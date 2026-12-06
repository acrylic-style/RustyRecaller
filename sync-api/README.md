# Running the sync API

Self-hosted sync does not require a RustyRecaller SaaS account.

## Try it with Docker Compose

For a new installation, run these commands from the repository root. They generate the database password, cursor secret, and OPAQUE server setup and write them to `.env`.

```sh
npm ci
npm run env:init
```

If `.env` already exists, initialization leaves it intact. Use the generation commands in [.env.example](../.env.example) to fill in missing values. Keep the password and OPAQUE server setup for an existing database. Compose constructs `DATABASE_URL` from `POSTGRES_PASSWORD`.

Set `SYNC_API_IMAGE` to a published GHCR image and tag, such as `ghcr.io/acrylic-style/rustyrecaller-sync-api:0.1.0`.

```sh
docker compose up -d --wait
curl -fsS http://localhost:3000/health
```

To build from local source, run the following commands. The development stack uses separate storage, and the API is available at localhost port 3001 by default.

```sh
docker compose --env-file .env -f compose.dev.yaml up --build -d --wait
curl -fsS http://localhost:3001/health
```

On the same machine, enter `http://localhost:3000` or `http://localhost:3001` on the desktop sign-in screen. For access from another device, configure a reverse proxy to terminate TLS and use its HTTPS URL.

Database migrations run on first startup. Preserve `OPAQUE_SERVER_SETUP` and `CURSOR_SECRET` as persistent secrets. `HISTORY_RETENTION_DAYS=0` means indefinite retention, and `HISTORY_RETENTION_DAYS=1095` means retention for 1,095 days after receipt.

## Optional local inference

```sh
docker compose --profile ai up -d --wait
docker compose exec ollama ollama pull qwen2.5:3b
```

On the desktop app on the same machine, select **On-device model**, enter `http://localhost:11434/v1` as the API base URL, and set the model to `qwen2.5:3b`.

## Cloudflare Workers

### Connect Compose PostgreSQL to Hyperdrive

Issue a certificate that includes the database hostname (for example, `db.example.com`) in its SAN. In `data/postgres-tls/` at the repository root, save the certificate chain as `server.crt` and the private key without a passphrase as `server.key`. To use another directory, set `POSTGRES_TLS_DIR` to its absolute path on the host.

```sh
docker compose -f compose.yaml -f compose.tls.yaml up -d --wait db
```

If the same Compose stack also runs the sync API, specify both files and run `up -d --wait db api`. This uses the existing database data directory. The TLS connection rules replace the database's existing `pg_hba.conf` rules and require TLS and SCRAM password authentication for TCP connections. Restart the database after replacing the certificate.

Configure Hyperdrive with the same hostname as the certificate. For a public CA certificate, use the default `require` mode. For a private CA certificate, register the CA certificate and use `verify-full`. If you use a public connection, verify TCP port 5432 is reachable and restrict firewall access to [Cloudflare Hyperdrive source addresses](https://developers.cloudflare.com/hyperdrive/configuration/firewall-and-networking/).

Provision external PostgreSQL and create a Hyperdrive configuration with query caching disabled so sync and device revocation take effect immediately. Replace the binding ID in `sync-api/wrangler.jsonc` with the actual ID.

```sh
npm ci
export DATABASE_URL='postgres://user:password@database.example.com:5432/rustyrecaller?sslmode=require'
npm run migrate -w sync-api
npm run worker:build -w sync-api
```

In production, register `CURSOR_SECRET` and `OPAQUE_SERVER_SETUP` as Worker secrets. For the built-in AI provider, set `OPENAI_API_KEY` as a secret and `AI_MODEL` as an environment variable. Set `HISTORY_RETENTION_DAYS` to override the default retention of 1,095 days.

For local development, put development secrets in `sync-api/.dev.vars`. Set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` to the local database connection string and run `npm run worker:dev -w sync-api`. Wrangler connects directly to local PostgreSQL.

### Sync integration test

Start the API against a dedicated test database and run the following command. The test creates an account, verifies encrypted sync, event deletion, and device revocation, then deletes the account. Use the same command for Node.js and Wrangler.

```sh
SYNC_TEST_URL=http://127.0.0.1:3001 npm run verify:sync -w sync-api
```

## SaaS backup and restore

The initial SaaS operating plan is to retain encrypted backups and WAL for managed PostgreSQL for seven days. Set the API's `BACKUP_RETENTION_DAYS` to the actual retention configured with the database provider. For example, `BACKUP_RETENTION_DAYS=7` displays seven days on the account deletion screen. The variable only controls the displayed retention period. The sync database stores neither Secret Keys nor AI inputs or outputs.

During recovery, stop the sync API and expiration jobs and restore the backup to a database isolated from public access. Replay WAL through a recovery point that includes every deletion and revocation for which the API returned success. If the original database or a replica caught up to that point is readable, stop writes, capture a manifest, and check the restored database.

```sh
DATABASE_URL="$AUTHORITATIVE_DATABASE_URL" node sync-api/scripts/verify-restore.mjs capture /secure/restore-manifest.json
DATABASE_URL="$ISOLATED_RESTORE_DATABASE_URL" node sync-api/scripts/verify-restore.mjs check /secure/restore-manifest.json
```

The manifest contains account, device, and event IDs. Protect it with the same access controls as the backup. The check detects rollbacks involving deleted accounts, revoked devices, deletion markers, and sync cursors. It also compares fingerprints of credentials, active ciphertext, and sync operations at the frozen point. Run it before starting the API or jobs against the restored database. If a current manifest is unavailable, keep sync paused until the provider's WAL replay position confirms that the relevant deletions and revocations are present. Test recovery and cutover in a pre-launch drill after choosing the database provider.

## Data retention for the built-in AI provider

The built-in provider sends requests to OpenAI's `/v1/chat/completions` endpoint with `store: false`. The default retention period for abuse monitoring logs is up to 30 days, subject to exceptions and project-level data settings. Before launch, verify the settings and contract for the production API key's project and reflect any additional retention terms in the sending preview. [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data)

## Troubleshoot AI summary errors

For the development Compose stack, view the API logs with:

```sh
docker compose --env-file .env -f compose.dev.yaml logs -f api
```

If the built-in AI provider returns a 502, find the `ai_summary_failed` entry with the same `requestId` displayed in the UI. The `reason` distinguishes upstream HTTP errors, connection failures, timeouts, invalid response formats, and invalid references. When available, the log also includes the upstream status, request ID, and a recognized error code (`upstreamErrorCode`). For Workers, use Wrangler's live tail. Application logs exclude summary text, credentials, and upstream error bodies. BYOK and on-device models connect directly to the provider from the desktop app.

Device host names are encrypted on the client with the account history key.
The sync API stores only the encrypted device label. Apply the database
migrations before deploying an updated Worker. Older devices appear by ID
until an updated client publishes their label.

### Diagnosing a canceled sync

Match the client's request ID to `requestId` in Worker logs. A
`sync_request_started` entry is emitted before device authentication.
For uploads, `sync_upload_waiting_for_lock` marks the start of the database
transaction attempt, `sync_upload_lock_acquired` includes elapsed time to
acquire the account lock, and `sync_upload_committed` confirms the transaction
finished. The final `http_request` entry includes status and duration when a
response is generated. Upload diagnostics include a batch count rather than
event data. `http_request_failed` includes a recognized database or connection
error code when available.
