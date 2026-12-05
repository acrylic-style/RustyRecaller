import { useMemo, useState } from 'react'
import type { TimelineEvent } from './timeline.ts'

const PAGE_SIZE = 50
const timestamp = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC',
})

function describe(event: TimelineEvent) {
  const payload = event.payload as Record<string, unknown> | null
  const field = (name: string) => {
    const value = payload?.[name]
    return typeof value === 'string' ? value : ''
  }

  switch (event.type) {
    case 'window.active':
      return { label: 'Window activity', detail: [field('app'), field('title')].filter(Boolean).join(' · ') }
    case 'ide.file_activated':
      return { label: 'File opened', detail: field('relativePath') }
    case 'git.branch_switched':
      return { label: 'Git branch switch', detail: [field('repository'), field('branch')].filter(Boolean).join(' · ') }
    case 'git.commit':
      return { label: 'Git commit', detail: [field('repository'), field('branch'), field('commit').slice(0, 8)].filter(Boolean).join(' · ') }
    default:
      return { label: event.type, detail: '' }
  }
}

export function TimelinePanel({ events }: { events: TimelineEvent[] }) {
  const [requestedPage, setPage] = useState(0)
  const ordered = useMemo(() => events
    .map(event => ({ event, time: Date.parse(event.occurredAt) }))
    .sort((a, b) => b.time - a.time || a.event.eventId.localeCompare(b.event.eventId)), [events])
  const pageCount = Math.ceil(ordered.length / PAGE_SIZE)
  const page = Math.min(requestedPage, Math.max(0, pageCount - 1))
  const start = page * PAGE_SIZE
  const visible = ordered.slice(start, start + PAGE_SIZE)

  return <section className="panel" aria-labelledby="timeline-heading">
    <h2 id="timeline-heading">Timeline (UTC)</h2>
    {!visible.length ? <p className="timeline-empty">No events to display.</p> : <>
      <ol className="timeline-list">
        {visible.map(({ event, time }) => {
          const { label, detail } = describe(event)
          return <li key={event.eventId}>
            <time dateTime={event.occurredAt}>{timestamp.format(time)}</time>
            <div><strong>{label}</strong>{detail && <div className="timeline-detail">{detail}</div>}</div>
          </li>
        })}
      </ol>
      <div className="results-bar timeline-pagination">
        <span aria-live="polite">{(start + 1).toLocaleString()}–{(start + visible.length).toLocaleString()} of {ordered.length.toLocaleString()}</span>
        {pageCount > 1 && <nav className="inline-actions" aria-label="Timeline pages">
          <button className="quiet" disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</button>
          <button className="quiet" disabled={page + 1 >= pageCount} onClick={() => setPage(page + 1)}>Older</button>
        </nav>}
      </div>
    </>}
  </section>
}
