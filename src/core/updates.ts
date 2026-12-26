// Bulk updates exclude @deepseek-ai packages and rows whose declared DSH minimum is unsatisfied.

import type { PluginUpdateItem } from './protocol.ts'

export const OFFICIAL_SCOPE = '@deepseek-ai/'

export interface IgnoredPluginUpdate {
  id: string
  version: string
}

export function isUpdateIgnored(item: PluginUpdateItem, ignored: readonly IgnoredPluginUpdate[]): boolean {
  return ignored.some(entry => entry.id === item.id && entry.version === item.latest)
}

export function updateKey(id: string, version: string): string {
  return JSON.stringify([id, version])
}

export function partitionUpdates(items: readonly PluginUpdateItem[], ignored: readonly IgnoredPluginUpdate[]) {
  const keys = new Set(ignored.map(entry => updateKey(entry.id, entry.version)))
  const visibleRows: PluginUpdateItem[] = []
  const ignoredRows: PluginUpdateItem[] = []
  for (const item of items) {
    if (keys.size > 0 && keys.has(updateKey(item.id, item.latest))) ignoredRows.push(item)
    else visibleRows.push(item)
  }
  const eligible = applicableUpdates(visibleRows)
  // Deduplicate before the transport splits the queue into separate requests.
  const targets = new Set<string>()
  for (const row of eligible) {
    if (row.kind === 'migrate' && row.target) targets.add(updateKey(row.target, row.targetVersion ?? row.latest))
  }
  const pending = targets.size === 0 ? eligible : eligible.filter(row =>
    row.kind === 'migrate' || !targets.has(updateKey(row.id, row.latest)))
  return { visibleRows, ignoredRows, pending }
}

export function unignoredUpdates(items: readonly PluginUpdateItem[], ignored: readonly IgnoredPluginUpdate[]): PluginUpdateItem[] {
  return partitionUpdates(items, ignored).visibleRows
}

export function ignoredUpdates(items: readonly PluginUpdateItem[], ignored: readonly IgnoredPluginUpdate[]): PluginUpdateItem[] {
  return partitionUpdates(items, ignored).ignoredRows
}

export function withIgnoredUpdate(current: readonly IgnoredPluginUpdate[], item: PluginUpdateItem): IgnoredPluginUpdate[] {
  if (isUpdateIgnored(item, current)) return [...current]
  return [...current, { id: item.id, version: item.latest }]
}

export function withoutIgnoredUpdate(current: readonly IgnoredPluginUpdate[], item: PluginUpdateItem): IgnoredPluginUpdate[] {
  return current.filter(entry => entry.id !== item.id || entry.version !== item.latest)
}

export function isThirdPartyPlugin(id: string): boolean {
  return !id.toLowerCase().startsWith(OFFICIAL_SCOPE)
}

export function thirdPartyUpdates(items: readonly PluginUpdateItem[]): PluginUpdateItem[] {
  return items.filter(item => isThirdPartyPlugin(item.id))
}

export function isUpdateApplicable(item: PluginUpdateItem): boolean {
  return item.compatible !== false
}

export function applicableUpdates(items: readonly PluginUpdateItem[]): PluginUpdateItem[] {
  return items.filter(item => isThirdPartyPlugin(item.id) && isUpdateApplicable(item))
}
