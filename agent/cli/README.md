# Linux shell collection CLI

## Standalone binary

To build a standalone executable, run `npm ci` and `npm run recall:build` on Linux with Node.js 26 or later. The output is written to `dist/`. The **Linux CLI build** GitHub Actions workflow builds x64 and arm64 artifacts.

The target machine needs a glibc-based Linux distribution and Bash. Node.js and npm are unnecessary on that machine. Make the downloaded file executable with `chmod +x`, then run it directly. For example, run `./rusty-recaller-linux-x64 login https://recall.example.com my_handle git`. In the source-based examples below, replace `npm run recall --` with the binary path when using the standalone build.

The CLI records commands on a headless Linux host registered as a device on an existing account. Allocate an interactive terminal when connecting over SSH. To run from source, use Node.js 24, Bash, and npm from the repository root.

```sh
npm ci
npm run recall -- login https://recall.example.com my_handle git make
npm run recall -- run git status
npm run recall -- run make check
npm run recall -- sync
```

Arguments after the handle in `login` are the command allowlist. At login, enter the account password, Secret Key, and a dedicated vault passphrase in the terminal. Subsequent standalone `run` and `sync` invocations use the vault passphrase to unlock the device credentials.

The CLI records the name, start time, duration, and exit code of external commands explicitly launched through `run`. Arguments, environment variables, and standard input and output are excluded from collection. The command's streams remain connected to the invoking terminal. `run` queues an encrypted event and `sync` uploads the queue. After syncing, open the **Linux shell** lane in the desktop app on the same account.

State is stored in `${XDG_STATE_HOME:-$HOME/.local/state}/rustyrecaller`. Device tokens and history keys are encrypted with AES-256-GCM using a key derived with salted scrypt. Command events are encrypted with the history key before storage and removed from the queue after successful upload. The account password, Secret Key, and vault passphrase are never stored.

## Collect across SSH connections with systemd

Place the binary at `~/.local/bin/rusty-recaller` and add that directory to `PATH`. Install the user service and enable linger so collection can continue after the last SSH connection closes.

```sh
rusty-recaller install-service
loginctl enable-linger "$(id -un)"
```

Load the hooks in your shell startup file so they can detect the collector socket as soon as it becomes available. For Bash, load bash-preexec first.

```sh
eval "$(rusty-recaller hooks zsh)" # In .zshrc
# In .bashrc, use hooks bash.
```

From the next interactive shell, SSH connections under the same Linux user share collection. `activate` starts the service and unlocks the vault, and `lock` stops the service. After a reboot or service stop, the vault remains locked until the next activation.

The service automatically uploads encrypted events on unlock and about once a minute afterward. Failed uploads stay in the queue for the next attempt. Run `sync` for an immediate upload.

```sh
rusty-recaller activate --all
rusty-recaller sync
rusty-recaller lock
```

Omit `--all` to use the allowlist. If you set a custom `XDG_STATE_HOME`, configure the same value for the user service. To remove the integration, run `rusty-recaller uninstall-service` and remove the hook-loading line from your shell startup file. The vault, event queue, history archive, and linger setting are retained.

## Collect within a Bash or zsh session

Put the binary on `PATH` as `rusty-recaller`. For Bash 5 or later, set up [bash-preexec](https://github.com/rcaloras/bash-preexec) and add the following after the line that loads it in `~/.bashrc`.

```bash
if [ -n "$RUSTY_RECALLER_SOCKET" ]; then
  eval "$(rusty-recaller hooks bash)"
fi
```

For zsh, add the following to `~/.zshrc`.

```zsh
if [ -n "$RUSTY_RECALLER_SOCKET" ]; then
  eval "$(rusty-recaller hooks zsh)"
fi
```

```sh
rusty-recaller login https://recall.example.com my_handle
rusty-recaller session bash --all
git status
rusty-recaller sync
exit
```

An existing login works as-is. For zsh, use `session zsh --all`. Without `--all`, the allowlist supplied at login applies. Commands outside the allowlist still execute normally. Even in `--all` mode, collection is limited to simple interactive commands that can be identified safely. Pipelines, redirections, compound syntax, lines containing quotes, and background jobs are skipped. For aliases, the collector records the name as typed.

Enter the vault passphrase once at the start of `session`. Running `sync` in that session needs no further input. Starting a new session after exiting requires unlocking the vault again. The shell passes only the command name, timing information, and exit code to the collector.

### Disable and uninstall

1. If there are queued events you want to upload, run `rusty-recaller sync`, then run `exit` to end the collection session.
2. Remove the conditional block you added to `~/.bashrc` or `~/.zshrc`. If you installed bash-preexec solely for RustyRecaller, you can remove its loading line too.
3. Remove the binary from `PATH`. To unregister the device, revoke the Linux device from the desktop app's device settings.
4. If you no longer need the local data, remove `shell-session`, `shell-queue`, and `shell-history` from the state directory. This also removes unsynced events.

### Local MCP for AI clients

Start and unlock the user service with `rusty-recaller activate` (or
`rusty-recaller activate --all`). Run `rusty-recaller enable-mcp` in your
terminal, read the sharing notice, and type `ENABLE`. The AI client must run
as the same Linux user. It may forward tool results to an external AI provider.
For clients that use an `mcpServers` configuration, use the absolute path to
your binary:

```json
{
  "mcpServers": {
    "rusty-recaller": {
      "command": "/home/your-user/.local/bin/rusty-recaller",
      "args": ["mcp"]
    }
  }
}
```

Both read-only tools take `fromMs` (inclusive) and `toMs` (exclusive) in Unix
milliseconds. `search_history` accepts an optional command name substring
(`query`) and a limit up to 100. `summarize_activity` returns counts by
command name (up to 100 names). Data is limited to commands recorded on this
Linux device. Run `rusty-recaller disable-mcp` to revoke access. Stopping
the service or locking it also clears approval.

After a successful upload, the CLI moves the encrypted event to
`$XDG_STATE_HOME/rustyrecaller/shell-history` (default state directory
`~/.local/state`). MCP can search both that local archive and the pending
queue. Previously uploaded events are not backfilled. The local archive is
independent of server-side history deletion and has no automatic expiration.

Use `rusty-recaller enable-mcp --include-synced` to also approve
`search_git_history`. This tool reads encrypted history from the sync API
and decrypts it in the local service. It searches Git and IDE events from
all syncing devices by repository, branch, or recorded file path. Commit
results include up to 20 recorded paths per commit. The sync API must be
reachable. The regular `search_history` and `summarize_activity` tools
continue to use this device's local command history.
