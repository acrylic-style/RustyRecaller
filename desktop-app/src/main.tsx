import { captureTime, persistScreenshot, ScreenshotsPanel } from './screenshots.tsx'
import { McpPanel } from './mcp-panel.tsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createRoot } from 'react-dom/client'
import { authClient } from './auth.ts'
import { decodeBytes, decryptDeviceLabel, encryptDeviceLabel, decryptCollectionSettings, decryptEvent, encryptCollectionSettings, encryptEvent, encodeBytes, generateSecretKey, importHistoryKey } from './crypto.ts'
import { apiRequest, waitForRequests } from './network.ts'
import { storage } from './storage.ts'
import type { StoredSession } from './storage.ts'
import { createSyncClient } from './sync.ts'
import { AccountPanel } from './account-panel.tsx'
import { SummaryPanel } from './summary-panel.tsx'
import { appUsage, matchesDateRange, localDateRange } from './timeline.ts'
import type { TimelineEvent } from './timeline.ts'
import { HistoryFacets, matchesFacets, type FacetSelections } from './history-facets.tsx'
import { TimelinePanel } from './timeline-panel.tsx'
import './style.css'

function readable(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

type CachedEvent = { ciphertext: string; event?: TimelineEvent }

async function readHistory(key: CryptoKey, cache: Map<string, CachedEvent>) {
  const next = new Map<string, CachedEvent>()
  const events: TimelineEvent[] = []
  for (const row of await storage.events()) {
    const cached = cache.get(row.eventId)
    if (cached?.ciphertext === row.ciphertext) {
      next.set(row.eventId, cached)
      if (cached.event) events.push(cached.event)
      continue
    }
    const entry: CachedEvent = { ciphertext: row.ciphertext }
    next.set(row.eventId, entry)
    const raw = await decryptEvent(key, row.eventId, row.ciphertext)
    if (typeof raw !== 'object' || raw === null) continue
    const event = raw as Record<string, unknown>
    if (event.schemaVersion === 1 && event.eventId === row.eventId && typeof event.type === 'string'
      && typeof event.occurredAt === 'string' && Number.isFinite(Date.parse(event.occurredAt))) {
      entry.event = {
        eventId: row.eventId, occurredAt: event.occurredAt, type: event.type, payload: event.payload,
        deviceId: typeof event.deviceId === 'string' ? event.deviceId : undefined,
      }
      events.push(entry.event)
    }
  }
  return { events, cache: next }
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
  const [deviceLabels, setDeviceLabels] = useState<Record<string, string>>({})
  const [search, setSearch] = useState('')
  const historyCache = useRef(new Map<string, CachedEvent>())
  const refreshVersion = useRef(0)
  const [deleteSelection, setDeleteSelection] = useState<string[]>([])
  const [deleting, setDeleting] = useState(false)
  const [fromDate, setFromDate] = useState('')
  const [throughDate, setThroughDate] = useState('')
  const [facets, setFacets] = useState<FacetSelections>({})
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
  const [screenshotApps, setScreenshotApps] = useState('')
  const [screenshotMode, setScreenshotMode] = useState<'off' | 'allowList' | 'all'>('off')
  const [screenshotError, setScreenshotError] = useState('')
  const [screenshotIds, setScreenshotIds] = useState<string[]>([])
  const [selectedScreenshot, setSelectedScreenshot] = useState<string>()
  const screenshotListVersion = useRef(0)
  async function refreshScreenshots() {
    const version = ++screenshotListVersion.current
    const ids = await invoke<string[]>('list_screenshots')
    if (!abort.signal.aborted && version === screenshotListVersion.current) setScreenshotIds(ids)
  }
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
          if (event.type === 'local.screenshot') {
            buffered.shift()
            try {
              await persistScreenshot(key, event)
              await refreshScreenshots()
              if (!abort.signal.aborted) setScreenshotError('')
            } catch (error) {
              if (!abort.signal.aborted) setScreenshotError(readable(error))
            }
            continue
          }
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

  async function refreshDeviceLabels() {
    const host = await invoke<string | null>('local_device_name').catch(() => null)
    const local = host?.trim().slice(0, 255)
    if (local && !abort.signal.aborted) setDeviceLabels(labels => ({ ...labels, [session.deviceId]: local }))
    const client = authClient(session.server, apiRequest)
    const { devices } = await client.listDevices(session.token)
    if (abort.signal.aborted) return devices
    const key = await collectionKey()
    const labels: Record<string, string> = {}
    for (const device of devices) {
      if (!device.encryptedLabel) continue
      try {
        labels[device.id] = await decryptDeviceLabel(key, device.id, device.encryptedLabel)
      } catch {
        // A corrupt label should not hide the device.
      }
    }
    if (local && !abort.signal.aborted) {
      if (labels[session.deviceId] !== local) {
        await client.setDeviceLabel(session.token, await encryptDeviceLabel(key, session.deviceId, local)).catch(() => {})
      }
      labels[session.deviceId] = local
    }
    if (!abort.signal.aborted) setDeviceLabels(labels)
    return devices
  }

  async function restoreSettings() {
    try {
      const ciphertext = await invoke<string | null>('collection_settings')
      if (!ciphertext || abort.signal.aborted) return
      const value = await decryptCollectionSettings(await collectionKey(), ciphertext)
      if (!value || typeof value !== 'object' || abort.signal.aborted) return
      const { afkMinutes, titleApps, titleMode, collectGit, screenshotApps, screenshotMode, screenshotsEnabled } = value as Record<string, unknown>
      if (typeof afkMinutes === 'number' && Number.isInteger(afkMinutes) && afkMinutes >= 1 && afkMinutes <= 1440) setAfkMinutes(afkMinutes)
      if (typeof titleApps === 'string') setTitleApps(titleApps)
      if (titleMode === 'allowList' || titleMode === 'all' || titleMode === 'off') setTitleMode(titleMode)
      if (typeof collectGit === 'boolean') setCollectGit(collectGit)
      if (typeof screenshotApps === 'string') setScreenshotApps(screenshotApps)
      if (screenshotMode === 'off' || screenshotMode === 'allowList' || screenshotMode === 'all') {
        setScreenshotMode(screenshotMode)
      } else if (screenshotsEnabled === true) {
        setScreenshotMode('allowList')
      }
    } catch (error) {
      if (!abort.signal.aborted) setStatus(readable(error))
    } finally {
      if (!abort.signal.aborted) setSettingsReady(true)
    }
  }

  async function toggleCollection() {
    if (!collecting && screenshotMode === 'allowList' && !screenshotApps.split(',').some(app => app.trim())) {
      setStatus('Enter at least one executable name for screenshot capture.')
      return
    }
    setCollectionBusy(true)
    try {
      if (collecting) {
        await invoke('stop_collection')
        setCollecting(false)
        await collector.flush()
        await refresh()
      } else {
        const ciphertext = await encryptCollectionSettings(await collectionKey(), { afkMinutes, titleApps, titleMode, collectGit, screenshotApps, screenshotMode })
        await invoke('set_collection_settings', { ciphertext })
        await invoke('start_collection', {
          afkMinutes,
          titleApps: titleApps.split(',').map(value => value.trim()).filter(Boolean),
          titleMode,
          collectGit,
          screenshotAllApps: screenshotMode === 'all',
          screenshotApps: screenshotMode === 'allowList' ? screenshotApps.split(',').map(value => value.trim()).filter(Boolean) : [],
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
    const version = ++refreshVersion.current
    const bytes = decodeBytes(session.historyKey)
    try {
      const key = await importHistoryKey(bytes)
      const local = await readHistory(key, historyCache.current)
      if (!abort.signal.aborted && version === refreshVersion.current) {
        if (local.cache.size !== historyCache.current.size
          || [...local.cache].some(([id, value]) => historyCache.current.get(id) !== value)) {
          historyCache.current = local.cache
          setEvents(local.events)
        }
      }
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
    void refreshDeviceLabels().catch(() => {})
    void refreshScreenshots().catch(error => setScreenshotError(readable(error)))
    void invoke<boolean>('autostart_enabled').then(setAutostart).catch(error => setStatus(readable(error)))
    const timer = window.setInterval(() => { if (!abort.signal.aborted) void synchronize() }, 15_000)
    return () => { window.clearInterval(timer) }
  }, [])

  async function logout() {
    try {
      setConfirmLogout(false)
      setRemoving(true)
      abort.abort()
      await invoke('disable_mcp')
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
      await invoke('disable_mcp')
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
  }, [collecting, collectionBusy, accountBusy, removing, quitting, afkMinutes, titleApps, titleMode, collectGit, screenshotApps, screenshotMode])

  async function updateAutostart(enabled: boolean) {
    try {
      await invoke('set_autostart', { enabled })
      setAutostart(enabled)
    } catch (error) {
      setStatus(readable(error))
    }
  }

  async function deleteMatchingHistory() {
    if (deleting || !deleteSelection.length || abort.signal.aborted) return
    setDeleting(true)
    try {
      await invoke('delete_events', {
        operations: deleteSelection.map(eventId => ({ kind: 'delete', eventId, operationId: crypto.randomUUID() })),
      })
      setDeleteSelection([])
      await synchronize()
    } catch (error) {
      setStatus(readable(error))
    } finally {
      setDeleting(false)
    }
  }

  const range = useMemo(() => localDateRange(fromDate, throughDate), [fromDate, throughDate])
  const hasFilters = Boolean(fromDate || throughDate || search.trim() || Object.values(facets).some(selected => selected.length))
  const dateAndSearchMatches = useMemo(() => {
    const needle = search.trim().toLowerCase()
    if (!range) return []
    return events.filter(event => matchesDateRange(event, range)
      && (!needle || (event.type + ' ' + JSON.stringify(event.payload)).toLowerCase().includes(needle)))
  }, [events, range, search])
  const filtered = useMemo(() => dateAndSearchMatches.filter(event => matchesFacets(event, facets)), [dateAndSearchMatches, facets])
  const visibleScreenshots = useMemo(() => screenshotIds.filter(id => range
    && captureTime(id) >= range.start && captureTime(id) < range.end), [range, screenshotIds])
  const timelineEvents = useMemo(() => [...filtered, ...visibleScreenshots.map(id => ({
    eventId: id, occurredAt: new Date(captureTime(id)).toISOString(),
    type: 'local.screenshot', payload: null, deviceId: session.deviceId,
  }))], [filtered, visibleScreenshots, session.deviceId])
  const usage = useMemo(() => appUsage(filtered, range), [filtered, range])

  return <section className="workspace">
    <header className="workspace-header">
      <div><h1>History</h1><p>{session.handle}</p></div>
      <div className="header-actions">
      <button className="quiet" disabled={removing || quitting} onClick={() => void synchronize()}>Sync now</button>
      <button className="quiet" disabled={collectionBusy || accountBusy || quitting || deleting} onClick={() => removing ? void logout() : setConfirmLogout(true)}>{removing ? 'Retry sign out' : 'Sign out'}</button>
      </div>
    </header>
    {confirmLogout && <section className="panel" role="alertdialog" aria-label="Confirm sign out">
      <p>Signing out removes all history from this device. Unsynced changes will be lost. You can download history still on the server after signing in again.</p>
      <button className="danger" disabled={accountBusy} onClick={() => void logout()}>Sign out and delete local history</button>
      <button className="quiet" onClick={() => setConfirmLogout(false)}>Cancel</button>
    </section>}
    {!removing && <>
      <section className="panel" aria-labelledby="collection-heading">
        <div className="card-heading">
          <div><h2 id="collection-heading">Collection</h2><span className="state-badge" data-active={collecting}>{collecting ? 'Recording' : 'Stopped'}</span></div>
          <button disabled={!settingsReady || quitting || collectionBusy || !Number.isInteger(afkMinutes) || afkMinutes < 1 || afkMinutes > 1440}
          onClick={() => void toggleCollection()}>{collecting ? 'Pause collection' : 'Start collection'}</button>
        </div>
        <details className="summary collection-details">
          <summary>Collection settings</summary>
          <div className="filters collection-fields">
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
          </div>
          <div className="collection-options">
            <label className="check"><input type="checkbox" checked={collectGit} disabled={collecting || !settingsReady}
              onChange={event => setCollectGit(event.target.checked)} />Collect Git changes from enabled VS Code workspaces</label>
            <label className="check"><input type="checkbox" checked={autostart} disabled={quitting}
              onChange={event => void updateAutostart(event.target.checked)} />Launch at Windows sign-in</label>
            <label>Local screenshots (every 60 seconds)<select value={screenshotMode} disabled={collecting || !settingsReady}
              onChange={event => {
                const mode = event.target.value
                if (mode === 'off' || mode === 'allowList' || mode === 'all') setScreenshotMode(mode)
              }}>
              <option value="off">Off</option>
              <option value="allowList">Allowlist only</option>
              <option value="all">All apps</option>
            </select></label>
            {screenshotMode === 'allowList' && <label>Screenshot apps<input placeholder="Code.exe, idea64.exe" value={screenshotApps}
              disabled={collecting || !settingsReady} onChange={event => setScreenshotApps(event.target.value)} /></label>}
          </div>
        </details>
      </section>

      <section className="panel" aria-labelledby="history-filter-heading">
        <h2 id="history-filter-heading">History filters</h2>
        <div className="filters history-filters">
          <label>Search history<input placeholder="App, file or branch" value={search}
            disabled={!!deleteSelection.length} onChange={event => setSearch(event.target.value)} /></label>
          <label>From<input type="date" value={fromDate} disabled={!!deleteSelection.length}
            onChange={event => setFromDate(event.target.value)} /></label>
          <label>Through<input type="date" value={throughDate} disabled={!!deleteSelection.length}
            onChange={event => setThroughDate(event.target.value)} /></label>
        </div>
        <HistoryFacets deviceLabels={deviceLabels} events={dateAndSearchMatches} selections={facets} onChange={setFacets} disabled={!!deleteSelection.length} />
        {!range && <p role="alert">The end date must be on or after the start date.</p>}
        <div className="results-bar">
          <span aria-live="polite"><strong>{filtered.length.toLocaleString()}</strong> {hasFilters ? 'matching events' : 'total events'}</span>
          <button className="quiet danger-outline" disabled={!filtered.length || deleting || quitting || !!deleteSelection.length}
            onClick={() => setDeleteSelection(filtered.map(event => event.eventId))}>{hasFilters ? 'Delete matching events' : 'Delete all history'}</button>
        </div>
        {!!deleteSelection.length && <section className="confirm-box" role="alertdialog" aria-label="Confirm history deletion">
          <p>Delete {deleteSelection.length.toLocaleString()} selected events on this device and all syncing devices? A matching activity interval is deleted in full.</p>
          <div className="inline-actions">
            <button className="danger" disabled={deleting} onClick={() => void deleteMatchingHistory()}>{deleting ? 'Deleting…' : 'Delete selected events'}</button>
            <button className="quiet" disabled={deleting} onClick={() => setDeleteSelection([])}>Cancel</button>
          </div>
        </section>}
      </section>
      <TimelinePanel key={JSON.stringify([fromDate, throughDate, search, facets])}
        events={timelineEvents} through={range?.end} onScreenshot={setSelectedScreenshot} selectedScreenshot={selectedScreenshot}>
        <ScreenshotsPanel ids={screenshotIds} visible={visibleScreenshots}
          selected={selectedScreenshot && visibleScreenshots.includes(selectedScreenshot) ? selectedScreenshot : undefined}
          onSelect={setSelectedScreenshot} refresh={refreshScreenshots} getKey={collectionKey} captureError={screenshotError} />
      </TimelinePanel>
      {usage.length > 0 && <details className="panel section-disclosure">
        <summary>App usage</summary>
        <ul>{usage.map(([app, duration]) => <li key={app}>{app} · {Math.floor(duration / 3_600_000)}h {Math.floor(duration / 60_000) % 60}m {Math.floor(duration / 1000) % 60}s</li>)}</ul>
      </details>}
      <McpPanel events={events} signal={abort.signal} />
      <SummaryPanel events={events} session={session} signal={abort.signal} />
      <AccountPanel deviceLabels={deviceLabels} loadDevices={refreshDeviceLabels} session={session} onDeleted={logout} onBusy={setAccountBusy} />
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
