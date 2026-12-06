import { spawn, spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access, link, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, hostname, constants } from 'node:os'
import { join } from 'node:path'
import { createConnection, createServer } from 'node:net'
import { mkdtemp } from 'node:fs/promises'
import { isSea } from 'node:sea'
import { historyQuery, serveStdio } from './mcp.mjs'
import { shellHooks } from './shell-hooks.mjs'
import { authClient } from '../../desktop-app/src/auth.ts'
import { decodeBytes, decryptEvent, encodeBytes, encryptDeviceLabel, encryptEvent, importHistoryKey } from '../../desktop-app/src/crypto.ts'
import { gitHistoryDetails } from '../../desktop-app/src/mcp-history.ts'
import { readSyncPages, uploadPendingChanges } from '../../desktop-app/src/sync.ts'

const root = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'rustyrecaller')
const queue = join(root, 'shell-queue')
const archive = join(root, 'shell-history')
const vault = join(root, 'shell-session')
const service = 'rusty-recaller.service'
const syncIntervalMs = 60_000
const serviceFile = `[Unit]
Description=RustyRecaller shell collection

[Service]
Type=simple
ExecStart=%h/.local/bin/rusty-recaller serve
RuntimeDirectory=rusty-recaller
RuntimeDirectoryMode=0700
UMask=0077
LimitCORE=0
`
const runtime = join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`, 'rusty-recaller')
const serviceSocket = join(runtime, 'control')
const magic = Buffer.from('RRS1')
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/
const entryPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/

function prompt(label) {
  // Bash restores terminal echo when read returns or is interrupted.
  const result = spawnSync('/bin/bash', ['-c',
    'printf "%s: " "$1" >/dev/tty; IFS= read -rs value </dev/tty; status=$?; printf "\\n" >/dev/tty; (( status == 0 )) && printf "%s" "$value"',
    'recall', label], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  if (result.status !== 0) throw new Error('An interactive terminal is required to enter credentials.')
  return result.stdout
}

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await stat(path)
  if (info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('RustyRecaller state directories must be owned by you and have mode 0700.')
  }
}

async function atomicWrite(path, data, exclusive = false) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  await writeFile(temporary, data, { mode: 0o600, flag: 'wx' })
  try {
    if (exclusive) await link(temporary, path)
    else await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

function derive(passphrase, salt) {
  return scryptSync(passphrase, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 })
}

async function saveSession(session, passphrase) {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = derive(passphrase, salt)
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(magic)
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(session), 'utf8'), cipher.final()])
    await atomicWrite(vault, Buffer.concat([magic, salt, iv, cipher.getAuthTag(), encrypted]), true)
  } finally {
    key.fill(0)
  }
}

async function loadSession(passphrase) {
  const data = await readFile(vault).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Run login before collecting or syncing.')
    throw error
  })
  if (data.length < 49 || !data.subarray(0, 4).equals(magic)) throw new Error('Invalid session file.')
  const key = derive(passphrase ?? prompt('Local vault passphrase'), data.subarray(4, 20))
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(20, 32))
    decipher.setAAD(magic)
    decipher.setAuthTag(data.subarray(32, 48))
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(48)), decipher.final()]).toString('utf8'))
  } catch {
    throw new Error('Unable to unlock the local vault. Check the passphrase.')
  } finally {
    key.fill(0)
  }
}

async function request(url, init) {
  const requestId = randomUUID()
  const headers = new Headers(init.headers)
  headers.set('X-Request-Id', requestId)
  const started = performance.now()
  const timeout = AbortSignal.timeout(20_000)
  const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout
  try {
    return await fetch(url, { ...init, headers, signal })
  } catch (error) {
    const reason = timeout.aborted ? 'API timed out waiting for response headers' : 'API request failed before response headers'
    const code = error.cause?.code
    const diagnostic = typeof code === 'string' && /^(?:E[A-Z0-9_]{2,40}|UND_ERR_[A-Z0-9_]{2,40})$/.test(code) ? ` · ${code}` : ''
    throw new Error(`${reason}${diagnostic} (${init.method ?? 'GET'}, ${Math.round(performance.now() - started)} ms, request ${requestId})`)
  }
}

async function login([server, handle, ...allowed]) {
  if (!server || !handle || allowed.some(name => !namePattern.test(name))) {
    throw new Error('Usage: login <server-url> <handle> [allowed-command...]')
  }
  if (await stat(vault).then(() => true, error => {
    if (error.code === 'ENOENT') return false
    throw error
  })) throw new Error('A local session already exists.')
  const client = authClient(server, request)
  const passphrase = prompt('New local vault passphrase')
  if (passphrase.length < 12 || passphrase !== prompt('Confirm local vault passphrase')) {
    throw new Error('Use a matching local vault passphrase of at least 12 characters.')
  }
  const { rawHistoryKey, ...session } = await client.login(handle, prompt('Account password'), prompt('Secret Key'))
  try {
    await saveSession({ ...session, historyKey: encodeBytes(rawHistoryKey), allowed }, passphrase)
    await publishDeviceLabel(session, rawHistoryKey).catch(() => {})
  } catch (error) {
    await client.revokeDevice(session.token, session.deviceId).catch(() => {})
    throw error
  } finally {
    rawHistoryKey.fill(0)
  }
  console.log('Linux device registered.')
}

async function publishDeviceLabel(session, bytes) {
  const label = hostname().trim().slice(0, 255)
  if (!label) return
  const client = authClient(session.server, request)
  const key = await importHistoryKey(bytes)
  await client.setDeviceLabel(session.token, await encryptDeviceLabel(key, session.deviceId, label))
}

async function run([command, ...args]) {
  if (!command || !namePattern.test(command)) throw new Error('Usage: run <allowed-command> [args...]')
  const session = await loadSession()
  if (!session.allowed.includes(command)) throw new Error('This command is outside the configured allowlist.')
  const occurredAt = new Date().toISOString()
  const started = performance.now()
  const child = spawnSync(command, args, { stdio: 'inherit' })
  if (child.error) throw new Error('Unable to start the requested command.')
  const exitCode = child.status ?? (128 + (constants.signals[child.signal] ?? 0))
  process.exitCode = exitCode
  await record(session, { command, durationMs: Math.round(performance.now() - started), exitCode }, occurredAt)
}

async function record(session, payload, occurredAt) {
  const eventId = randomUUID()
  const event = {
    schemaVersion: 1, eventId, type: 'shell.command', occurredAt, deviceId: session.deviceId,
    payload,
  }
  const bytes = decodeBytes(session.historyKey)
  try {
    const ciphertext = await encryptEvent(await importHistoryKey(bytes), eventId, event)
    await atomicWrite(join(queue, eventId + '.json'), JSON.stringify({
      kind: 'add', eventId, operationId: eventId, ciphertext,
    }))
  } finally {
    bytes.fill(0)
  }
}

async function sync({ server, token }) {
  await privateDirectory(archive)
  const uploaded = await uploadPendingChanges(server, token, {
    async pending(limit) {
      const files = (await readdir(queue)).filter(name => entryPattern.test(name)).slice(0, limit)
      const entries = await Promise.all(files.map(async name => {
        try {
          return JSON.parse(await readFile(join(queue, name), 'utf8'))
        } catch (error) {
          if (error.code === 'ENOENT') return null
          throw error
        }
      }))
      return entries.filter(Boolean)
    },
    async acknowledge(ids) {
      await Promise.all(ids.map(async id => {
        const name = id + '.json'
        if (!entryPattern.test(name)) throw new Error('Invalid queued event ID.')
        try {
          await rename(join(queue, name), join(archive, name))
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          await access(join(archive, name))
        }
      }))
    },
  }, request)
  return uploaded ? 'Queued events uploaded.' : 'No events to upload.'
}

async function readCommandHistory(session, tool, args) {
  const { fromMs, toMs, query, limit } = historyQuery(tool, args)
  const names = (await readdir(queue)).filter(name => entryPattern.test(name))
  const archived = await readdir(archive).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const bytes = decodeBytes(session.historyKey)
  let key
  try {
    key = await importHistoryKey(bytes)
  } finally {
    bytes.fill(0)
  }
  const counts = new Map()
  const events = []
  let matched = 0
  for (const name of new Set([...names, ...archived.filter(name => entryPattern.test(name))])) {
    const encrypted = await readFile(join(queue, name), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return readFile(join(archive, name), 'utf8')
    }).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (encrypted === null) continue
    const id = name.slice(0, -5)
    const entry = JSON.parse(encrypted)
    const event = await decryptEvent(key, id, entry.ciphertext)
    if (event?.eventId !== id || event.type !== 'shell.command' || event.deviceId !== session.deviceId) continue
    const timestampMs = Date.parse(event.occurredAt)
    if (!Number.isFinite(timestampMs) || timestampMs < fromMs || timestampMs >= toMs) continue
    const { command, durationMs, exitCode } = event.payload ?? {}
    if (typeof command !== 'string' || !namePattern.test(command)
      || !Number.isSafeInteger(durationMs) || !Number.isInteger(exitCode)) continue
    if (tool === 'summarize_activity') {
      counts.set(command, (counts.get(command) ?? 0) + 1)
      continue
    }
    if (!command.toLowerCase().includes(query)) continue
    matched++
    events.push({ timestampMs, command, durationMs, exitCode })
    events.sort((a, b) => b.timestampMs - a.timestampMs)
    if (events.length > limit) events.pop()
  }
  return tool === 'summarize_activity'
    ? { counts: Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, 100)), truncated: counts.size > 100 }
    : { events, truncated: matched > limit }
}

const gitEventTypes = new Set(['git.commit', 'git.branch_switched', 'git.branch_interval',
  'ide.file_activated', 'ide.repository_interval'])

async function readGitHistory(session, args, signal) {
  const { fromMs, toMs, query, limit } = historyQuery('search_git_history', args)
  const bytes = decodeBytes(session.historyKey)
  const key = await importHistoryKey(bytes).finally(() => bytes.fill(0))
  const events = new Map()
  for await (const page of readSyncPages(session.server, session.token, null, request, signal)) {
    for (const change of page.changes) {
      signal.throwIfAborted()
      events.delete(change.eventId)
      if (change.kind !== 'add') continue
      let event
      try {
        event = await decryptEvent(key, change.eventId, change.ciphertext)
      } catch {
        continue
      }
      if (event?.eventId !== change.eventId || event.schemaVersion !== 1 || !gitEventTypes.has(event.type)) continue
      const timestampMs = Date.parse(event.occurredAt)
      if (!Number.isFinite(timestampMs) || timestampMs < fromMs || timestampMs >= toMs) continue
      const { details, filePaths } = gitHistoryDetails(event.payload, true)
      if (query && ![event.type, ...Object.values(details), ...filePaths].some(value => value.toLowerCase().includes(query))) continue
      events.set(change.eventId, { timestampMs, type: event.type, details, filePaths })
    }
  }
  // Limit result bytes as well as event count for the Unix socket response.
  const results = []
  let size = 0
  for (const event of [...events.values()].sort((a, b) => b.timestampMs - a.timestampMs).slice(0, limit)) {
    size += Buffer.byteLength(JSON.stringify(event)) + 1
    if (size > 96_000) break
    results.push(event)
  }
  return { events: results, truncated: results.length < events.size }
}

function sessionRequest(socketPath, message) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    socket.setEncoding('utf8')
    socket.setTimeout(['sync', 'mcp-call'].includes(message.kind) ? 120_000 : message.kind === 'activate' ? 15_000 : 1500)
    socket.on('timeout', () => socket.destroy(new Error('Session request timed out.')))
    socket.on('error', reject)
    socket.on('connect', () => socket.write(JSON.stringify(message) + '\n'))
    let reply = ''
    socket.on('data', data => {
      reply += data
      if (reply.length > 131_072) socket.destroy(new Error('Service response exceeds the size limit.'))
    })
    socket.on('end', () => {
      try {
        const result = JSON.parse(reply)
        if (result.ok) resolve(result.message)
        else reject(new Error(result.message))
      } catch (error) {
        reject(error)
      }
    })
  })
}

function collectorServer(session, all, canActivate = false) {
  let unlocking = false
  let syncing
  let mcpApproval
  let readingHistory = false
  function syncQueue(activeSession) {
    syncing ??= sync(activeSession).finally(() => { syncing = undefined })
    return syncing
  }

  function autoSync() {
    if (!session || syncing) return
    void syncQueue(session).catch(error => {
      console.error('Automatic sync failed:', error.message)
    })
  }

  const server = createServer(socket => {
    socket.setEncoding('utf8')
    socket.setTimeout(1500, () => socket.destroy())
    socket.on('error', () => {})
    let line = ''
    socket.on('data', async data => {
      line += data
      if (line.length > 1024) return socket.destroy()
      if (!line.endsWith('\n')) return
      socket.pause()
      try {
        const { kind, command, started, ended, exitCode, passphrase, all: requestedAll, tool, args, includeSynced } = JSON.parse(line)
        let message
        if (kind === 'status') {
          message = Boolean(session)
        } else if (kind === 'activate' && canActivate && typeof passphrase === 'string' && typeof requestedAll === 'boolean') {
          if (session || unlocking) throw new Error('Collection is already active or unlocking.')
          unlocking = true
          try {
            const next = await loadSession(passphrase)
            if (!requestedAll && !next.allowed.length) throw new Error('Use activate --all to collect without an allowlist.')
            session = next
            all = requestedAll
            message = 'Collection activated.'
            autoSync()
            const bytes = decodeBytes(session.historyKey)
            void publishDeviceLabel(session, bytes).catch(() => {}).finally(() => bytes.fill(0))
          } finally {
            unlocking = false
          }
        } else if (!session) {
          throw new Error('Collection is locked. Run rusty-recaller activate.')
        } else if (kind === 'mcp-enable' && canActivate) {
          mcpApproval = { includeSynced: includeSynced === true }
        } else if (kind === 'mcp-disable' && canActivate) {
          mcpApproval = undefined
        } else if (kind === 'mcp-call' && canActivate) {
          if (!mcpApproval) throw new Error('History sharing is disabled. Approve it with rusty-recaller enable-mcp.')
          if (readingHistory) throw new Error('Another history query is running. Try again shortly.')
          socket.setTimeout(120_000)
          const approval = mcpApproval
          readingHistory = true
          try {
            if (tool === 'search_git_history') {
              if (!approval.includeSynced) throw new Error('Approve synced Git and IDE history with enable-mcp --include-synced.')
              message = await readGitHistory(session, args, AbortSignal.timeout(100_000))
            } else message = await readCommandHistory(session, tool, args)
            if (approval !== mcpApproval) throw new Error('History sharing was disabled.')
          } finally {
            readingHistory = false
          }
        } else if (kind === 'sync') {
          socket.setTimeout(0)
          message = await syncQueue(session)
        } else if (kind === 'record' && typeof command === 'string' && namePattern.test(command)
          && Number.isSafeInteger(started) && started >= 0
          && Number.isSafeInteger(ended) && ended >= started && ended <= Date.now() + 60_000
          && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255) {
          if (all || session.allowed.includes(command)) {
            await record(session, { command, durationMs: ended - started, exitCode }, new Date(started).toISOString())
          }
        } else throw new Error('Invalid session request.')
        socket.end(JSON.stringify({ ok: true, message }))
      } catch (error) {
        socket.end(JSON.stringify({ ok: false, message: error.message }))
      }
    })
  })
  if (canActivate) {
    server.once('listening', () => {
      const timer = setInterval(autoSync, syncIntervalMs).unref()
      server.once('close', () => clearInterval(timer))
    })
  }
  return server
}

function systemctl(action) {
  const result = spawnSync('systemctl', ['--user', action, ...(action === 'daemon-reload' ? [] : [service])], { stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`Unable to ${action} the RustyRecaller user service.`)
}

async function manageService(install) {
  const directory = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user')
  const unit = join(directory, service)
  const info = await lstat(unit).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (info && (!info.isFile() || await readFile(unit, 'utf8') !== serviceFile)) {
    throw new Error(`A customized service already exists at ${unit}. Manage it manually.`)
  }
  if (install) {
    const binary = join(homedir(), '.local', 'bin', 'rusty-recaller')
    await access(binary, fsConstants.X_OK).catch(() => { throw new Error(`Install the executable at ${binary} first.`) })
    await mkdir(directory, { recursive: true })
    if (!info) await atomicWrite(unit, serviceFile, true)
    systemctl('daemon-reload')
    console.log('User service installed. Run rusty-recaller activate to start collection.')
  } else if (info) {
    systemctl('stop')
    await rm(unit)
    systemctl('daemon-reload')
    console.log('User service uninstalled.')
  } else {
    console.log('User service is already absent.')
  }
}

async function activate(all) {
  systemctl('start')
  let active
  for (let attempt = 0; ; attempt++) {
    try {
      active = await sessionRequest(serviceSocket, { kind: 'status' })
      break
    } catch (error) {
      if (attempt >= 19 || !['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  if (active) {
    console.log('Collection is already active.')
    return
  }
  console.log(await sessionRequest(serviceSocket, {
    kind: 'activate', passphrase: prompt('Local vault passphrase'), all,
  }))
}

async function serveCollector() {
  await privateDirectory(runtime)
  const server = collectorServer(undefined, false, true)
  await new Promise((resolve, reject) => server.once('error', reject).listen(serviceSocket, resolve))
}

async function shellSession(args) {
  if (process.env.RUSTY_RECALLER_SOCKET) throw new Error('A shell collection session is already active.')
  const all = args.includes('--all')
  const shells = args.filter(arg => arg !== '--all')
  const shell = shells[0] ?? process.env.SHELL?.split('/').pop() ?? 'bash'
  if (shells.length > 1 || !['bash', 'zsh'].includes(shell)) throw new Error('Usage: session [bash|zsh] [--all]')
  const session = await loadSession()
  if (!all && !session.allowed.length) throw new Error('Use session --all to collect commands without an allowlist.')
  // mkdtemp creates a private directory even when the process umask is permissive.
  const dir = await mkdtemp('/tmp/rusty-recaller-')
  const socketPath = join(dir, 'control')
  const server = collectorServer(session, all)
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve))
    const env = { ...process.env, RUSTY_RECALLER_SOCKET: socketPath,
      RUSTY_RECALLER_EXEC: process.execPath, RUSTY_RECALLER_SCRIPT: isSea() ? '' : process.argv[1] }
    const child = spawn(shell, ['-i'], { env, stdio: 'inherit' })
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 0)))
    })
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { force: true, recursive: true })
  }
}

try {
  const [action, ...args] = process.argv.slice(2)
  if (action === '--help' || action === '-h') {
    console.log('Usage: rusty-recaller login <server-url> <handle> [allowed-command...] | install-service | uninstall-service | service-file | activate [--all] | lock | session [bash|zsh] [--all] | hooks <bash|zsh> | run <command> [args...] | sync | enable-mcp [--include-synced] | disable-mcp | mcp')
    process.exit(0)
  }
  if (process.platform !== 'linux' || !['login', 'run', 'sync', 'session', 'hooks', 'record', 'activate', 'lock', 'serve', 'service-file', 'install-service', 'uninstall-service', 'enable-mcp', 'disable-mcp', 'mcp'].includes(action) || (['sync', 'disable-mcp', 'mcp'].includes(action) && args.length)
    || (action === 'enable-mcp' && args.length && (args.length !== 1 || args[0] !== '--include-synced'))) {
    throw new Error('Linux CLI usage: rusty-recaller --help')
  }
  const socket = process.env.RUSTY_RECALLER_SOCKET
  if (action === 'mcp') {
    await serveStdio((tool, args) => sessionRequest(serviceSocket, { kind: 'mcp-call', tool, args }).catch(error => {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw new Error('RustyRecaller service is stopped. Run rusty-recaller activate.')
      throw error
    }))
  } else if (action === 'enable-mcp') {
    const includeSynced = args.includes('--include-synced')
    const sharing = includeSynced ? ' and synced Git and IDE history from all devices, including file paths' : ''
    const approval = prompt(`MCP clients under your Linux user can read this device’s command history${sharing}. Clients may send results to an external AI provider. Type ENABLE to approve`)
    if (approval !== 'ENABLE') throw new Error('MCP sharing was not enabled.')
    await sessionRequest(serviceSocket, { kind: 'mcp-enable', includeSynced })
    console.log('MCP history sharing enabled until disabled or the service stops.')
  } else if (action === 'disable-mcp') {
    await sessionRequest(serviceSocket, { kind: 'mcp-disable' })
    console.log('MCP history sharing disabled.')
  } else if (action === 'activate' && (args.length === 0 || (args.length === 1 && args[0] === '--all'))) {
    await activate(args.includes('--all'))
  } else if (action === 'lock' && !args.length) {
    systemctl('stop')
    console.log('Collection locked.')
  } else if (['activate', 'lock', 'serve', 'service-file', 'install-service', 'uninstall-service'].includes(action) && args.length) {
    throw new Error('Invalid service command arguments.')
  } else if (action === 'install-service' || action === 'uninstall-service') {
    await manageService(action === 'install-service')
  } else if (action === 'service-file') process.stdout.write(serviceFile)
  else if (action === 'hooks') console.log(shellHooks(args[0]))
  else if (action === 'record') {
    await sessionRequest(socket || serviceSocket, {
      kind: 'record', command: args[0], started: Number(args[1]), ended: Number(args[2]), exitCode: Number(args[3]),
    })
  } else if (action === 'sync' && socket) console.log(await sessionRequest(socket, { kind: 'sync' }))
  else {
    await privateDirectory(root)
    await privateDirectory(queue)
    if (action === 'login') await login(args)
    else if (action === 'run') await run(args)
    else if (action === 'session') await shellSession(args)
    else if (action === 'serve') await serveCollector()
    else {
      try {
        console.log(await sessionRequest(serviceSocket, { kind: 'sync' }))
      } catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
        console.log(await sync(await loadSession()))
      }
    }
  }
} catch (error) {
  console.error(error.message)
  if (!process.exitCode) process.exitCode = 1
}
