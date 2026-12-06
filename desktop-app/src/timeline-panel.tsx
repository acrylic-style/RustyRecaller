import type { ReactNode } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { TimelineEvent } from './timeline.ts'

const HOUR = 3_600_000
const MIN_ZOOM = 1000
const MARK_LIMIT = 240
const timestamp = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
})
const axisSeconds = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit', second: '2-digit',
})
const axisTime = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit', minute: '2-digit',
})

function describe(event: TimelineEvent) {
  const payload = event.payload as Record<string, unknown> | null
  const field = (name: string) => {
    const value = payload?.[name]
    return typeof value === 'string' ? value : ''
  }
  switch (event.type) {
    case 'local.screenshot':
      return { lane: 'Screenshots', label: 'Screenshot', detail: '', colorKey: 'Screenshot' }
    case 'presence.interval': {
      const status = payload?.afk === true ? 'AFK' : 'Active'
      return { lane: 'Presence', label: status, detail: '', colorKey: status }
    }
    case 'window.active':
      return { lane: 'Active window', label: field('app') || 'Window', detail: field('title'), colorKey: field('app') }
    case 'ide.file_activated': {
      const workspace = field('workspace') || 'Unknown workspace'
      const target = field('workTarget')
      const lane = target && target !== 'Local' ? `VS Code · ${target} · ${workspace}` : `VS Code · ${workspace}`
      const detail = [field('repository'), payload?.detachedHead === true ? 'Detached HEAD' : field('branch')].filter(Boolean).join(' · ')
      return { lane, label: field('relativePath') || 'File opened', detail, colorKey: workspace }
    }
    case 'shell.command':
      return { lane: 'Linux shell', label: field('command') || 'Command',
        detail: `${payload?.durationMs ?? '?'} ms · exit ${payload?.exitCode ?? '?'}`, colorKey: field('command') }
    case 'ide.repository_interval': {
      const repository = field('repository')
      const branch = payload?.detachedHead === true ? 'Detached HEAD' : field('branch')
      return { lane: 'Active Git Repository', label: [repository, branch].filter(Boolean).join(' · '),
        detail: '', colorKey: repository }
    }
    case 'git.branch_interval': {
      const repository = field('repository') || 'Unknown repository'
      const branch = payload?.detachedHead === true ? 'Detached HEAD' : field('branch') || 'Unknown branch'
      return { lane: `Git Branch - ${repository}`, label: branch, detail: repository, colorKey: branch }
    }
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

export function TimelinePanel({ events, onScreenshot, selectedScreenshot, through, children }: {
  events: TimelineEvent[]
  onScreenshot: (id: string) => void
  selectedScreenshot?: string
  through?: number
  children?: ReactNode
}) {
  const [hours, setHours] = useState(6)
  const [offset, setOffset] = useState(0)
  const [now, setNow] = useState(Date.now)
  const [pagingAnchor, setPagingAnchor] = useState<number>()

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [])
  const [zoom, setZoom] = useState<{ start: number; end: number } | null>(null)
  const [selection, setSelection] = useState<{ left: number; right: number } | null>(null)
  const axis = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x: number; left: number; width: number; start: number; span: number; mode: 'select' | 'start' | 'end' | 'pan'; moved: boolean } | null>(null)
  const [panning, setPanning] = useState(false)
  const [detail, setDetail] = useState('')
  const [groupDetails, setGroupDetails] = useState<string[]>([])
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
  const { records, first, devices } = useMemo(() => {
    let first = Infinity
    const devices = new Set<string | undefined>()
    const records = events.map(event => {
      const start = Date.parse(event.occurredAt)
      const endValue = (event.payload as { endedAt?: unknown } | null)?.endedAt
      const end = typeof endValue === 'string' ? Date.parse(endValue) : NaN
      const stop = Number.isFinite(end) && end > start ? end : start
      first = Math.min(first, start)
      devices.add(event.deviceId)
      return { event, start, stop }
    }).sort((a, b) => a.start - b.start)
    const lastBranch = new Map<string, typeof records[number]>()
    const merged = records.filter(record => {
      const { event, start, stop } = record
      if ((event.type !== 'git.branch_interval' && event.type !== 'ide.repository_interval') || !event.payload || stop <= start) return true
      const payload = event.payload as { repository?: string; branch?: string; detachedHead?: boolean }
      const key = JSON.stringify([event.deviceId, event.type, payload.repository])
      const previous = lastBranch.get(key)
      const previousPayload = previous?.event.payload as typeof payload | undefined
      if (previous?.stop === start && previousPayload?.branch === payload.branch
        && previousPayload?.detachedHead === payload.detachedHead) {
        previous.stop = stop
        return false
      }
      lastBranch.set(key, record)
      return true
    })
    return { records: merged, first, devices }
  }, [events])
  const presetSpan = hours * HOUR
  const liveEnd = Math.min(now, through ?? Infinity)
  const latestEnd = pagingAnchor ?? liveEnd
  const maxOffset = Math.max(0, Math.ceil((latestEnd - first) / presetSpan) - 1)
  const earliestStart = latestEnd - (maxOffset + 1) * presetSpan
  const page = Math.min(offset, maxOffset)
  const end = zoom?.end ?? latestEnd - page * presetSpan
  const start = zoom?.start ?? end - presetSpan
  const span = end - start
  const lanes = useMemo(() => {
    const lanes = new Map<string, { name: string; marks: {
      id: string; screenshot: boolean; left: number; width: number; label: string; detail: string; when: string; text: string; background: string
    }[] }>()
    for (const { event, start: onset, stop } of records) {
      if (onset >= end) break
      if (onset < start && stop <= start) continue
      const { lane, label, detail, colorKey } = describe(event)
      const key = JSON.stringify([lane, event.deviceId])
      const name = devices.size > 1 ? `${lane} · ${event.deviceId?.slice(0, 8) || 'Unknown device'}` : lane
      const row = lanes.get(key) ?? { name, marks: [] }
      lanes.set(key, row)
      const left = (Math.max(onset, start) - start) / span * 100
      const width = (Math.min(stop, end) - Math.max(onset, start)) / span * 100
      const when = timestamp.format(onset) + (stop > onset ? ' – ' + timestamp.format(stop) : '')
      row.marks.push({
        id: event.eventId, screenshot: event.type === 'local.screenshot', left, width, label, detail, when,
        text: [label, detail, when].filter(Boolean).join(' · '), background: color(colorKey),
      })
    }
    return [...lanes.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name))
  }, [records, devices, start, end, span])

  const hoveredMark = hover ? lanes.map(([, lane]) => lane.marks.find(mark => mark.id === hover.id)).find(Boolean) : undefined

  function showPage(nextPage: number) {
    setDetail('')
    setGroupDetails([])
    setHover(null)
    setZoom(null)
    setOffset(nextPage)
    setPagingAnchor(nextPage > 0 ? latestEnd : undefined)
    if (nextPage === 0) setNow(Date.now())
  }

  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !event.isPrimary) return
    const bounds = axis.current?.getBoundingClientRect()
    if (!bounds?.width || event.clientX < bounds.left || event.clientX > bounds.right) return
    const edge = (event.target as HTMLElement).closest<HTMLElement>('[data-zoom-edge]')?.dataset.zoomEdge
    const mode = edge === 'start' || edge === 'end' ? edge : zoom ? 'pan' : 'select'
    drag.current = {
      id: event.pointerId, x: event.clientX, left: bounds.left, width: bounds.width, start, span, mode, moved: false,
    }
  }

  function selectedRange(gesture: NonNullable<typeof drag.current>, x: number) {
    const fraction = (x - gesture.left) / gesture.width
    const toTime = (at: number) => gesture.start + Math.max(0, Math.min(1, at)) * gesture.span
    const original = toTime((gesture.x - gesture.left) / gesture.width)
    const current = toTime(fraction)
    const stop = gesture.start + gesture.span
    const shift = (x - gesture.x) / gesture.width * gesture.span
    if (gesture.mode === 'start') return {
      start: Math.max(earliestStart, Math.min(stop - MIN_ZOOM, gesture.start + shift)), end: stop,
    }
    if (gesture.mode === 'end') return {
      start: gesture.start, end: Math.min(latestEnd, Math.max(gesture.start + MIN_ZOOM, stop + shift)),
    }
    return { start: Math.min(original, current), end: Math.max(original, current) }
  }

  function movePan(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current
    if (!gesture || gesture.id !== event.pointerId) return
    const delta = event.clientX - gesture.x
    if (!gesture.moved) {
      if (Math.abs(delta) < 5) return
      gesture.moved = true
      event.currentTarget.setPointerCapture(event.pointerId)
      setPanning(true)
      setGroupDetails([])
      setHover(null)
    }
    if (gesture.mode === 'pan') {
      const nextStart = Math.max(earliestStart, Math.min(latestEnd - gesture.span, gesture.start - delta / gesture.width * gesture.span))
      setZoom({ start: nextStart, end: nextStart + gesture.span })
      return
    }
    const range = selectedRange(gesture, event.clientX)
    setSelection({
      left: Math.max(0, (range.start - gesture.start) / gesture.span * 100),
      right: Math.max(0, (gesture.start + gesture.span - range.end) / gesture.span * 100),
    })
  }

  function endPan(event: PointerEvent<HTMLDivElement>) {
    const gesture = drag.current
    if (!gesture || gesture.id !== event.pointerId) return
    if (event.type === 'pointerup' && gesture.moved && gesture.mode !== 'pan') {
      const range = selectedRange(gesture, event.clientX)
      if (range.end - range.start >= MIN_ZOOM) setZoom(range)
    }
    drag.current = null
    setPanning(false)
    setSelection(null)
  }

  return <section className="panel" aria-labelledby="timeline-heading">
    <h2 id="timeline-heading">Activity timeline</h2>
    {!records.length ? <p className="timeline-detail">No events to display.</p> : <>
      <div className="card-heading timeline-controls">
        <label>Time window<select value={hours} onChange={event => {
          setHours(Number(event.target.value))
          showPage(0)
        }}>
          <option value={0.25}>Last 15 minutes</option><option value={1}>Last hour</option><option value={6}>Last 6 hours</option><option value={24}>Last 24 hours</option>
        </select></label>
        <nav className="inline-actions" aria-label="Timeline time window">
          {zoom && <button className="quiet" onClick={() => showPage(page)}>Reset zoom</button>}
          <button className="quiet" disabled={!zoom && page >= maxOffset} onClick={() => showPage(Math.min(maxOffset, page + 1))}>Earlier</button>
          <button className="quiet" disabled={!zoom && page <= 0} onClick={() => showPage(Math.max(0, page - 1))}>Later</button>
        </nav>
      </div>
      <p className="timeline-detail">{timestamp.format(start)} – {timestamp.format(end)}</p>
      <div className="timeline-chart" data-panning={panning} data-zoomed={!!zoom}
        onPointerDown={startPan} onPointerMove={movePan} onPointerUp={endPan}
        onPointerCancel={endPan} onLostPointerCapture={endPan}
        onPointerLeave={event => { if (!drag.current?.moved) endPan(event) }}>
        <div className="timeline-row"><span /><div className="timeline-axis" ref={axis}>
          {Array.from({ length: 5 }, (_, i) => <span key={i}>{(span < 240_000 ? axisSeconds : axisTime).format(start + span * i / 4)}</span>)}
        </div></div>
        {lanes.map(([key, { name, marks }]) => {
          const groups = new Map<number, typeof marks>()
          marks.forEach((mark, index) => {
            const bucket = marks.length <= MARK_LIMIT ? index : Math.floor(mark.left * MARK_LIMIT / 100)
            const group = groups.get(bucket)
            if (group) group.push(mark)
            else groups.set(bucket, [mark])
          })
          return <div className="timeline-row" key={key}>
            <div className="timeline-lane-name">{name}{groups.size < marks.length && <small>{marks.length} events · nearby events grouped</small>}</div>
            <div className="timeline-track">
              {[...groups.values()].map(group => {
                const mark = group[0]
                if (group.length > 1) return <button
                  key={mark.id} className="timeline-mark timeline-group"
                  aria-label={mark.screenshot ? `${group.length} screenshots · open newest` : group.length + ' events · show details'}
                  aria-current={mark.screenshot && group.some(item => item.id === selectedScreenshot) ? 'true' : undefined}
                  style={{ left: mark.left + '%' }}
                  onClick={() => {
                    setDetail('')
                    if (mark.screenshot) {
                      setGroupDetails([])
                      onScreenshot(group[group.length - 1].id)
                    } else setGroupDetails(group.map(event => event.text))
                  }}>
                  {group.length}
                </button>
                return <button
                key={mark.id} className="timeline-mark" aria-label={mark.text}
                aria-current={mark.screenshot && mark.id === selectedScreenshot ? 'true' : undefined}
                style={{ left: mark.left + '%', width: `max(3px, ${mark.width}%)`, background: mark.background }}
                onPointerEnter={event => {
                  if (event.pointerType === 'touch' || drag.current?.moved) return
                  const { top, bottom } = event.currentTarget.getBoundingClientRect()
                  const above = window.innerHeight - bottom < Math.min(180, top)
                  setHover({ id: mark.id, x: event.clientX, y: above ? top : bottom, above })
                }}
                onPointerLeave={() => setHover(null)}
                onKeyDown={event => { if (event.key === 'Escape') setHover(null) }}
                onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setDetail(mark.text) }} onClick={() => {
                  setGroupDetails([])
                  setDetail(mark.text)
                  if (mark.screenshot) onScreenshot(mark.id)
                }}>
                {mark.width >= 8 ? mark.label : ''}
              </button>
              })}
            </div>
          </div>
        })}
        {(zoom || selection) && <div className="timeline-zoom-overlay" aria-hidden="true">
          <div className="timeline-zoom-track">
            {selection && <div className="timeline-selection" style={{ left: selection.left + '%', right: selection.right + '%' }} />}
            {zoom && <><span data-zoom-edge="start" /><span data-zoom-edge="end" /></>}
          </div>
        </div>}
      {!lanes.length && <p className="timeline-detail timeline-gap">No events in this time window.</p>}
      </div>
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
      {!!groupDetails.length && <ul className="timeline-group-details" aria-label="Grouped timeline events">
        {groupDetails.map((text, index) => <li key={index}>{text}</li>)}
      </ul>}
      {detail && <p className="timeline-detail" role="status">{detail}</p>}
    </>}
    {children}
  </section>
}
