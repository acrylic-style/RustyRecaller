import { invoke } from '@tauri-apps/api/core'
import { useEffect, useState } from 'react'
import { decodeBytes, decryptScreenshot, encodeBytes, encryptScreenshot } from './crypto.ts'
import type { TimelineEvent } from './timeline.ts'

export function captureTime(id: string) {
  return Number(id.slice(0, 13))
}

export async function persistScreenshot(key: CryptoKey, event: TimelineEvent) {
  const { app, bmp } = event.payload as { app: string; bmp: string }
  const id = String(Date.parse(event.occurredAt)).padStart(13, '0') + '_' + event.eventId
  const image = await createImageBitmap(new Blob([decodeBytes(bmp)], { type: 'image/bmp' }))
  try {
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error('Screenshot encoder unavailable.')
    context.drawImage(image, 0, 0)
    const compressed = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Screenshot encoding failed.')), 'image/webp', 0.90)
    })
    const ciphertext = await encryptScreenshot(key, id, {
      app, type: compressed.type, bytes: encodeBytes(new Uint8Array(await compressed.arrayBuffer())),
    })
    await invoke('save_screenshot', { id, ciphertext })
  } finally {
    image.close()
  }
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })

export function ScreenshotsPanel({ ids, visible, selected, onSelect, refresh, getKey, captureError }: {
  ids: string[]
  visible: string[]
  selected?: string
  onSelect: (id?: string) => void
  refresh: () => Promise<void>
  getKey: () => Promise<CryptoKey>
  captureError: string
}) {
  const [count, setCount] = useState(30)
  const [preview, setPreview] = useState<{ id: string; url: string; app: string }>()
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    setPreview(undefined)
    if (!selected) return
    let active = true
    let url: string | undefined
    async function load(id: string) {
      try {
        const ciphertext = await invoke<string>('read_screenshot', { id })
        const value = await decryptScreenshot(await getKey(), id, ciphertext) as {
          app: string; type: string; bytes: string
        }
        if (!active) return
        url = URL.createObjectURL(new Blob([decodeBytes(value.bytes)], { type: value.type }))
        setPreview({ id, url, app: value.app })
      } catch (failure) {
        if (active) setError(String(failure))
      }
    }
    setError('')
    void load(selected)
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [selected])

  async function remove(target: string[]) {
    if (!target.length || deleting || !window.confirm(`Delete ${target.length} local screenshot(s)?`)) return
    setDeleting(true)
    setError('')
    if (selected && target.includes(selected)) onSelect(undefined)
    try {
      await invoke('delete_screenshots', { ids: target })
    } catch (failure) {
      setError(String(failure))
    } finally {
      await refresh().catch(failure => setError(String(failure)))
      setDeleting(false)
    }
  }

  return <section className="panel" aria-labelledby="screenshots-heading">
    <h2 id="screenshots-heading">Local screenshots</h2>
    <p>{visible.length} in the selected dates · {ids.length} on this device</p>
    <div className="header-actions">
      <button className="quiet" disabled={!visible.length || deleting} onClick={() => void remove(visible)}>Delete screenshots in date range</button>
      <button className="quiet" disabled={!ids.length || deleting} onClick={() => void remove(ids)}>Delete all screenshots</button>
    </div>
    {selected && <div>
      {preview && preview.id === selected && <figure>
        <img src={preview.url} alt={preview.app + ' screenshot'} style={{ maxWidth: '100%' }} />
        <figcaption>{preview.app} · {dateTime.format(captureTime(selected))}</figcaption>
      </figure>}
      {!error && preview?.id !== selected && <p role="status">Loading screenshot…</p>}
      <div className="header-actions">
        <button className="quiet" onClick={() => onSelect(undefined)}>Close preview</button>
        <button className="quiet" disabled={deleting} onClick={() => void remove([selected])}>Delete this screenshot</button>
      </div>
    </div>}
    {!!visible.length && <details>
      <summary>Browse screenshots</summary>
      <ul>{visible.slice(0, count).map(id => <li key={id}>
        <button className="quiet" onClick={() => onSelect(id)}>{dateTime.format(captureTime(id))}</button>
      </li>)}</ul>
      {count < visible.length && <button className="quiet" onClick={() => setCount(count + 30)}>Show more</button>}
    </details>}
    {(error || captureError) && <p role="alert">{error || captureError}</p>}
  </section>
}
