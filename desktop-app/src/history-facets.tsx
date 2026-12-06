import { useMemo } from 'react'
import type { TimelineEvent } from './timeline.ts'

const axes = [
  ['device', 'Recording device'],
  ['workTarget', 'Work target'],
  ['type', 'Event type'],
  ['workspace', 'Workspace'],
  ['repository', 'Repository'],
  ['branch', 'Branch'],
] as const

type Axis = typeof axes[number][0]
export type FacetSelections = Partial<Record<Axis, string[]>>

function facet(event: TimelineEvent, axis: Axis): { key: string; label: string } {
  const data = event.payload as Record<string, unknown> | null
  if (axis === 'branch' && data?.detachedHead === true) return { key: 'detached', label: 'Detached HEAD' }
  const value = axis === 'device' ? event.deviceId : axis === 'type' ? event.type : data?.[axis]
  if (typeof value !== 'string' || !value.trim()) return { key: 'unset', label: 'Not set' }
  return { key: 'value:' + value, label: value }
}

export function matchesFacets(event: TimelineEvent, selections: FacetSelections) {
  return axes.every(([axis]) => {
    const selected = selections[axis]
    return !selected?.length || selected.includes(facet(event, axis).key)
  })
}

export function HistoryFacets({ events, selections, onChange, disabled, deviceLabels }: {
  events: TimelineEvent[]
  selections: FacetSelections
  onChange: (value: FacetSelections) => void
  disabled: boolean
  deviceLabels: Record<string, string>
}) {
  const options = useMemo(() => axes.map(([axis, label]) => {
    const values = new Map<string, string>()
    for (const event of events) {
      const { key, label } = facet(event, axis)
      values.set(key, axis === 'device' && key.startsWith('value:') && deviceLabels[label]
        ? `${deviceLabels[label]} · ${label.slice(0, 8)}` : label)
    }
    for (const selected of selections[axis] ?? []) {
      if (!values.has(selected)) {
        values.set(selected, selected === 'unset' ? 'Not set' : selected === 'detached' ? 'Detached HEAD' : selected.slice(6))
      }
    }
    return { axis, label, values: [...values].sort((a, b) => a[1].localeCompare(b[1])) }
  }), [events, selections])
  const count = Object.values(selections).reduce((total, selected) => total + selected.length, 0)

  return <details className="summary">
    <summary>Event filters{count > 0 && ` (${count} selected)`}</summary>
    <div className="filters history-facets">
      {options.map(({ axis, label, values }) => <details key={axis}>
        <summary>{label}{!!selections[axis]?.length && ` (${selections[axis].length})`}</summary>
        <div className="history-facet-options">
          {values.length ? values.map(([key, value]) => {
            const selected = selections[axis] ?? []
            return <label className="check" key={key}>
              <input type="checkbox" checked={selected.includes(key)} disabled={disabled}
                onChange={event => {
                  const next = event.target.checked ? [...selected, key] : selected.filter(item => item !== key)
                  onChange({ ...selections, [axis]: next })
                }} />{value}
            </label>
          }) : <span>No values</span>}
        </div>
      </details>)}
      {count > 0 && <button className="quiet" disabled={disabled} onClick={() => onChange({})}>Clear event filters</button>}
    </div>
  </details>
}
