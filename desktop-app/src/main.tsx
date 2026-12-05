import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createRoot } from 'react-dom/client'
import { authClient } from './auth.ts'
import { decodeBytes, decryptCollectionSettings, decryptEvent, encryptCollectionSettings, encryptEvent, encodeBytes, generateSecretKey, importHistoryKey } from './crypto.ts'
import { apiRequest, waitForRequests } from './network.ts'
import { storage } from './storage.ts'
import type { StoredSession } from './storage.ts'
import { createSyncClient } from './sync.ts'
import { AccountPanel } from './account-panel.tsx'
import { SummaryPanel } from './summary-panel.tsx'
import { appUsage } from './timeline.ts'
import type { TimelineEvent } from './timeline.ts'
import './style.css'

function readable(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function timeline(key: CryptoKey) {
  const events: TimelineEvent[] = []
  for (const row of await storage.events()) {
    const raw = await decryptEvent(key, row.eventId, row.ciphertext)
    if (typeof raw !== 'object' || raw === null) continue
    const event = raw as Record<string, unknown>
    if (event.schemaVersion === 1 && event.eventId === row.eventId && typeof event.type === 'string'
      && typeof event.occurredAt === 'string' && Number.isFinite(Date.parse(event.occurredAt))) {
      events.push({
        eventId: row.eventId, occurredAt: event.occurredAt, type: event.type, payload: event.payload,
        deviceId: typeof event.deviceId === 'string' ? event.deviceId : undefined,
      })
    }
  }
  return events.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || a.eventId.localeCompare(b.eventId))
}

function SignIn({ onSession }: { onSession: (session: StoredSession) => void }) {
  const [secret, setSecret] = useState('')
  const [register, setRegister] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [registered, setRegistered] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPending(true)
    setError('')
    const data = new FormData(event.currentTarget)
    const handle = String(data.get('handle'))
    const password = String(data.get('password'))
    try {
      const client = authClient(String(data.get('server')), apiRequest)
      if (register && !registered) {
        await client.register(handle, password, secret)
        setRegistered(true)
      }
      const { rawHistoryKey, ...session } = await client.login(handle, password, secret)
      try {
        const saved = { ...session, historyKey: encodeBytes(rawHistoryKey), secretKey: secret }
        await storage.save(saved)
        onSession(saved)
      } finally {
        rawHistoryKey.fill(0)
      }
    } catch (failure) {
      setError(readable(failure))
    } finally {
      setPending(false)
    }
  }

  return <section className="panel sign-in">
    <h1>{register ? 'Create account' : 'Sign in'}</h1>
    <form onSubmit={submit}>
      <label>Sync server<input name="server" type="url" required placeholder="https://sync.example.com" /></label>
      <label>Handle<input name="handle" required pattern="[a-z0-9_]{1,32}" maxLength={32} autoComplete="username" /></label>
      <label>Password<input name="password" type="password" required autoComplete={register ? 'new-password' : 'current-password'} /></label>
      <label>Secret Key<input type={register ? 'text' : 'password'} required readOnly={register} value={secret}
        onChange={event => setSecret(event.target.value)} autoComplete="off" /></label>
      {register && <label className="check"><input type="checkbox" required checked={confirmed}
        onChange={event => setConfirmed(event.target.checked)} />I saved my Secret Key. It cannot be reissued.</label>}
      {error && <p role="alert">{error}</p>}
      <button disabled={pending}>{pending ? 'Connecting…' : register ? 'Create account' : 'Sign in'}</button>
    </form>
    <button className="quiet" disabled={pending} onClick={() => {
      setSecret(register ? '' : generateSecretKey())
      setRegister(!register)
      setRegistered(false)
      setConfirmed(false)
      setError('')
    }}>{register ? 'Use an existing account' : 'Create an account'}</button>
  </section>
}

function Workspace({ session, onLogout }: { session: StoredSession; onLogout: () => void }) {
  const [events, setEvents] = useState<TimelineEvent[]>([])
  const [search, setSearch] = useState('')
  const [selectedEvent, setSelectedEvent] = useState<string>()
  const [date, setDate] = useState('')
  const [status, setStatus] = useState('')
  const [removing, setRemoving] = useState(false)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const [accountBusy, setAccountBusy] = useState(false)
  const [autostart, setAutostart] = useState(false)
  const [quitting, setQuitting] = useState(false)
  const [sync] = useState(() => createSyncClient(session.server, session.token, storage, apiRequest))
  const [abort] = useState(() => new AbortController())
  const [collecting, setCollecting] = useState(false)
  const [collectionBusy, setCollectionBusy] = useState(false)
  const [settingsReady, setSettingsReady] = useState(false)
  const [afkMinutes, setAfkMinutes] = useState(5)
  const [titleApps, setTitleApps] = useState('')
  const [titleMode, setTitleMode] = useState<'allowList' | 'all' | 'off'>('allowList')
  const [collectGit, setCollectGit] = useState(true)
  const [collector] = useState(() => {
    let pending: Promise<void> | undefined
    let buffered: TimelineEvent[] = []
    async function persist() {
      buffered.push(...await invoke<TimelineEvent[]>('drain_collection'))
      const bytes = decodeBytes(session.historyKey)
      try {
        const key = await importHistoryKey(bytes)
        while (buffered.length && !abort.signal.aborted) {
          const event = buffered[0]
          const ciphertext = await encryptEvent(key, event.eventId, { ...event, deviceId: session.deviceId })
          await storage.enqueue({ kind: 'add', eventId: event.eventId, operationId: event.eventId, ciphertext })
          buffered.shift()
        }
      } finally {
        bytes.fill(0)
      }
    }
    return {
      flush() {
        pending ??= persist().finally(() => { pending = undefined })
        return pending
      },
      async wait() { await pending },
    }
  })

  async function collectionKey() {
    const bytes = decodeBytes(session.historyKey)
    try {
      return await importHistoryKey(bytes)
    } finally {
      bytes.fill(0)
    }
  }

  async function restoreSettings() {
    try {
      const ciphertext = await invoke<string | null>('collection_settings')
      if (!ciphertext || abort.signal.aborted) return
      const value = await decryptCollectionSettings(await collectionKey(), ciphertext)
      if (!value || typeof value !== 'object' || abort.signal.aborted) return
      const { afkMinutes, titleApps, titleMode, collectGit } = value as Record<string, unknown>
      if (typeof afkMinutes === 'number' && Number.isInteger(afkMinutes) && afkMinutes >= 1 && afkMinutes <= 1440) setAfkMinutes(afkMinutes)
      if (typeof titleApps === 'string') setTitleApps(titleApps)
      if (titleMode === 'allowList' || titleMode === 'all' || titleMode === 'off') setTitleMode(titleMode)
      if (typeof collectGit === 'boolean') setCollectGit(collectGit)
    } catch (error) {
      if (!abort.signal.aborted) setStatus(readable(error))
    } finally {
      if (!abort.signal.aborted) setSettingsReady(true)
    }
  }

  async function toggleCollection() {
    setCollectionBusy(true)
    try {
      if (collecting) {
        await invoke('stop_collection')
        setCollecting(false)
        await collector.flush()
        await refresh()
      } else {
        const ciphertext = await encryptCollectionSettings(await collectionKey(), { afkMinutes, titleApps, titleMode, collectGit })
        await invoke('set_collection_settings', { ciphertext })
        await invoke('start_collection', {
          afkMinutes,
          titleApps: titleApps.split(',').map(value => value.trim()).filter(Boolean),
          titleMode,
          collectGit,
        })
        setCollecting(true)
      }
    } catch (error) {
      setStatus(readable(error))
    } finally {
      setCollectionBusy(false)
    }
  }

  async function refresh() {
    const bytes = decodeBytes(session.historyKey)
    try {
      const key = await importHistoryKey(bytes)
      const local = await timeline(key)
      if (!abort.signal.aborted) setEvents(local)
    } finally {
      bytes.fill(0)
    }
  }

  async function synchronize() {
    try {
      await collector.flush()
      if (abort.signal.aborted) return
      await refresh()
      await sync.sync(abort.signal)
      await refresh()
      if (!abort.signal.aborted) setStatus('Synced')
    } catch (error) {
      if (!abort.signal.aborted) setStatus(readable(error))
    }
  }

  useEffect(() => {
    void synchronize()
    void restoreSettings()
    void invoke<boolean>('autostart_enabled').then(setAutostart).catch(error => setStatus(readable(error)))
    const timer = window.setInterval(() => { if (!abort.signal.aborted) void synchronize() }, 15_000)
    return () => { window.clearInterval(timer) }
  }, [])

  async function logout() {
    try {
      setConfirmLogout(false)
      setRemoving(true)
      abort.abort()
      await invoke('stop_collection')
      await collector.wait().catch(() => {})
      await invoke('drain_collection')
      await sync.sync(abort.signal).catch(() => {})
      await waitForRequests()
      await storage.logout()
      onLogout()
    } catch (error) {
      setStatus(readable(error))
    }
  }

  async function quit() {
    setQuitting(true)
    try {
      await invoke('stop_collection')
      setCollecting(false)
      await collector.flush()
      abort.abort()
      await collector.wait()
      await sync.sync(abort.signal).catch(() => {})
      await waitForRequests()
      await invoke('quit_app')
    } catch (error) {
      setQuitting(false)
      setStatus(readable(error))
    }
  }

  useEffect(() => {
    const available = !collectionBusy && !accountBusy && !removing && !quitting
    const pause = listen('tray-pause', () => {
      if (available && collecting) void toggleCollection()
    })
    const quitListener = listen('tray-quit', () => {
      if (available) void quit()
    })
    return () => {
      void pause.then(unlisten => unlisten())
      void quitListener.then(unlisten => unlisten())
    }
  }, [collecting, collectionBusy, accountBusy, removing, quitting, afkMinutes, titleApps, titleMode, collectGit])

  async function updateAutostart(enabled: boolean) {
    try {
      await invoke('set_autostart', { enabled })
      setAutostart(enabled)
    } catch (error) {
      setStatus(readable(error))
    }
  }

  async function deleteEvent(eventId: string) {
    if (abort.signal.aborted || !window.confirm('Delete this event from your synced history?')) return
    try {
      await storage.enqueue({ kind: 'delete', eventId, operationId: crypto.randomUUID() })
      await refresh()
      await synchronize()
    } catch (error) {
      setStatus(readable(error))
    }
  }

  const usage = appUsage(events, date)
  const needle = search.trim().toLowerCase()
  const filtered = events.filter(event => (!date || event.occurredAt.startsWith(date))
    && (!needle || (event.type + ' ' + JSON.stringify(event.payload)).toLowerCase().includes(needle)))

  return <section className="panel">
    <header>
      <div><h1>Timeline</h1><p>{session.handle}</p></div>
      <button className="quiet" disabled={collectionBusy || accountBusy || quitting} onClick={() => removing ? void logout() : setConfirmLogout(true)}>{removing ? 'Retry sign out' : 'Sign out'}</button>
    </header>
    {confirmLogout && <section className="panel" role="alertdialog" aria-label="Confirm sign out">
      <p>Signing out removes all history from this device. Unsynced changes will be lost. You can download history still on the server after signing in again.</p>
      <button disabled={accountBusy} onClick={() => void logout()}>Sign out and delete local history</button>
      <button className="quiet" onClick={() => setConfirmLogout(false)}>Cancel</button>
    </section>}
    {!removing && <>
      <div className="filters">
        <label>AFK minutes<input type="number" min={1} max={1440} value={afkMinutes} disabled={collecting || !settingsReady}
          onChange={event => setAfkMinutes(Number(event.target.value))} /></label>
        <label>Window titles<select value={titleMode} disabled={collecting || !settingsReady}
          onChange={event => {
            const mode = event.target.value
            if (mode === 'allowList' || mode === 'all' || mode === 'off') setTitleMode(mode)
          }}>
          <option value="allowList">Allowlist only</option>
          <option value="all">All apps</option>
          <option value="off">Off</option>
        </select></label>
        {titleMode === 'allowList' && <label>Apps allowed to record titles<input placeholder="Code.exe, idea64.exe" value={titleApps}
          disabled={collecting || !settingsReady} onChange={event => setTitleApps(event.target.value)} /></label>}
        <label className="check"><input type="checkbox" checked={collectGit} disabled={collecting || !settingsReady}
          onChange={event => setCollectGit(event.target.checked)} />Collect Git changes from enabled VS Code workspaces</label>
        <button disabled={!settingsReady || quitting || collectionBusy || !Number.isInteger(afkMinutes) || afkMinutes < 1 || afkMinutes > 1440}
          onClick={() => void toggleCollection()}>{collecting ? 'Pause collection' : 'Start collection'}</button>
      </div>
      <div className="filters">
        <label>Search history<input value={search} onChange={event => setSearch(event.target.value)} /></label>
        <label>Date (UTC)<input type="date" value={date} onChange={event => setDate(event.target.value)} /></label>
        <button onClick={() => void synchronize()}>Sync now</button>
      </div>
      <label className="check"><input type="checkbox" checked={autostart} disabled={quitting}
        onChange={event => void updateAutostart(event.target.checked)} />Launch at Windows sign-in</label>
      <AccountPanel session={session} onDeleted={logout} onBusy={setAccountBusy} />
      <SummaryPanel events={events} session={session} signal={abort.signal} onEvent={id => {
        setSelectedEvent(id)
        setSearch('')
        setDate('')
        requestAnimationFrame(() => document.getElementById('event-' + id)?.scrollIntoView({ block: 'center' }))
      }} />
      {usage.length > 0 && <details className="summary">
        <summary>App usage</summary>
        <ul>{usage.map(([app, duration]) => <li key={app}>{app} · {Math.floor(duration / 3_600_000)}h {Math.floor(duration / 60_000) % 60}m {Math.floor(duration / 1000) % 60}s</li>)}</ul>
      </details>}
      <ul className="timeline">
        {filtered.map(event => <li key={event.eventId} id={'event-' + event.eventId} className={selectedEvent === event.eventId ? 'selected' : undefined}>
          <time dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString()}</time>
          <div>
            <strong>{event.type}</strong>
            <div title={event.deviceId}>{event.deviceId === session.deviceId ? 'This device' : event.deviceId ? 'Device ' + event.deviceId.slice(0, 8) : 'Unknown device'}</div>
            <button className="quiet" disabled={quitting} onClick={() => void deleteEvent(event.eventId)}>Delete</button>
          </div>
          <span>{JSON.stringify(event.payload)}</span>
        </li>)}
      </ul>
      {!filtered.length && <p>No events to display.</p>}
    </>}
    {status && <p role="status">{status}</p>}
  </section>
}

function App() {
  const [session, setSession] = useState<StoredSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  async function restore() {
    setLoading(true)
    setError('')
    try {
      setSession(await storage.restore())
    } catch (failure) {
      setError(readable(failure))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void restore() }, [])
  useEffect(() => {
    if (session || loading) return
    const subscription = listen('tray-quit', () => { void invoke('quit_app') })
    return () => { void subscription.then(unlisten => unlisten()) }
  }, [session, loading])

  return <main>
    <div className="brand">RustyRecaller</div>
    {loading ? <p>Loading…</p> : error ? <section className="panel">
      <p role="alert">{error}</p><button onClick={() => void restore()}>Retry</button>
    </section> : session ? <Workspace session={session} onLogout={() => setSession(null)} />
      : <SignIn onSession={setSession} />}
  </main>
}

createRoot(document.getElementById('root')!).render(<App />)
