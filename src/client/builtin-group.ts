import {
  readRemoteAnswer,
  selectBuiltinEntries,
  type AgentPreset,
  type BuiltinRow,
  type BundleFacts,
  type LoaderEntry,
  type PluginFacts,
} from '../core/builtin.ts'
import type { RemoteSnapshot } from './native-faces.ts'

export type GroupState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed'; readonly code: string }
  | {
    readonly kind: 'ready'
    readonly rows: readonly BuiltinRow[]
    readonly allRows: readonly BuiltinRow[]
    readonly presets: readonly AgentPreset[]
    readonly bundles: 'confirmed' | 'unconfirmed'
  }

const FAILED = { kind: 'failed', code: 'operation-error' } as const

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function validMeta(meta: unknown): boolean {
  if (meta === undefined) return true
  if (!record(meta)) return false
  const title = meta.title
  return optionalString(title) || (record(title) && typeof title.en === 'string'
    && Object.values(title).every(text => typeof text === 'string'))
}

function isEntry(value: unknown): value is LoaderEntry {
  return record(value) && typeof value.entryId === 'string' && typeof value.moduleName === 'string'
    && typeof value.enabled === 'boolean' && validMeta(value.meta)
}

function isPreset(value: unknown): value is AgentPreset {
  return record(value) && typeof value.id === 'string' && typeof value.isDefault === 'boolean'
    && optionalString(value.name) && optionalString(value.broken) && Array.isArray(value.rows)
    && value.rows.every((row: unknown) => record(row) && typeof row.moduleName === 'string' && validMeta(row.meta)
      && (row.entryId === null || typeof row.entryId === 'string') && optionalString(row.condition)
      && (typeof row.enabled === 'boolean' || row.enabled === 'conditional'))
}

function isPlugin(value: unknown): value is PluginFacts {
  return record(value) && typeof value.entryId === 'string' && (value.readOnlyReason === undefined
    || value.readOnlyReason === 'management-required' || value.readOnlyReason === 'unaddressable')
}

function isBundle(value: unknown): value is BundleFacts {
  return record(value) && optionalString(value.name)
    && (value.installed === undefined || typeof value.installed === 'boolean')
    && (value.rows === undefined || (Array.isArray(value.rows)
      && value.rows.every((row: unknown) => record(row) && optionalString(row.entryId))))
}

// An unread manager row is locked, never assumed writable.
async function readList<T>(read: () => Promise<unknown>, valid: (value: unknown) => value is T): Promise<T[] | undefined> {
  try {
    const reply = readRemoteAnswer<unknown>(await read())
    return reply.ok && Array.isArray(reply.value) && reply.value.every(valid) ? reply.value : undefined
  } catch (error) {
    console.warn('plugin-manager: built-in group list read failed', error)
    return undefined
  }
}

// A malformed inventory answer is a failure, not an empty snapshot.
export async function readGroup(remote: RemoteSnapshot, signal: AbortSignal): Promise<GroupState> {
  const { inventory, manager } = remote
  if (!inventory) return { kind: 'unavailable' }
  try {
    const answer = readRemoteAnswer<unknown>(await inventory.list())
    if (signal.aborted) return { kind: 'unavailable' }
    if (!answer.ok) return { kind: 'failed', code: answer.code ?? FAILED.code }
    const data = answer.value
    if (!record(data) || !Array.isArray(data.entries) || !data.entries.every(isEntry)) return FAILED
    // The remote gateway counts optional parameters as argument slots.
    const [plugins, bundles] = manager ? await Promise.all([
      readList(() => manager.listPlugins(), isPlugin),
      readList(() => manager.listBundles({}), isBundle),
    ]) : [undefined, undefined] as const
    const { rows, allRows, bundles: ownership } = selectBuiltinEntries({ entries: data.entries }, bundles, plugins)
    const presets = Array.isArray(data.agentPresets) ? data.agentPresets.filter(isPreset) : []
    return { kind: 'ready', rows, allRows, bundles: ownership, presets }
  } catch (error) {
    // Guard the whole read so a malformed snapshot settles instead of leaving the effect pending.
    console.warn('plugin-manager: built-in group read failed', error)
    return FAILED
  }
}
