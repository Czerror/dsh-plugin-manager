
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { InstalledPluginChild, InstalledPluginItem } from '../core/protocol.ts'
import type { LayerSnapshot } from '../core/patch-diff.ts'
import { inspectBundlePatch, parsePatch, profileAliases, type InsertRow } from './rows.ts'
import { readPatchText, readProfileManifest, stripBom, type ProfileFacts } from './profile.ts'
import { isValidNpmPackageName } from './registry.ts'

// Keep the writer's own rows mounted; web-ui-compat stays optional because family rows mount their own packages.
export const LOCKED_ENTRY_IDS: ReadonlySet<string> = new Set([
  'ui-plugin-manager-update-check',
  'web-ui-plugin-manager',
  'ui-web-ui-settings',
  'web-ui-settings',
])

export interface GatewaySnapshot {
  plugins: InstalledPluginItem[]
  layer: LayerSnapshot
}

function modulePathOf(profileDir: string, name: string): string {
  if (!isValidNpmPackageName(name)) throw new Error('plugin-manager: invalid module name')
  return join(profileDir, 'node_modules', ...name.split('/'))
}

export function sourceKindOf(spec: string): 'npm' | 'git' {
  return /^(link:|file:|git:|github:|git\+|https?:\/\/github\.com)/.test(spec) ? 'git' : 'npm'
}

interface ClaimedRow {
  id: string
  name: string
  baseEnabled: boolean
  profileId?: string
}

async function readEntries(facts: ProfileFacts, name: string, readOnly = false, reserved?: Set<string>) {
  const path = join(modulePathOf(facts.profileDir, name), 'cordis.patch.yml')
  let inspected
  try {
    inspected = inspectBundlePatch(await readPatchText(path), path, reserved)
  } catch (error) {
    if (!readOnly) throw error
    // A broken bundle must not hide healthy neighbors or claim to be enabled.
    console.warn(`plugin-manager: cannot read bundle entries for ${name}`)
    return []
  }
  const { insertRows, defaults } = inspected
  const entries = insertRows.filter((row): row is InsertRow & { id: string } => row.id !== undefined)
  if (entries.length === 0) entries.push({ id: name, name })
  return entries.map(entry => ({
    id: entry.id,
    name: entry.name ?? name,
    displayName: entry.plugin ?? entry.name ?? entry.id,
    baseEnabled: defaults.get(entry.id) ?? true,
  }))
}

// Read and write the same claimed entry-id space so switches affect loader rows.
export async function claimedEntryIdsOf(facts: ProfileFacts, name: string): Promise<string[]> {
  return (await readEntries(facts, name)).map(entry => entry.id)
}

type Entry = ClaimedRow & { displayName: string }

async function readInventory(facts: ProfileFacts, packages: readonly string[], patchText?: string, readOnly = false) {
  // Invalid patch YAML is a repair case and must fail loudly.
  const root = patchText === undefined ? undefined : parsePatch(patchText, facts.patchPath).root
  const inventory = new Map<string, Entry[]>()
  const reserved = new Set(LOCKED_ENTRY_IDS)
  for (const name of packages) {
    inventory.set(name, await readEntries(facts, name, readOnly, reserved))
  }
  const groups = [...inventory.values()]
  if (root && groups.every(entries => entries.length > 0)) {
    const entries = groups.flat()
    const aliases = profileAliases(root, entries, reserved)
    for (const row of entries) {
      const alias = aliases.get(row.id)
      if (alias) row.profileId = alias
    }
  }
  return { inventory, root }
}

// Override rows must carry the inserted entry's exact name or include semantics skip them.
export async function claimedEntryRowsOf(facts: ProfileFacts, name: string, dependencies: readonly string[] = [], patchText?: string): Promise<ClaimedRow[]> {
  const packages = [...new Set([name, ...dependencies])]
  const { inventory } = await readInventory(facts, packages, patchText)
  const entries = inventory.get(name)!
  const ids = new Set<string>()
  for (const { id } of entries) {
    if (ids.has(id)) throw new Error(`plugin-manager: duplicate entry id ${id}`)
    ids.add(id)
  }
  for (const [other, rows] of inventory) {
    if (other === name) continue
    const conflict = rows.find(row => ids.has(row.id))
    if (conflict) throw new Error(`plugin-manager: duplicate entry id ${conflict.id}`)
  }
  return entries.map(({ displayName, ...row }) => row)
}

export async function buildPluginRow(
  facts: ProfileFacts,
  name: string,
  spec: string,
  rowEnabled: ReadonlyMap<string, boolean>,
  readOnly = false,
): Promise<InstalledPluginItem> {
  return describePlugin(facts, name, spec, rowEnabled, await readEntries(facts, name, readOnly))
}

async function describePlugin(
  facts: ProfileFacts,
  name: string,
  spec: string,
  rowEnabled: ReadonlyMap<string, boolean>,
  entries: Entry[],
): Promise<InstalledPluginItem> {
  const moduleDir = modulePathOf(facts.profileDir, name)
  let version = 'unknown'
  try {
    const text = await readFile(join(moduleDir, 'package.json'), 'utf8')
    const parsed = JSON.parse(stripBom(text)) as { version?: unknown }
    if (typeof parsed.version === 'string') version = parsed.version
  } catch {
    version = 'unknown'
  }

  // Loader precedence is user override, bundle default, then enabled.
  const isEnabled = (entry: ClaimedRow) => rowEnabled.get(entry.profileId ?? entry.id) ?? entry.baseEnabled
  const enabled = entries.length > 0 && entries.every(isEnabled)
  // Aggregate children remain individually switchable even though uninstall is whole-package.
  const children: InstalledPluginChild[] | undefined = entries.length > 1
    ? entries.map(row => ({
      id: row.id,
      name: row.displayName,
      enabled: isEnabled(row),
      ...LOCKED_ENTRY_IDS.has(row.id) ? { locked: true } : {},
    }))
    : undefined

  return {
    id: name,
    name,
    version,
    source: { kind: sourceKindOf(spec), spec },
    installedAt: '',
    enabled,
    ...children !== undefined ? { children } : {},
  }
}

export async function findRowOwner(
  facts: ProfileFacts,
  dependencies: readonly string[],
  entryId: string,
  patchText?: string,
): Promise<{ packageName: string; row: ClaimedRow } | undefined> {
  const { inventory } = await readInventory(facts, dependencies, patchText)
  let owner: { packageName: string; row: ClaimedRow } | undefined
  for (const [packageName, entries] of inventory) {
    for (const { displayName, ...row } of entries) {
      if (row.id !== entryId) continue
      if (owner) throw new Error(`plugin-manager: duplicate entry id ${entryId}`)
      owner = { packageName, row }
    }
  }
  return owner
}

export async function snapshotGateway(facts: ProfileFacts, patchText: string): Promise<GatewaySnapshot> {
  const manifest = await readProfileManifest(facts.packageJsonPath)

  const names = Object.keys(manifest.dependencies).sort()
  const { inventory, root } = await readInventory(facts, names, patchText, true)
  const { defaults: rowEnabled } = inspectBundlePatch(root!, facts.patchPath)
  const plugins: InstalledPluginItem[] = []
  for (const [name, entries] of inventory) {
    plugins.push(await describePlugin(facts, name, manifest.dependencies[name], rowEnabled, entries))
  }

  return {
    plugins,
    layer: { rows: rowEnabled, bundles: manifest.bundles },
  }
}
