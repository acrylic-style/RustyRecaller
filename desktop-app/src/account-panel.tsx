import { useState } from 'react'
import type { FormEvent } from 'react'
import { authClient } from './auth.ts'
import { decodeBytes } from './crypto.ts'
import { apiRequest } from './network.ts'
import type { StoredSession } from './storage.ts'

type Device = { id: string; createdAt: string; current: boolean }

export function AccountPanel({ session, onDeleted, onBusy, deviceLabels, loadDevices }: {
  session: StoredSession
  onDeleted: () => Promise<void>
  deviceLabels: Record<string, string>
  loadDevices: () => Promise<Device[]>
  onBusy: (busy: boolean) => void
}) {
  const [devices, setDevices] = useState<Device[]>()
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [action, setAction] = useState<'password' | 'delete'>('password')
  const [backupDays, setBackupDays] = useState<number | null>(null)
  const client = authClient(session.server, apiRequest)

  async function run(operation: () => Promise<void>) {
    setBusy(true)
    onBusy(true)
    setStatus('')
    setError('')
    try {
      await operation()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
      onBusy(false)
    }
  }

  async function refreshDevices() {
    setDevices(await loadDevices())
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const current = String(data.get('currentPassword') ?? '')
    const next = String(data.get('nextPassword') ?? '')
    await run(async () => {
      if (action === 'delete') {
        if (data.get('confirmHandle') !== session.handle) throw new Error('Enter your handle to confirm deletion.')
        await client.deleteAccount(session.token, current, session.secretKey)
        form.reset()
        await onDeleted()
        return
      }
      if (!next || next === current || next !== data.get('confirmPassword')) {
        throw new Error('Choose a different password and enter it twice.')
      }
      const historyKey = decodeBytes(session.historyKey)
      try {
        await client.changePassword(session.handle, session.token, current, next, session.secretKey, historyKey)
        form.reset()
        setStatus('Password changed.')
      } finally {
        historyKey.fill(0)
      }
    })
  }

  return <details className="panel section-disclosure">
    <summary>Account and devices</summary>
    <div className="filters">
      <button disabled={busy} onClick={() => void run(refreshDevices)}>Load signed-in devices</button>
    </div>
    {devices && <ul>{devices.map(device => <li key={device.id}>
      <span>{deviceLabels[device.id] || device.id}{device.current ? ' (This device)' : deviceLabels[device.id] ? ' · ' + device.id.slice(0, 8) : ''} · {new Date(device.createdAt).toLocaleString()}</span>
      {!device.current && <button className="quiet" disabled={busy} onClick={() => void run(async () => {
        await client.revokeDevice(session.token, device.id)
        await refreshDevices()
        setStatus('Device access revoked.')
      })}>Revoke access</button>}
    </li>)}</ul>}
    <label>Account action<select value={action} disabled={busy} onChange={event => {
      const next = event.target.value === 'delete' ? 'delete' : 'password'
      setAction(next)
      if (next === 'delete') {
        setBackupDays(null)
        void apiRequest(session.server + '/v1/auth/deletion-policy', {
          headers: { authorization: 'Bearer ' + session.token },
        }).then(async response => {
          if (!response.ok) return
          const { backupRetentionDays } = await response.json()
          if (Number.isInteger(backupRetentionDays) && backupRetentionDays > 0) setBackupDays(backupRetentionDays)
        }).catch(() => {})
      }
      setError('')
      setStatus('')
    }}>
      <option value="password">Change password</option>
      <option value="delete">Delete account</option>
    </select></label>
    <form key={action} onSubmit={event => void submit(event)}>
      <label>Current password<input name="currentPassword" type="password" required autoComplete="current-password" /></label>
      {action === 'password' ? <>
        <label>New password<input name="nextPassword" type="password" required autoComplete="new-password" /></label>
        <label>Confirm new password<input name="confirmPassword" type="password" required autoComplete="new-password" /></label>
      </> : <>
        <p>Deletion removes active server data and disables sync on all devices. Copies on other devices remain until removed there.</p>
        <p>{backupDays === null
          ? 'Encrypted backups may retain copies. Ask the server operator for the retention period.'
          : `Encrypted backups may retain copies for up to ${backupDays} days.`}</p>
        <label>Type your handle to confirm<input name="confirmHandle" autoComplete="off" required /></label>
      </>}
      <button disabled={busy}>{action === 'password' ? 'Change password' : 'Permanently delete account'}</button>
    </form>
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </details>
}
