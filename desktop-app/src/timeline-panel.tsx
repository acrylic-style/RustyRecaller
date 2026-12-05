import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import type { TimelineEvent } from './timeline.ts'

const HOUR = 3_600_000
const MARK_LIMIT = 240
const timestamp = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC',
})
const axisTime = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
})

function describe(event: TimelineEvent) {
  const payload = event.payload as Record<string, unknown> | null
  const field = (name: string) => {
    const value = payload?.[name]
    return typeof value === 'string' ? value : ''
  }
  switch (event.type) {
    case 'presence.interval': {
      const status = payload?.afk === true ? 'AFK' : 'Active'
      return { lane: 'Presence', label: status, detail: '', colorKey: status }
    }
    case 'window.active':
      return { lane: 'Active window', label: field('app') || 'Window', detail: field('title'), colorKey: field('app') }
    case 'ide.file_activated':
      return { lane: 'VS Code · ' + (field('workspace') || 'Unknown workspace'), label: field('relativePath') || 'File opened', detail: '', colorKey: field('workspace') }
    case 'git.branch_switched':
    case 'git.commit':
      return { lane: 'Git', label: event.type === 'git.commit' ? 'Commit' : 'Branch switch',
        detail: [field('repository'), field('branch'), field('commit').slice(0, 8)].filter(Boolean).join(' · '),
        colorKey: field('repository') }
    default:
      return { lane: 'Other activity', label: event.type, detail: '', colorKey: event.type }
  }
}

function color(key: string) {
  if (key === 'AFK') return '#b3bdcc'
  if (key === 'Active') return '#8ce1b5'
  let hash = 0
  for (const character of key) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0
  return `hsl(${hash % 360} 65% 72%)`
}

export function TimelinePanel({ events }: { events: TimelineEvent[] }) {
  const [hours, setHours] = useState(6)
  const [offset, setOffset] = useState(0)
  const [detail, setDetail] = useState('')
  const [hover, setHover] = useState<{ id: string; x: number; y: number; above: boolean } | null>(null)

  useEffect(() => {
    if (!hover) return
    const close = () => setHover(null)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [hover])
  const { records, first, last, devices } = useMemo(() => {
    let first = Infinity
    let last = -Infinity
    const devices = new Set<string | undefined>()
    const records = events.map(event => {
      const start = Date.parse(event.occurredAt)
      const endValue = (event.payload as { endedAt?: unknown } | null)?.endedAt
      const end = typeof endValue === 'string' ? Date.parse(endValue) : NaN
      const stop = Number.isFinite(end) && end > start ? end : start
      first = Math.min(first, start)
      last = Math.max(last, stop)
      devices.add(event.deviceId)
      return { event, start, stop }
    }).sort((a, b) => a.start - b.start)
    return { records, first, last, devices }
  }, [events])
  const span = hours * HOUR
  const latestEnd = Math.ceil((last + 1) / span) * span
  const maxOffset = Math.max(0, Math.ceil((latestEnd - first) / span) - 1)
  const page = Math.min(offset, maxOffset)
  const end = latestEnd - page * span
  const start = end - span
  const lanes = useMemo(() => {
    const lanes = new Map<string, { name: string; marks: {
      id: string; left: number; width: number; label: string; detail: string; when: string; text: string; background: string
    }[] }>()
    for (const { event, start: onset, stop } of records) {
      if (onset >= end) break
      if (stop < start || (stop === start && onset < start)) continue
      const { lane, label, detail, colorKey } = describe(event)
      const key = JSON.stringify([lane, event.deviceId])
      const name = devices.size > 1 ? `${lane} · ${event.deviceId?.slice(0, 8) || 'Unknown device'}` : lane
      const row = lanes.get(key) ?? { name, marks: [] }
      lanes.set(key, row)
      const left = (Math.max(onset, start) - start) / span * 100
      const width = (Math.min(stop, end) - Math.max(onset, start)) / span * 100
      const when = timestamp.format(onset) + (stop > onset ? ' – ' + timestamp.format(stop) : '') + ' UTC'
      row.marks.push({
        id: event.eventId, left, width, label, detail, when,
        text: [label, detail, when].filter(Boolean).join(' · '), background: color(colorKey),
      })
    }
    return [...lanes.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name))
  }, [records, devices, start, end, span])

  const hoveredMark = hover ? lanes.map(([, lane]) => lane.marks.find(mark => mark.id === hover.id)).find(Boolean) : undefined

  function showPage(nextPage: number) {
    setDetail('')
    setHover(null)
    setOffset(nextPage)
  }

  return <section className="panel" aria-labelledby="timeline-heading">
    <h2 id="timeline-heading">Activity timeline</h2>
    {!records.length ? <p className="timeline-detail">No events to display.</p> : <>
      <div className="card-heading timeline-controls">
        <label>Time window<select value={hours} onChange={event => {
          setHours(Number(event.target.value))
          showPage(0)
        }}>
          <option value={0.25}>15 minutes</option><option value={1}>1 hour</option><option value={6}>6 hours</option><option value={24}>24 hours</option>
        </select></label>
        <nav className="inline-actions" aria-label="Timeline time window">
          <button className="quiet" disabled={page >= maxOffset} onClick={() => showPage(page + 1)}>Earlier</button>
          <button className="quiet" disabled={page <= 0} onClick={() => showPage(page - 1)}>Later</button>
        </nav>
      </div>
      <p className="timeline-detail">{timestamp.format(start)} – {timestamp.format(end)} UTC</p>
      {lanes.length ? <div className="timeline-chart">
        <div className="timeline-row"><span /><div className="timeline-axis">
          {Array.from({ length: 5 }, (_, i) => <span key={i}>{axisTime.format(start + span * i / 4)}</span>)}
        </div></div>
        {lanes.map(([key, { name, marks }]) => {
          const step = Math.max(1, Math.ceil(marks.length / MARK_LIMIT))
          return <div className="timeline-row" key={key}>
            <div className="timeline-lane-name">{name}{step > 1 && <small>{Math.ceil(marks.length / step)} / {marks.length} shown · narrow time window</small>}</div>
            <div className="timeline-track">
              {marks.filter((_, index) => index % step === 0).map(mark => <button
                key={mark.id} className="timeline-mark" aria-label={mark.text}
                style={{ left: mark.left + '%', width: `max(3px, ${mark.width}%)`, background: mark.background }}
                onPointerEnter={event => {
                  if (event.pointerType === 'touch') return
                  const { top, bottom } = event.currentTarget.getBoundingClientRect()
                  const above = window.innerHeight - bottom < Math.min(180, top)
                  setHover({ id: mark.id, x: event.clientX, y: above ? top : bottom, above })
                }}
                onPointerLeave={() => setHover(null)}
                onKeyDown={event => { if (event.key === 'Escape') setHover(null) }}
                onFocus={() => setDetail(mark.text)} onClick={() => setDetail(mark.text)}>
                {mark.width >= 8 ? mark.label : ''}
              </button>)}
            </div>
          </div>
        })}
      </div> : <p className="timeline-detail">No events in this time window.</p>}
      {hover && hoveredMark && createPortal(
        <div className="timeline-tooltip" aria-hidden="true" style={{
          left: `clamp(8px, ${hover.x - 16}px, max(8px, calc(100vw - 328px)))`,
          top: hover.above ? undefined : hover.y + 8,
          bottom: hover.above ? window.innerHeight - hover.y + 8 : undefined,
          maxHeight: Math.max(0, (hover.above ? hover.y : window.innerHeight - hover.y) - 16),
        }}>
          <strong><span style={{ background: hoveredMark.background }} />{hoveredMark.label}</strong>
          {hoveredMark.detail && <div className="timeline-tooltip-detail">{hoveredMark.detail}</div>}
          <div className="timeline-tooltip-time">{hoveredMark.when}</div>
        </div>, document.body,
      )}
      {detail && <p className="timeline-detail" role="status">{detail}</p>}
    </>}
  </section>
}
