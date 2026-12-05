# RustyRecaller Specification

## Purpose

RustyRecaller helps software developers and IT operators review their work across devices. It collects app usage intervals, files opened in an IDE, and Git change summaries. The history screen shows matching event counts and app usage time. Users can search history on registered devices and generate AI summaries for a selected date range to resume work, prepare daily reports, or hand off tasks.

The MVP targets Windows first. macOS support and Linux collection are planned separately. The SaaS and open-source self-hosted editions share the desktop application and sync API. Acceptance tests on Windows hardware and production deployment and recovery tests are performed separately.

## MVP user workflow

1. Select a server, sign in on a Windows device, and register the device. Configure which sources and activities to collect.
2. The desktop app starts the collector and adds captured events to local history. Unsent events can sync once connectivity returns.
3. Register another Windows device, download encrypted history, and decrypt it on that device. Filter history by date range and search terms, review the matching count, and delete matching events in bulk.
4. Select the date range to summarize, review the destination and input, and generate the summary. The result shows the number of referenced events for each item.

## Collection and display

| Source | MVP fields and collection rules |
| --- | --- |
| Windows foreground window | App name and usage interval. Each device can collect window titles for allowlisted apps only (default), for all apps, or turn title collection off. When enabled, title changes within the same window are recorded. Measurement pauses while the screen is locked or the user is AFK. |
| VS Code | The active file's relative path and the time the user switched to it in enabled workspaces. File contents are excluded from collection. |
| Git | Detect Git roots from local VS Code workspace folders where tracking is permitted. Git collection is enabled by default and can be turned off in device settings. Record branch switches, commit times, changed files, and added and deleted line counts for tracked repositories. Patch contents are outside the MVP collection scope. |

The history screen displays counts instead of a list of individual events. Users can combine search terms with an inclusive date range in the device's time zone. Either date boundary can be omitted. Usage totals include only the portion of each interval inside the selected range. Bulk deletion removes each matching interval in full and applies to the set captured when the confirmation opened. App usage time is calculated from recorded usage intervals. Search and filtering run on the device.

On macOS, app switching and window-title collection are handled separately. When title access is unavailable, the collector uses the available app information. Linux shell integration is limited to the names, durations, and exit codes of allowed commands. It excludes arguments, environment variables, and standard input and output, and skips executions that cannot be identified safely. Shared headless collector logic targets Windows, Linux, and macOS, with platform support defined per source.

The AFK threshold is configurable in minutes and defaults to five minutes in the MVP. If neither mouse nor keyboard input occurs for that period, mark the user as AFK and close the foreground window interval. Start a new interval when input resumes and the screen is unlocked. Input contents and key sequences are excluded from collection.

### Start and stop collection

The user starts collection the first time. Collection continues in the system tray after the window closes. The tray shows collection status and provides controls to pause collection or quit the app. Pausing, quitting, locking the screen, or signing out stops collection and closes any open usage interval. Launch at Windows sign-in is available in settings.

## Device registration, encryption, and sync

- Authentication uses a user-chosen handle, a Secret Key, and a password. Handles are unique per account and consist of one to 32 lowercase ASCII letters, digits, or underscores (`^[a-z0-9_]{1,32}$`). Passkeys, OTPs, and other two-factor authentication methods are outside the MVP scope.
- At initial registration, the client generates the Secret Key using a cryptographically secure random source and saves it in the device credential store. Users must keep a copy safe and enter their handle, Secret Key, and password on a new device. The Secret Key itself stays off the server and cannot be changed or reissued after creation. Operators cannot decrypt or recover user history.
- Authentication uses `@serenity-kit/opaque`. The device uses the Secret Key as the HMAC-SHA-256 key and processes a purpose identifier and the password to obtain the OPAQUE input. It derives the AES-256-GCM wrapping key from the OPAQUE export key using HKDF-SHA-256. The server stores the OPAQUE registration record and encrypted history key.
- Devices encrypt events before syncing. Event bodies include titles, file names, repository information, and event times. The server retains encrypted events and operational metadata such as accounts, devices, and sync cursors. The service can observe request timing and transfer sizes.
- The sync API authorizes users and devices. Retries must avoid duplicate event registration. Encrypted batch storage and cursor updates commit in the same PostgreSQL transaction.
- The desktop app stores history in SQLite. Search indexes and summaries saved to history follow the same encryption boundary as history.
- Users can configure the sync API URL in the desktop app. Self-hosted sign-in, device registration, and sync operate within the self-hosted environment.

### Unlock history and sign out

After initial registration, the app can open history when launched as the same Windows user using a key protected by the OS credential store. Signing in again requires the handle, password, and Secret Key.

Before sign-out, warn users that unsynced records will be lost from this device. When signing out, stop collection and sync, allow in-flight operations to finish, and delete the local encrypted history database, related files, search indexes, saved summaries, and upload queue. Discard in-memory keys and remove saved keys, the Secret Key, and sync credentials from the device. If deletion fails, report the failure and allow a retry. After signing in again, users can retrieve synced history that the server still retains.

## Event format and sync API

Devices normalize events to JSON. Common fields are `schemaVersion`, `eventId`, `type`, `occurredAt`, and a type-specific `payload`. New events include the source `deviceId` in the encrypted body. For intervals, `occurredAt` is the start time and the body also holds the end time. A VS Code event has the following structure.

```json
{
  "schemaVersion": 1,
  "eventId": "3d65898b-fe05-473c-b74d-3d1314d5ef5d",
  "type": "ide.file_activated",
  "deviceId": "200a7ee7-6175-4244-819c-847c02f3ac08",
  "occurredAt": "2026-12-05T08:00:00.000Z",
  "payload": { "relativePath": "src/main.rs" }
}
```

`schemaVersion` identifies how to read the decrypted event. Add optional fields within the existing version and increment the version when field semantics or required structure changes. Clients read supported older versions and retain unsupported events as ciphertext while continuing to sync the page. The HTTP API's `/v1` version tracks the protocol contract separately.

Event times are recorded in UTC. Device clock skew can affect display order. Sync uses the server's change order for each account so it can retrieve late uploads of older events from offline devices. Server change order must be consistent with commit order so an earlier change cannot commit behind a cursor that has advanced past it.

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/sync/changes` | Upload additions and deletions in a batch. Additions carry the device-generated event ID and ciphertext. Deletions carry the target event ID. |
| `GET /v1/sync/changes?cursor=…&limit=…` | Return changes in order after the cursor, with `changes`, `nextCursor`, and `hasMore` in the response. Omit the cursor on the first request. |

- Commit the entire upload batch atomically. The provisional MVP limits are 200 operations and a 1 MiB request body. Clients split batches that would exceed either limit and remove queued operations only after successful acknowledgment.
- Cursors are opaque, server-issued strings bound to an account. Clients commit page application and cursor storage together locally.
- Retries reuse the operation ID and ciphertext. The server deduplicates by account and operation ID, returns the original result for an identical retry, and returns `409 Conflict` for different content under the same ID. Event updates require a separate contract if introduced.
- Deletion removes the ciphertext and distributes a deletion marker for the target ID. The MVP retains markers so retries cannot reintroduce deleted events. Any future compaction design must cover invalidating old cursors, requiring a full resync, and preventing queued uploads from restoring deleted events.

## History retention

The provisional SaaS retention period for synced history is three years and will be reviewed after launch. Self-hosted retention defaults to indefinite and can be configured through an environment variable. `HISTORY_RETENTION_DAYS=1095` sets a retention period in days, and `HISTORY_RETENTION_DAYS=0` sets indefinite retention. The period starts at the server's first receipt of the event. Expiration removes ciphertext from the sync store and preserves history already downloaded to devices. Explicit user deletion propagates to syncing devices. The sync protocol distinguishes expiration from user deletion.

### Account deletion

Provide account deletion before launch. Require reauthentication, then revoke sync credentials for all devices and delete active server data. The deletion screen explains copies remaining on devices and how backups are retained and erased. If the operator sets the API's `BACKUP_RETENTION_DAYS` to the actual backup retention period, display that duration.

### Backup scope

A new device can retrieve history still held by the sync server. If a device is lost, sync cannot recover local-only history or unsynced events. Users manage their own backup copy of the Secret Key. Restoring the database cannot reissue it.

In-app backup and restore are outside the MVP scope. SaaS operations use managed PostgreSQL backups to handle database failure or accidental changes. Backups cover encrypted history, encrypted history keys, accounts, and sync state. Self-hosted operators arrange backups as needed. Before public SaaS launch, define backup retention, restore procedures, and how to prevent restored data from redistributing deleted records. Verify restoration before launch.

## AI summaries

The device decrypts and aggregates history for the selected period. The user previews the outgoing data before generating a summary. The client maps references between inputs and results so the summary can cite source events. The initial input uses 30-minute buckets and switches to daily or seven-day buckets if the input exceeds the budget. Window titles and file paths are excluded by default. If the user allows it, AI can request a finer breakdown of a selected aggregate up to twice. Each lookup result is limited to 8 KiB. Lookup runs on the device, and the sync server processes only the aggregates the device sends.

| Route | Specification |
| --- | --- |
| SaaS built-in AI | Use the operator-selected model through an inference endpoint separate from sync. The proxy and model provider handle plaintext only when the device sends confirmed summary input. |
| BYOK | The device sends requests directly to the API specified by the customer. The API key is stored in the device credential store. This option is available for both SaaS and self-hosting. |
| Local model | Optional configuration for deployments including self-hosting. Run inference on the same device to keep summary input on that device. |

### Plaintext processing and retention for SaaS built-in AI

1. Decrypt and aggregate only the period and items selected by the user. The preview lets users exclude individual items and shows the provider and a link to its retention terms.
2. Send input to the proxy over TLS only when the user runs the summary. The proxy has no route to retrieve summary input from the sync server, and there is no background upload of history for summaries. The Secret Key and history key stay on the device.
3. The proxy handles plaintext only during request processing, forwards the input to the provider, and returns the result to the device. RustyRecaller does not store summary inputs or outputs in databases, caches, persistent queues, logs, or monitoring traces. Summaries the user chooses to save are encrypted on the device and stored in its SQLite database. Saved summaries remain local and are deleted with local history on sign-out.
4. The model provider may retain inputs and outputs for a period that depends on its terms, API endpoint, contract, and settings. Disclose the applicable provider terms. The built-in provider uses the OpenAI Chat Completions API with `store: false`. The preview states that the default retention period for abuse monitoring logs is up to 30 days, subject to exceptions and project settings. Verify the terms for the production project before launch. [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data)

## Repository layout

| Path | Responsibility |
| --- | --- |
| `desktop-app/` | Tauri 2, Rust, React, TypeScript, and Vite. History aggregation, settings, summaries, collector startup, key management, local storage, and sync. |
| `agent/` | Headless Rust collector. Handles IDE, Git, and platform-specific sources and forwards events that comply with collection policy to the desktop app. |
| `core/` | Shared Rust library for event types, validation, collection policy, and other logic shared by the desktop app and collector. |
| `sync-api/` | Hono and TypeScript. Shares authorization, encrypted event sync, and PostgreSQL migrations across Cloudflare Workers and Node.js entry points. |
| `extensions/vscode/` | TypeScript VS Code extension that forwards IDE events to the local collector. |
| `data/` | Optional host-mounted data for Compose. Excluded from version control. |

The root npm workspace contains `sync-api/`, `desktop-app/`, and `extensions/vscode/`. The Cargo workspace contains `desktop-app/src-tauri/`, `agent/`, and `core/`. The desktop app bundles a Tauri sidecar for the target OS and architecture and starts it from Rust. In the MVP, the processes communicate over standard input and output. The desktop app handles persistence and sync. Device registration, encryption, and sync for an agent running without the desktop app are future scope.

## Distribution and development

- SaaS runs Hono on Cloudflare Workers and connects to external managed PostgreSQL through Hyperdrive.
- Open-source self-hosting runs the same Hono application on Node.js and connects directly to PostgreSQL using `DATABASE_URL`.
- The distribution `compose.yaml` runs on its own and defines the API, PostgreSQL, and available AI services. Project services use versioned GHCR images, and PostgreSQL uses the official image. Resource-intensive local inference is available through an optional profile. Sync works without AI.
- The development `compose.dev.yaml` references the shared service definitions, runs independently, and builds project services from local source. PostgreSQL uses a named volume by default, with separate Compose project names for development and distribution.

## MVP acceptance criteria

- Windows collection captures app switches, allowed title changes, VS Code file switches, and Git change summaries, and reflects them in history aggregation and summary previews. Event data excludes file and patch contents.
- Two Windows devices can sync events, and a newly enrolled device can decrypt and search history. Offline records sync on reconnection. Resending the same batch produces no duplicate display.
- Event bodies stored by the sync API are encrypted, and unauthorized devices cannot retrieve the target history.
- Users can review summary input for a selected period before sending it. Summary results display counts of referenced events.
- The same sync integration test passes on Workers and self-hosted deployments. Self-hosted enrollment and sync operate independently of RustyRecaller SaaS.
- After sign-out completes, the device has no remaining local history, derived data, upload queue, keys, or sync credentials. Signing in again can retrieve synced history that the server still holds.

The first integration check generates a key, encrypts and syncs one event on device A, then verifies that device B can sign in and decrypt it.

## Additional MVP decisions

| Topic | Decision |
| --- | --- |
| Authentication and password changes | Use OPAQUE on the Windows client, Workers, and Node.js. A password change requires the current password and Secret Key, and rewraps the same history key with a key derived from the new password. Update credentials and the rewrapped key together. |
| Device revocation | Settings allow users to revoke sync credentials per device. The sync API rejects revoked credentials. History already downloaded to a device is outside remote erasure scope. History-key rotation is a separate design item. |
| Sync conflicts and deletion | Identical retries return the original result. Reusing an operation ID with different content returns `409 Conflict`. The MVP retains deletion markers and rejects re-additions for deleted IDs. Compaction and old cursor invalidation are future design work. |
| Collection and AFK defaults | The provisional AFK threshold is five minutes. Collect foreground app names and usage intervals by default, with title collection controlled by device settings. IDE and Git tracking follows VS Code workspace permissions. On Windows, the IDE connects to the collector through a named pipe restricted to the current user. The VS Code extension sends newline-delimited JSON with its source UUID, allowed local workspace folders, and an optional relative file path. |
| AI providers and self-hosting | Begin with one SaaS provider and verify the retention policy that applies to the selected API and contract. Start self-hosted summaries with BYOK and add local inference as an optional Compose profile. |
