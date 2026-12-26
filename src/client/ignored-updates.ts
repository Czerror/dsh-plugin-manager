import { useMemo, useSyncExternalStore } from 'react'
import type { PluginUpdateItem } from '../core/protocol.ts'
import { updateKey, withIgnoredUpdate, withoutIgnoredUpdate, type IgnoredPluginUpdate } from '../core/updates.ts'

export const IGNORED_UPDATES_STORAGE_KEY = 'dsh.plugin-manager.ignored-updates.v1'

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

function browserStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

let sessionRules: string | undefined

function snapshot(storage = browserStorage()): string {
  if (sessionRules !== undefined && storage === browserStorage()) return sessionRules
  try {
    return storage?.getItem(IGNORED_UPDATES_STORAGE_KEY) ?? '[]'
  } catch {
    return '[]'
  }
}

function decode(raw: string): IgnoredPluginUpdate[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const result: IgnoredPluginUpdate[] = []
    const seen = new Set<string>()
    for (const value of parsed) {
      if (typeof value !== 'object' || value === null) continue
      const row = value as Record<string, unknown>
      if (typeof row.id !== 'string' || row.id === '' || typeof row.version !== 'string' || row.version === '') continue
      const key = updateKey(row.id, row.version)
      if (seen.has(key)) continue
      seen.add(key)
      result.push({ id: row.id, version: row.version })
    }
    return result
  } catch {
    return []
  }
}

export function loadIgnoredUpdates(storage?: StorageLike): IgnoredPluginUpdate[] {
  return decode(snapshot(storage))
}

// Storage events fire in other documents only; both React roots also need same-page notifications.
function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== IGNORED_UPDATES_STORAGE_KEY) return
    sessionRules = undefined
    listener()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener(IGNORED_UPDATES_STORAGE_KEY, listener)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(IGNORED_UPDATES_STORAGE_KEY, listener)
  }
}

export function useIgnoredUpdates(): IgnoredPluginUpdate[] {
  const raw = useSyncExternalStore(subscribe, snapshot, snapshot)
  return useMemo(() => decode(raw), [raw])
}

export function saveIgnoredUpdates(ignored: readonly IgnoredPluginUpdate[], storage: StorageLike | undefined = browserStorage()): void {
  const raw = JSON.stringify(ignored)
  let saved = false
  try {
    storage?.setItem(IGNORED_UPDATES_STORAGE_KEY, raw)
    saved = storage !== undefined
  } catch {
    // Storage failures leave the in-memory rule usable for this page session.
  }
  if (storage !== browserStorage()) return
  sessionRules = saved ? undefined : raw
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(IGNORED_UPDATES_STORAGE_KEY))
}

export function rememberIgnoredUpdate(current: readonly IgnoredPluginUpdate[], item: PluginUpdateItem): IgnoredPluginUpdate[] {
  const next = withIgnoredUpdate(current, item)
  saveIgnoredUpdates(next)
  return next
}

export function forgetIgnoredUpdate(current: readonly IgnoredPluginUpdate[], item: PluginUpdateItem): IgnoredPluginUpdate[] {
  const next = withoutIgnoredUpdate(current, item)
  saveIgnoredUpdates(next)
  return next
}
