export interface TimelineEvent {
  eventId: string
  occurredAt: string
  type: string
  payload: unknown
  deviceId?: string
}

export function localDateString(date: Date) {
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function addLocalDays(date: Date, days: number) {
  const next = new Date(date)
  next.setDate(date.getDate() + days)
  next.setHours(0, 0, 0, 0)
  return next.getTime()
}

export function localDateRange(from: string, through: string) {
  const start = from ? Date.parse(from + 'T00:00:00') : -Infinity
  const end = through ? addLocalDays(new Date(through + 'T00:00:00'), 1) : Infinity
  return start < end ? { start, end } : null
}

type DateRange = NonNullable<ReturnType<typeof localDateRange>>

export function matchesDateRange(event: TimelineEvent, range: DateRange) {
  const start = Date.parse(event.occurredAt)
  if (start >= range.start && start < range.end) return true
  if (start >= range.start || (event.type !== 'window.active' && event.type !== 'presence.interval' && event.type !== 'git.branch_interval' && event.type !== 'ide.repository_interval')) return false
  const endedAt = (event.payload as { endedAt?: unknown } | null)?.endedAt
  return typeof endedAt === 'string' && Date.parse(endedAt) > range.start
}

export function appUsage(events: TimelineEvent[], range: DateRange | null) {
  if (!range) return []
  const totals = new Map<string, number>()
  const { start: dayStart, end: dayEnd } = range
  for (const event of events) {
    if (event.type !== 'window.active' || !event.payload || typeof event.payload !== 'object') continue
    const { app, endedAt } = event.payload as Record<string, unknown>
    if (typeof app !== 'string' || typeof endedAt !== 'string') continue
    const elapsed = Math.min(Date.parse(endedAt), dayEnd) - Math.max(Date.parse(event.occurredAt), dayStart)
    if (!Number.isFinite(elapsed) || elapsed <= 0) continue
    totals.set(app, (totals.get(app) ?? 0) + elapsed)
  }
  return [...totals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}
