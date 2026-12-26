export type LayerState = 'enabled' | 'disabled' | 'uninstalled'

export interface LayerSnapshot {
  rows: ReadonlyMap<string, boolean>
  bundles: readonly string[]
}

export interface LayerChange {
  id: string
  from: LayerState
  to: LayerState
}

function layerStates(snapshot: LayerSnapshot): Map<string, LayerState> {
  const states = new Map<string, LayerState>()
  for (const id of snapshot.bundles) states.set(id, 'enabled')
  for (const [id, enabled] of snapshot.rows) states.set(id, enabled ? 'enabled' : 'disabled')
  return states
}

export function diffLayer(before: LayerSnapshot, after: LayerSnapshot): LayerChange[] {
  const previous = layerStates(before)
  const next = layerStates(after)
  const ids = new Set(previous.keys())
  for (const id of next.keys()) ids.add(id)

  const changes: LayerChange[] = []
  for (const id of ids) {
    const from = previous.get(id) ?? 'uninstalled'
    const to = next.get(id) ?? 'uninstalled'
    if (from !== to) changes.push({ id, from, to })
  }
  return changes.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export function significantChanges(changes: LayerChange[]): LayerChange[] {
  return changes.filter(change => !(change.from === 'uninstalled' && change.to === 'enabled'))
}

// A claimed id already in use double-mounts at the next boot.
export function overlappingIds(claimed: readonly string[], taken: ReadonlySet<string>): string[] {
  return claimed.filter(id => taken.has(id))
}
