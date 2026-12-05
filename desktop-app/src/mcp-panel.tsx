import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState } from 'react'
import type { TimelineEvent } from './timeline.ts'

function sharedHistory(events: TimelineEvent[], includeNames: boolean) {
  const fields = ['app', 'workspace', 'workTarget', 'repository', 'branch', 'command', 'endedAt', 'durationMs', 'exitCode']
  if (includeNames) fields.push('title', 'relativePath')
  return events.flatMap(event => {
    const timestampMs = Date.parse(event.occurredAt)
    if (!Number.isFinite(timestampMs)) return []
    const payload = event.payload as Record<string, unknown> | null
    const details: Record<string, string> = {}
    for (const key of fields) {
      const value = payload?.[key]
      if (typeof value === 'string' || typeof value === 'number') details[key] = String(value).slice(0, 512)
    }
    if (payload?.detachedHead === true) details.branch = 'Detached HEAD'
    return [{ timestampMs, type: event.type, details }]
  })
}

export function McpPanel({ events, signal }: { events: TimelineEvent[]; signal: AbortSignal }) {
  const [confirming, setConfirming] = useState(false)
  const [includeNames, setIncludeNames] = useState(false)
  const [connection, setConnection] = useState<{ url: string; token: string }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const revision = useRef(0)

  useEffect(() => {
    if (!connection || signal.aborted) return
    void invoke('update_mcp_history', {
      token: connection.token, revision: ++revision.current, events: sharedHistory(events, includeNames),
    }).catch(failure => setError(String(failure)))
  }, [events, connection, includeNames, signal])

  async function toggle() {
    setBusy(true)
    setError('')
    try {
      if (connection) {
        await invoke('disable_mcp')
        setConnection(undefined)
      } else if (confirming && !signal.aborted) {
        const token = Array.from(crypto.getRandomValues(new Uint8Array(32)),
          byte => byte.toString(16).padStart(2, '0')).join('')
        const url = await invoke<string>('enable_mcp', { token, events: sharedHistory(events, includeNames) })
        if (signal.aborted) await invoke('disable_mcp')
        else setConnection({ url, token })
        setConfirming(false)
      }
    } catch (failure) {
      setError(String(failure))
    } finally {
      setBusy(false)
    }
  }

  return <section className="panel" aria-labelledby="mcp-heading">
    <div className="card-heading">
      <div><h2 id="mcp-heading">External AI (MCP)</h2>
        <span className="state-badge" data-active={!!connection}>{connection ? 'Enabled' : 'Disabled'}</span></div>
      <button disabled={busy || confirming} onClick={() => connection ? void toggle() : setConfirming(true)}>
        {connection ? 'Disable MCP' : 'Enable MCP'}
      </button>
    </div>
    {confirming && <div role="alertdialog" aria-label="Confirm MCP history access">
      <p>Any MCP client with the access token can read activity history on this device.
        The client may send tool results to its AI provider or another external service.
        Results can include timestamps, app names, workspaces, host labels, repositories, branches, and command names.</p>
      <label><input type="checkbox" checked={includeNames} disabled={busy}
        onChange={event => setIncludeNames(event.target.checked)} /> Include file paths and window titles</label>
      <div className="header-actions">
        <button disabled={busy} onClick={() => void toggle()}>I understand, enable MCP</button>
        <button className="quiet" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
      </div>
    </div>}
    {connection && <div>
      <p>Configure your local client to use Streamable HTTP with the following endpoint and bearer token.
        A new endpoint and token are generated each time you enable MCP.</p>
      <p><code>{connection.url}</code></p>
      <label>Bearer token <input type="text" readOnly value={connection.token} onFocus={event => event.target.select()} /></label>
      <button className="quiet" onClick={() => void navigator.clipboard.writeText(connection.token)
        .catch(failure => setError(String(failure)))}>Copy token</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>
}
