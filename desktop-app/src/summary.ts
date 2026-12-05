import { parseServerUrl } from './auth.ts'

import { addLocalDays, localDateRange, localDateString } from './timeline.ts'
import type { TimelineEvent } from './timeline.ts'

export interface SummaryInput {
  eventIds: string[]
  ref: number
  occurredAt: string
  type: string
  details: string
  through: number
}

export interface SummaryItem {
  text: string
  eventIds: string[]
}

const encoder = new TextEncoder()
const day = 86_400_000
const sources = ['window.active', 'ide.file_activated', 'git.commit', 'git.branch_switched']

type Bucket = {
  ids: Set<string>
  counts: Map<string, number>
  projects: Map<string, { commits: number; switches: number; added: number; deleted: number }>
  files: Map<string, number>
}

function aggregate(events: TimelineEvent[], start: number, end: number, width: number, includeNames: boolean, calendarDays = 0) {
  const base = new Date(start)
  const baseDay = Date.parse(localDateString(base) + 'T00:00:00Z')
  const slotAt = (time: number) => {
    if (!calendarDays) return start + Math.floor((time - start) / width) * width
    const date = Date.parse(localDateString(new Date(time)) + 'T00:00:00Z')
    return addLocalDays(base, Math.floor((date - baseDay) / (calendarDays * day)) * calendarDays)
  }
  const nextSlot = (slot: number) => calendarDays ? addLocalDays(new Date(slot), calendarDays) : slot + width
  const buckets = new Map<number, Map<string, Bucket>>()
  function bucket(at: number, event: TimelineEvent) {
    const slot = slotAt(at)
    if (!buckets.has(slot)) buckets.set(slot, new Map())
    const types = buckets.get(slot)!
    const type = event.type.startsWith('git.') ? 'git.activity' : event.type
    if (!types.has(type)) types.set(type, { ids: new Set(), counts: new Map(), projects: new Map(), files: new Map() })
    const group = types.get(type)!
    group.ids.add(event.eventId)
    return group
  }

  function count(map: Map<string, number>, name: unknown, amount = 1) {
    if (typeof name === 'string' && name) map.set(name.slice(0, 160), (map.get(name.slice(0, 160)) ?? 0) + amount)
  }

  for (const event of events) {
    if (!sources.includes(event.type) || !event.payload || typeof event.payload !== 'object') continue
    const time = Date.parse(event.occurredAt)
    const data = event.payload as Record<string, unknown>
    if (!Number.isFinite(time)) continue
    if (event.type === 'window.active') {
      const stop = Math.min(end, Date.parse(String(data.endedAt)))
      for (let cursor = Math.max(start, time); cursor < stop;) {
        const boundary = nextSlot(slotAt(cursor))
        const next = Math.min(boundary, stop)
        const group = bucket(cursor, event)
        count(group.counts, data.app, next - cursor)
        if (includeNames) count(group.files, data.title, next - cursor)
        cursor = next
      }
      continue
    }
    if (time < start || time >= end) continue
    const group = bucket(time, event)
    if (event.type === 'ide.file_activated') {
      count(group.files, data.relativePath)
      continue
    }
    const label = JSON.stringify([data.repository, data.branch]).slice(0, 240)
    const project = group.projects.get(label) ?? { commits: 0, switches: 0, added: 0, deleted: 0 }
    if (event.type === 'git.commit') project.commits++
    else project.switches++
    if (event.type === 'git.commit' && Array.isArray(data.files)) {
      for (const file of data.files) {
        if (!file || typeof file !== 'object') continue
        if (Number.isSafeInteger(file.added) && file.added >= 0) project.added += file.added
        if (Number.isSafeInteger(file.deleted) && file.deleted >= 0) project.deleted += file.deleted
        if (includeNames) count(group.files, file.relativePath)
      }
    }
    group.projects.set(label, project)
  }

  const top = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 5)
  return [...buckets].sort(([a], [b]) => a - b).flatMap(([slot, types]) => [...types].map(([type, group]) => {
    const totals = [...group.projects.values()].reduce((total, project) => ({
      commits: total.commits + project.commits, switches: total.switches + project.switches,
      added: total.added + project.added, deleted: total.deleted + project.deleted,
    }), { commits: 0, switches: 0, added: 0, deleted: 0 })
    const through = Math.min(nextSlot(slot), end)
    const compact = (details: object) => JSON.stringify({ through: new Date(through).toISOString(), eventCount: group.ids.size, ...details })
    const details = type === 'window.active'
      ? compact({ totalMilliseconds: [...group.counts.values()].reduce((a, b) => a + b, 0), appMilliseconds: top(group.counts), ...(includeNames ? { titleMilliseconds: top(group.files) } : {}) })
      : type === 'ide.file_activated'
        ? compact({ distinctPaths: group.files.size, ...(includeNames ? { topPaths: top(group.files) } : {}) })
        : compact({ ...totals, projectCount: group.projects.size, topProjects: [...group.projects].slice(0, 5), ...(includeNames ? { topPaths: top(group.files) } : {}) })
    return { ref: 0, eventIds: [...group.ids], occurredAt: new Date(slot).toISOString(), type, details, through }
  }))
}

export function prepareSummary(events: TimelineEvent[], from: string, through: string, includeNames = false) {
  const range = localDateRange(from, through)
  if (!range || !from || !through) throw new Error('Choose a valid date range.')
  const { start, end } = range
  if (end > addLocalDays(new Date(start), 366)) throw new Error('Choose a range of at most 366 days.')
  for (const [width, label, days] of [[day / 48, '30-minute', 0], [day, 'daily', 1], [7 * day, '7-day', 7]] as const) {
    const entries = aggregate(events, start, end, width, includeNames, days).map((item, index) => ({ ...item, ref: index + 1 }))
    if (!entries.length) throw new Error('No events in this date range.')
    if (entries.length <= 180 && entries.every(item => item.details.length <= 4096)
      && encoder.encode(JSON.stringify(wireItems(entries))).byteLength <= 16 * 1024) return { entries, label }
  }
  throw new Error('The aggregated history exceeds the summary limit. Choose a shorter range or exclude titles and paths.')
}

function wireItems(items: SummaryInput[]) {
  return items.map(({ ref, type, occurredAt, details }) => ({ ref, type, occurredAt, details }))
}

export function lookupSummary(events: TimelineEvent[], source: SummaryInput, includeNames: boolean, ref: number) {
  const start = Date.parse(source.occurredAt)
  const ids = new Set(source.eventIds)
  const candidates = aggregate(events.filter(event => ids.has(event.eventId)), start, source.through,
    Math.max(60_000, Math.ceil((source.through - start) / 6)), includeNames)
  let details = JSON.stringify(candidates.map(({ occurredAt, details }) => ({ occurredAt, aggregate: JSON.parse(details) })))
  if (details.length > 4096 || encoder.encode(details).byteLength > 7500) {
    details = JSON.stringify({ notice: 'Detailed breakdown exceeded the search budget.', aggregate: JSON.parse(source.details) })
  }
  if (details.length > 4096 || encoder.encode(details).byteLength > 7500) {
    details = JSON.stringify({ notice: 'Use the original aggregate for this interval.' })
  }
  return { ...source, ref, details }
}

export function summaryBody(items: SummaryInput[]) {
  if (!items.length) throw new Error('Select at least one event.')
  const events = wireItems(items)
  if (new TextEncoder().encode(JSON.stringify({ events })).byteLength > 256 * 1024) {
    throw new Error('Select fewer events to fit the summary limit.')
  }
  return events
}

export function linkSummary(output: unknown, input: SummaryInput[]): SummaryItem[] {
  const items = (output as { items?: unknown } | null)?.items
  if (!Array.isArray(items) || !items.length || items.length > 30) throw new Error('Invalid summary response.')
  const byRef = new Map(input.map(event => [event.ref, event.eventIds]))
  return items.map(item => {
    if (!item || typeof item.text !== 'string' || !item.text.trim()
      || !Array.isArray(item.refs) || !item.refs.length || item.refs.length > 200
      || item.refs.some((ref: unknown) => typeof ref !== 'number' || !byRef.has(ref))) {
      throw new Error('The summary contains an invalid event reference.')
    }
    return { text: item.text, eventIds: [...new Set<string>(item.refs.flatMap((ref: number) => byRef.get(ref)!))] }
  })
}

export function providerEndpoint(origin: string) {
  const base = parseServerUrl(origin)
  return base + '/chat/completions'
}
