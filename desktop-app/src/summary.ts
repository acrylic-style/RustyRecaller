import { parseServerUrl } from './auth.ts'

import type { TimelineEvent } from './timeline.ts'

export interface SummaryInput {
  eventId: string
  ref: number
  occurredAt: string
  type: string
  details: string
}

export interface SummaryItem {
  text: string
  eventIds: string[]
}

export function prepareSummary(events: TimelineEvent[], from: string, through: string) {
  if (!from || !through || from > through) throw new Error('Choose a valid UTC date range.')
  const beginning = Date.parse(from + 'T00:00:00Z')
  const end = Date.parse(through + 'T00:00:00Z') + 86_400_000
  const selected = events.filter(event => {
    const instant = Date.parse(event.occurredAt)
    return instant >= beginning && instant < end
  })
  if (!selected.length) throw new Error('No events in this date range.')
  if (selected.length > 200) throw new Error('Choose a range with at most 200 events.')
  return selected.map((event, index): SummaryInput => ({
    eventId: event.eventId,
    ref: index + 1,
    type: event.type,
    occurredAt: new Date(event.occurredAt).toISOString(),
    details: (JSON.stringify(event.payload) ?? '').slice(0, 4096),
  }))
}

export function summaryBody(items: SummaryInput[]) {
  if (!items.length) throw new Error('Select at least one event.')
  const events = items.map(({ ref, type, occurredAt, details }) => ({ ref, type, occurredAt, details }))
  if (new TextEncoder().encode(JSON.stringify({ events })).byteLength > 256 * 1024) {
    throw new Error('Select fewer events to fit the summary limit.')
  }
  return events
}

export function linkSummary(output: unknown, input: SummaryInput[]): SummaryItem[] {
  const items = (output as { items?: unknown } | null)?.items
  if (!Array.isArray(items) || !items.length || items.length > 30) throw new Error('Invalid summary response.')
  const byRef = new Map(input.map(event => [event.ref, event.eventId]))
  return items.map(item => {
    if (!item || typeof item.text !== 'string' || !item.text.trim()
      || !Array.isArray(item.refs) || !item.refs.length || item.refs.length > 200
      || item.refs.some((ref: unknown) => typeof ref !== 'number' || !byRef.has(ref))) {
      throw new Error('The summary contains an invalid event reference.')
    }
    return { text: item.text, eventIds: [...new Set<string>(item.refs.map((ref: number) => byRef.get(ref)!))] }
  })
}

export function providerEndpoint(origin: string) {
  const base = parseServerUrl(origin)
  return base + '/chat/completions'
}
