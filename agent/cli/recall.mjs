import { spawn, spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { access, link, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, constants } from 'node:os'
import { join } from 'node:path'
import { createConnection, createServer } from 'node:net'
import { mkdtemp } from 'node:fs/promises'
import { isSea } from 'node:sea'
import { shellHooks } from './shell-hooks.mjs'
import { authClient } from '../../desktop-app/src/auth.ts'
import { decodeBytes, encodeBytes, encryptEvent, importHistoryKey } from '../../desktop-app/src/crypto.ts'
import { uploadPendingChanges } from '../../desktop-app/src/sync.ts'

const root = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'rustyrecaller')
const queue = join(root, 'shell-queue')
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

const request = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })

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
  } catch (error) {
    await client.revokeDevice(session.token, session.deviceId).catch(() => {})
    throw error
  } finally {
    rawHistoryKey.fill(0)
  }
  console.log('Linux device registered.')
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
      await Promise.all(ids.map(id => rm(join(queue, id + '.json'), { force: true })))
    },
  }, request)
  return uploaded ? 'Queued events uploaded.' : 'No events to upload.'
}

function sessionRequest(socketPath, message) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    socket.setEncoding('utf8')
    socket.setTimeout(message.kind === 'sync' ? 120_000 : message.kind === 'activate' ? 15_000 : 1500)
    socket.on('timeout', () => socket.destroy(new Error('Session request timed out.')))
    socket.on('error', reject)
    socket.on('connect', () => socket.write(JSON.stringify(message) + '\n'))
    let reply = ''
    socket.on('data', data => { reply += data })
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
  function syncQueue(activeSession) {
    syncing ??= sync(activeSession).finally(() => { syncing = undefined })
    return syncing
  }

  function autoSync() {
    if (!session || syncing) return
    void syncQueue(session).catch(() => {
      console.error('Automatic sync failed. Queued events will be retried.')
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
        const { kind, command, started, ended, exitCode, passphrase, all: requestedAll } = JSON.parse(line)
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
          } finally {
            unlocking = false
          }
        } else if (!session) {
          throw new Error('Collection is locked. Run rusty-recaller activate.')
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
    console.log('Usage: rusty-recaller login <server-url> <handle> [allowed-command...] | install-service | uninstall-service | service-file | activate [--all] | lock | session [bash|zsh] [--all] | hooks <bash|zsh> | run <command> [args...] | sync')
    process.exit(0)
  }
  if (process.platform !== 'linux' || !['login', 'run', 'sync', 'session', 'hooks', 'record', 'activate', 'lock', 'serve', 'service-file', 'install-service', 'uninstall-service'].includes(action) || (action === 'sync' && args.length)) {
    throw new Error('Linux CLI usage: rusty-recaller --help')
  }
  const socket = process.env.RUSTY_RECALLER_SOCKET
  if (action === 'activate' && (args.length === 0 || (args.length === 1 && args[0] === '--all'))) {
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
