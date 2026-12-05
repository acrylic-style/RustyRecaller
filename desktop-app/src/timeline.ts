export interface TimelineEvent {
  eventId: string
  occurredAt: string
  type: string
  payload: unknown
  deviceId?: string
}

export function utcDateRange(from: string, through: string) {
  const start = from ? Date.parse(from + 'T00:00:00Z') : -Infinity
  const end = through ? Date.parse(through + 'T00:00:00Z') + 86_400_000 : Infinity
  return start < end ? { start, end } : null
}

type DateRange = NonNullable<ReturnType<typeof utcDateRange>>

export function matchesDateRange(event: TimelineEvent, range: DateRange) {
  const start = Date.parse(event.occurredAt)
  if (start >= range.start && start < range.end) return true
  if (start >= range.start || (event.type !== 'window.active' && event.type !== 'presence.interval')) return false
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
