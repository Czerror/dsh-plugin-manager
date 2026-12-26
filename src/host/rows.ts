// YAML round-tripping preserves unrelated rows and comments; the !!js tag keeps loader expressions literal.

import { isMap, isScalar, isSeq, parseDocument, type Document, type ScalarTag, type YAMLMap, type YAMLSeq } from 'yaml'
import { writeConfigAtomic } from './atomic-file.ts'

export async function writePatchAtomic(patchPath: string, text: string, expected?: string): Promise<void> {
  await writeConfigAtomic(patchPath, text, expected, '[]\n')
}

export const JS_EXPRESSION_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: value => value,
}

export interface PatchDocumentView {
  readonly document: Document
  readonly root: YAMLSeq
}

export function parsePatch(text: string, filename: string): PatchDocumentView {
  const document = parseDocument(text, {
    customTags: [JS_EXPRESSION_TAG],
    prettyErrors: false,
    uniqueKeys: true,
  })
  if (document.errors.length > 0) {
    const firstError = document.errors[0]
    throw new Error(`plugin-manager: cannot parse ${filename}: ${firstError?.message ?? 'invalid YAML'}`)
  }
  const root = document.contents
  if (!isSeq(root)) {
    throw new Error(`plugin-manager: ${filename} must contain a top-level YAML array`)
  }
  return { document, root }
}

function isBareRow(item: unknown): item is YAMLMap {
  return isMap(item) && !item.has('insert')
}

export function bareRowId(item: unknown): string | undefined {
  if (!isBareRow(item)) return undefined
  const id = item.get('id', true)
  return isScalar(id) && typeof id.value === 'string' ? id.value : undefined
}

export function bareRowName(item: unknown): string | undefined {
  if (!isBareRow(item)) return undefined
  const name = item.get('name', true)
  return isScalar(name) && typeof name.value === 'string' ? name.value : undefined
}

export function bareRowEnabled(item: unknown): boolean {
  if (!isBareRow(item)) return true
  const disabled = item.get('disabled', true)
  return !(isScalar(disabled) && disabled.value === true)
}

// Parse a bundle patch once when both inserted row metadata and default enabled states are needed.
export function inspectBundlePatch(patchText: string | YAMLSeq, filename?: string, declarations?: Set<string>): { insertRows: InsertRow[]; defaults: Map<string, boolean> } {
  const insertRows: InsertRow[] = []
  const defaults = new Map<string, boolean>()
  const trimmed = typeof patchText === 'string' ? patchText.trim() : undefined
  if ((filename === undefined && trimmed === '') || trimmed === '[]') return { insertRows, defaults }
  try {
    const root = typeof patchText === 'string' ? parsePatch(patchText, filename ?? 'bundle patch').root : patchText
    if (filename !== undefined) collectDeclarations(root, declarations)
    for (const item of root.items) {
      if (!isMap(item)) continue
      const insert = item.get('insert', true)
      if (isSeq(insert)) {
        for (const entry of insert.items) {
          if (!isMap(entry)) continue
          const idNode = entry.get('id', true)
          const nameNode = entry.get('name', true)
          const configNode = entry.get('config', true)
          const pluginNode = isMap(configNode) ? configNode.get('plugin', true) : undefined
          const id = isScalar(idNode) && typeof idNode.value === 'string' ? idNode.value : undefined
          insertRows.push({
            id,
            name: isScalar(nameNode) && typeof nameNode.value === 'string' ? nameNode.value : undefined,
            plugin: isScalar(pluginNode) && typeof pluginNode.value === 'string' ? pluginNode.value : undefined,
          })
          if (id === undefined) continue
          const disabled = entry.get('disabled', true)
          if (isScalar(disabled) && typeof disabled.value === 'boolean') defaults.set(id, disabled.value !== true)
        }
        continue
      }
      const id = bareRowId(item)
      if (id === undefined) continue
      const disabled = item.get('disabled', true)
      if (isScalar(disabled) && typeof disabled.value === 'boolean') defaults.set(id, disabled.value !== true)
    }
    return { insertRows, defaults }
  } catch (error) {
    if (filename !== undefined) throw error
    return { insertRows: [], defaults: new Map<string, boolean>() }
  }
}

// An unmentioned id has no layer opinion; absence is not enabled.
export function rowDefaultEnabledOf(patchText: string): Map<string, boolean> {
  return inspectBundlePatch(patchText).defaults
}

export function findBareRow(root: YAMLSeq, id: string): { row: YAMLMap; index: number } | undefined {
  let last: { row: YAMLMap; index: number } | undefined
  for (let index = root.items.length - 1; index >= 0; index -= 1) {
    const row = root.items[index]
    if (!isMap(row) || bareRowId(row) !== id) continue
    if (row.has('disabled')) return { row, index }
    last ??= { row, index }
  }
  return last
}

export function claimedIdsOf(patchText: string): string[] {
  const ids: string[] = []
  for (const row of insertRowsOf(patchText)) {
    if (row.id !== undefined) ids.push(row.id)
  }
  return ids
}

// group.config contains mounted child entries, unlike ordinary row config data.
export function isGroupEntry(node: unknown): boolean {
  if (!isMap(node)) return false
  const group = node.get('group', true)
  return isScalar(group) && typeof group.value === 'boolean' && group.value
}

function collectEntryId(node: unknown, ids: Set<string>): void {
  const id = isMap(node) ? node.get('id', true) : undefined
  if (!isBareRow(node) || !isScalar(id) || id.tag || typeof id.value !== 'string' || !id.value.trim()) {
    throw new Error('plugin-manager: invalid entry id')
  }
  const group = node.get('group', true)
  if (group !== undefined && !(isScalar(group) && typeof group.value === 'boolean')) {
    throw new Error('plugin-manager: invalid group flag')
  }
  ids.add(id.value)
  if (isGroupEntry(node)) collectGroupEntryIds(node.get('config', true), ids)
}

// Descend only through group.config so an id-shaped data value is not treated as an entry.
export function collectGroupEntryIds(config: unknown, ids: Set<string>): void {
  if (config === undefined) return
  if (!isSeq(config)) throw new Error('plugin-manager: invalid group entry list')
  for (const child of config.items) collectEntryId(child, ids)
}

function collectDeclarations(root: YAMLSeq, ids = new Set<string>()): Set<string> {
  for (const item of root.items) {
    if (isMap(item) && item.has('insert')) collectGroupEntryIds(item.get('insert', true), ids)
    else collectEntryId(item, ids)
  }
  return ids
}

// Parse failures leave declarations unknown, never empty.
export function declaredRowIds(patchText: string, filename: string): string[] {
  return [...collectDeclarations(parsePatch(patchText, filename).root)]
}

export interface InsertRow {
  id?: string
  name?: string
  plugin?: string
}

// The inserted row name is both the loader import target and the include-semantics match key.
export function insertRowsOf(patchText: string): InsertRow[] {
  return inspectBundlePatch(patchText).insertRows
}

export function findInsertRow(root: YAMLSeq, id: string): YAMLMap | undefined {
  let found: YAMLMap | undefined
  for (const item of root.items) {
    if (!isMap(item)) continue
    const insert = item.get('insert', true)
    if (!isSeq(insert)) continue
    for (const entry of insert.items) {
      if (!isMap(entry)) continue
      const entryId = entry.get('id', true)
      if (!isScalar(entryId) || entryId.value !== id) continue
      if (found) throw new Error(`plugin-manager: duplicate entry id ${id}`)
      found = entry
    }
  }
  return found
}

// A name can identify a custom row only if neither side has another owner.
export function profileAliases(root: YAMLSeq, entries: readonly { id: string; name: string }[], reserved = new Set<string>()): Map<string, string> {
  const owners = new Map<string, string | undefined>()
  for (const { id, name } of entries) {
    reserved.add(id)
    owners.set(name, owners.has(name) ? undefined : id)
  }
  const candidates = new Map<string, string | undefined>()
  const bare = new Set<string>()
  const mounted = new Set<string>()
  for (const item of root.items) {
    if (!isMap(item)) continue
    if (item.has('insert')) collectGroupEntryIds(item.get('insert', true), mounted)
    if (isGroupEntry(item)) collectGroupEntryIds(item.get('config', true), mounted)
    const id = bareRowId(item)
    if (!id) continue
    if (bare.has(id)) reserved.add(id)
    bare.add(id)
    const name = item.get('name', true)
    if (!isScalar(name) || name.tag || typeof name.value !== 'string') continue
    candidates.set(name.value, candidates.has(name.value) ? undefined : id)
  }
  const aliases = new Map<string, string>()
  for (const [name, alias] of candidates) {
    const id = owners.get(name)
    if (!id || !alias || bare.has(id) || mounted.has(id) || mounted.has(alias) || reserved.has(alias)) continue
    aliases.set(id, alias)
  }
  return aliases
}

// Enabling removes a redundant override, except a bundle-disabled row needs explicit disabled: false.
export function setRowEnabled(text: string, filename: string, id: string, name: string, enabled: boolean, baseEnabled = true, profileId?: string): string {
  const { document, root } = parsePatch(text, filename)
  const target = profileId ?? profileAliases(root, [{ id, name }]).get(id) ?? id
  if (target !== id) baseEnabled = false
  const insertRow = findInsertRow(root, target)
  const found = findBareRow(root, target)
  // Across insert and bare rows only the last explicit flag controls the snapshot.
  let row = found?.row ?? insertRow
  if (found && insertRow?.has('disabled')
    && (!found.row.has('disabled') || (insertRow.range?.[0] ?? 0) > (found.row.range?.[0] ?? 0))) {
    row = insertRow
  }
  if (row === undefined) {
    if (enabled && baseEnabled) return text
    root.items.push(document.createNode({ id, name, disabled: !enabled }))
  } else {
    const flag = row.get('disabled', true)
    if (flag !== undefined && (!isScalar(flag) || typeof flag.value !== 'boolean' || flag.tag || flag.anchor)) {
      throw new Error(`plugin-manager: cannot overwrite dynamic disabled flag for ${id}`)
    }
    if (isScalar(flag) && flag.value === !enabled) return text
    // Only a sole plain override can be removed without exposing an earlier flag or losing user data.
    const sole = !insertRow && !root.items.some(item => item !== row && bareRowId(item) === id)
    if (enabled && baseEnabled && sole && flag === undefined) return text
    if (found && enabled && baseEnabled && sole && overrideRowId(row) === id && !row.commentBefore) {
      root.items.splice(found.index, 1)
    } else {
      row.set('disabled', !enabled)
    }
  }
  return document.toString({ lineWidth: 0 })
}

const OVERRIDE_ROW_KEYS: ReadonlySet<string> = new Set(['id', 'name', 'disabled'])

// Edit only bare rows with exactly this package's override keys; every other row belongs to another writer.
export function overrideRowId(item: unknown): string | undefined {
  if (!isBareRow(item) || item.anchor || item.tag || item.comment) return undefined
  const id = bareRowId(item)
  if (!id?.trim() || (item.has('name') && !bareRowName(item))) return undefined
  const disabled = item.get('disabled', true)
  if (!(isScalar(disabled) && typeof disabled.value === 'boolean')) return undefined
  for (const pair of item.items) {
    const key = pair.key
    if (!isScalar(key) || !OVERRIDE_ROW_KEYS.has(String(key.value))) return undefined
    for (const node of [key, pair.value]) {
      if (!isScalar(node) || node.anchor || node.tag || node.comment || node.commentBefore) return undefined
    }
  }
  return id
}

export interface PrunedOverrides {
  readonly text: string
  readonly pruned: string[]
}

// Prune only this package's overrides for ids the composed profile no longer declares.
export function pruneOrphanRowOverrides(text: string, filename: string, composedIds: ReadonlySet<string>): PrunedOverrides {
  const { document, root } = parsePatch(text, filename)
  const pruned: string[] = []
  for (let index = root.items.length - 1; index >= 0; index -= 1) {
    const item = root.items[index]
    const id = overrideRowId(item)
    if (id === undefined || composedIds.has(id)) continue
    pruned.unshift(id)
    // Move a pruned row's leading comment to the next row so user text survives.
    const comment = isMap(item) ? item.commentBefore : undefined
    root.items.splice(index, 1)
    if (comment === undefined || comment === null || comment === '') continue
    const next = root.items[index]
    if (isMap(next) || isSeq(next)) {
      next.commentBefore = appendComment(comment, next.commentBefore)
    } else {
      document.comment = appendComment(comment, document.comment)
    }
  }
  if (pruned.length === 0) return { text, pruned }
  const serialized = document.toString({ lineWidth: 0 })
  const body = serialized.endsWith('\n') ? serialized.slice(0, -1) : serialized
  return { text: `${body}${text.endsWith('\n') ? '\n' : ''}`, pruned }
}

function appendComment(first: string, second: string | null | undefined): string {
  return second === undefined || second === null || second === '' ? first : `${first}\n${second}`
}

export interface RepairedRowNames {
  readonly text: string
  readonly repaired: Array<{ id: string; from: string; to: string }>
}

// Repair row names from the bundle patches the loader composes; an unprovable name must not be written.
export function repairStaleRowNames(text: string, filename: string, liveNames: ReadonlyMap<string, string>): RepairedRowNames {
  const { document, root } = parsePatch(text, filename)
  const repaired: Array<{ id: string; from: string; to: string }> = []
  for (const item of root.items) {
    if (!isBareRow(item)) continue
    const id = bareRowId(item)
    const from = bareRowName(item)
    if (id === undefined || from === undefined) continue
    const to = liveNames.get(id)
    if (to === undefined || to === from) continue
    const name = item.get('name', true)
    if (!isScalar(name) || name.tag || name.anchor) continue
    item.set('name', to)
    repaired.push({ id, from, to })
  }
  if (repaired.length === 0) return { text, repaired }
  const serialized = document.toString({ lineWidth: 0 })
  const body = serialized.endsWith('\n') ? serialized.slice(0, -1) : serialized
  return { text: `${body}${text.endsWith('\n') ? '\n' : ''}`, repaired }
}
