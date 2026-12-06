# Windows MVP verification

Install Rust, Node.js 24, Git, and the Tauri 2 prerequisites for Windows (MSVC and WebView2). Run the following commands from the repository root. Tauri builds and bundles the collector for the same target as the desktop application.

```powershell
npm ci
npm run build -w extensions/vscode
npm run tauri -w desktop-app -- dev
npm run tauri -w desktop-app -- build
```

To launch the development extension in VS Code, run `code --extensionDevelopmentPath="$PWD/extensions/vscode"`. Open a trusted workspace you want to track and run **RustyRecaller: Enable File and Git Tracking for This Workspace** from the Command Palette.

## Two-device acceptance test

1. Connect both devices to the same HTTPS sync server. Create an account and Secret Key on device A, then sign in on device B with the same handle, password, and Secret Key.
2. Select a window-title collection mode on A and start collection. Git repositories are discovered from local VS Code workspaces where tracking is enabled. Switch apps, change a title in the same window, switch files in VS Code, and switch a Git branch and make a commit. Verify that locking the screen, going AFK, or pausing collection from the tray closes the active interval.
3. Take A offline and record events. Reconnect A and sync on B. Search history on B and verify the matching count. Bulk-delete the matching events and verify that the count drops on both devices.
4. On B, select a date range for a summary, exclude some items from the preview, and submit it. Verify that the summary shows the number of referenced events.
5. Create an unsynced record on A and sign out. Verify that the warning appears. After sign-out, verify that the history database and related files are gone from `%LOCALAPPDATA%\dev.rustyrecaller.desktop\session` and that Windows Credential Manager no longer has the RustyRecaller session. Sign in again and retrieve the history still retained on the server.
6. Close the window and reopen it from the tray. Verify that quitting from the tray stops the collector. Enable launch at sign-in, sign in to Windows again, and verify that the app starts.

## Build a Windows installer with GitHub Actions

Run the **Windows MVP build** workflow manually from the repository's Actions tab. It builds a Windows x64 NSIS installer, verifies that the collector is bundled, and uploads the `rustyrecaller-windows-x64` artifact. Use the steps above to verify behavior on two devices.

## External AI clients (MCP)

Open **External AI (MCP)** in Desktop, select **Enable MCP**, review the data sharing notice,
then approve it. File paths and window titles are excluded unless you select the checkbox
on the consent screen. Tool results may be forwarded to the AI provider chosen in your client.

Configure an MCP client on the same machine with the displayed Streamable HTTP URL and
`Authorization: Bearer <token>` header. Keep the token private. Desktop generates a fresh
local URL and token for each activation. The server starts disabled after restarting Desktop
and closes when you disable MCP, sign out, or quit.

The server offers these read-only tools:

- `summarize_activity` counts matching events by type.
- `search_history` returns recent events, with an optional text query and a limit of up to 100.

Both tools take `fromMs` (inclusive) and `toMs` (exclusive) as UTC Unix timestamps in milliseconds.

## Local screenshots on Windows

Pause collection and open **Collection settings → Local screenshots**. Choose
**All apps** or choose **Allowlist only** and enter comma-separated executable
names such as `Code.exe`. Start collection again. The collector takes a screenshot of an eligible foreground
window when collection starts and then at most once per minute while you are
active. Windows that cannot render a capture are skipped.

Open a marker in the **Screenshots** timeline lane to preview the image.
A grouped marker opens its newest image. Use **Older screenshot** and
**Newer screenshot** to move within the selected dates. The **Local screenshots**
controls below the timeline manage deletion. Use the History date filters to choose a range, then delete the range, a single
screenshot, or all screenshots from that panel. The previews are generated on
demand. Screenshot deletion leaves the event history intact.

Images are reduced to a maximum long edge of 1,920 pixels and encoded as WebP
(WebView PNG fallback). The image and app name are encrypted before disk writes.
The capture time is used in the local filename. Screenshots stay on this device,
are excluded from sync and AI tools, and are removed on sign-out.

MCP history search supports repository names, branches, and commit IDs.
Select **Include opened and committed file paths and window titles** when
enabling MCP to also search and return recorded paths, including up to 20
paths per commit.
