export interface TimelineEvent {
  eventId: string
  occurredAt: string
  type: string
  payload: unknown
  deviceId?: string
}

export function appUsage(events: TimelineEvent[], date: string) {
  const totals = new Map<string, number>()
  const dayStart = date ? Date.parse(date + 'T00:00:00Z') : -Infinity
  const dayEnd = date ? dayStart + 86_400_000 : Infinity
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
