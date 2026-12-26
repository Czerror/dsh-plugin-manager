import semver from 'semver'
import type { InstalledPluginItem, PluginUpdateItem } from '../core/protocol.ts'
import { isThirdPartyPlugin } from '../core/updates.ts'
import { dshRequirementOf } from '../core/version.ts'
import { compatibilityOf } from './dsh-compat.ts'
import { unsafeSpecReason, type CliGateway, type GatewayUpdateEntry } from './gateway.ts'
import { legacyMigrationFor, targetSpecForLegacy } from './legacy-migration.ts'
import { isDirectRegistrySpec, lookupManifest, prefetchManifests, type FetchManifest } from './registry.ts'

interface UpdatePlan {
  status: number
  entry: GatewayUpdateEntry
  update?: PluginUpdateItem
}

function refuse(id: string, status: number, error: string, update?: PluginUpdateItem): UpdatePlan {
  return { status, entry: { kind: 'refused', id, error }, update }
}

function installed(row: InstalledPluginItem) {
  return { spec: row.source.spec, version: row.version }
}

// Pin bare registry names because pnpm's minimumReleaseAge can silently resolve an older release.
export async function planInstall(spec: string, fetchManifest: FetchManifest) {
  // A scoped package's first @ belongs to the scope; only a later @ separates a version.
  const manifest = await lookupManifest(spec, fetchManifest)
  if (manifest === undefined || manifest === null) return { spec }
  const pinned = `${spec}@${manifest.version}`
  const unsafe = unsafeSpecReason(pinned)
  if (unsafe !== undefined) return { status: 400, error: unsafe }
  if (semver.valid(manifest.version) === null) {
    return { status: 502, error: `plugin-manager: cannot resolve the latest version for ${spec}` }
  }
  return { spec: pinned }
}

export type UpdateRequest = { kind: 'check' } | { kind: 'single' | 'batch'; ids: readonly string[] }

// Single and batch updates share this resolver so each row gets identical refusal rules.
export async function planUpdates(
  plugins: readonly InstalledPluginItem[],
  request: UpdateRequest,
  gateway: Pick<CliGateway, 'lastUpdateFailed' | 'usesNativeWriter'>,
  fetchManifest: FetchManifest,
  resolveDshVersion: () => Promise<string | undefined>,
): Promise<UpdatePlan[]> {
  const rows = new Map(plugins.map(row => [row.id, row]))
  const ids = request.kind === 'check' ? [...rows.keys()] : request.ids
  const candidates = ids.map(id => {
    if (request.kind === 'batch' && !isThirdPartyPlugin(id)) {
      return refuse(id, 400, `plugin-manager: official plugin ${id} cannot be updated in a batch`)
    }
    const row = rows.get(id)
    if (row === undefined) return refuse(id, 404, `plugin-manager: plugin ${id} is not installed`)
    const migration = legacyMigrationFor(id)
    if (migration !== undefined) {
      if (gateway.usesNativeWriter()) {
        return refuse(id, 400, `plugin-manager: ${id} migration requires a CLI-writable profile`)
      }
    } else if (row.source.kind !== 'npm' || !isDirectRegistrySpec(row.source.spec)) {
      return refuse(id, 400, `plugin-manager: ${id} is not a direct npm registry plugin`)
    }
    return { row, name: migration?.to ?? id, migration }
  })

  // Prefetch registry manifests outside the mutation lock with bounded concurrency.
  const names = candidates.flatMap(item => 'name' in item ? [item.name] : [])
  const manifests = await prefetchManifests(names, fetchManifest)
  let host: Promise<string | undefined> | undefined
  return Promise.all(candidates.map(async (candidate): Promise<UpdatePlan> => {
    if ('entry' in candidate) return candidate
    const { row, name, migration } = candidate
    const { id, version: current } = row
    const manifest = manifests.get(name)
    if (manifest === null) return refuse(id, 503, 'plugin-manager: registry unavailable; try again later')
    if (manifest === undefined || semver.valid(manifest.version) === null) {
      return refuse(id, 502, migration === undefined
        ? `plugin-manager: cannot resolve the latest version for ${name}`
        : `plugin-manager: cannot resolve the migration target ${name}`)
    }
    const latest = manifest.version
    const unsafeLatest = unsafeSpecReason(`${name}@${latest}`)
    if (unsafeLatest !== undefined) return refuse(id, 502, unsafeLatest)
    const update: PluginUpdateItem = { id, current, latest }
    let entry: GatewayUpdateEntry
    if (migration === undefined) {
      if (semver.valid(current) === null || semver.lt(latest, current)) {
        return refuse(id, 409, `plugin-manager: cannot upgrade ${id} from ${current} to ${latest}`)
      }
      // A newest update that wrote the target then failed preflight must remain retryable.
      if (semver.eq(current, latest) && (current !== latest || !gateway.lastUpdateFailed(id, latest))) {
        return refuse(id, 409, `plugin-manager: ${id} is already at ${latest}`)
      }
      entry = { kind: 'apply', id, version: latest, expected: installed(row) }
    } else {
      const targetSpec = targetSpecForLegacy(row.source.spec, latest)
      if (targetSpec === undefined) {
        return refuse(id, 400, `plugin-manager: cannot derive the migration target spec for ${id}`)
      }
      const unsafe = unsafeSpecReason(targetSpec)
      if (unsafe !== undefined) return refuse(id, 400, unsafe)
      const target = rows.get(name)
      const local = /^(?:link:|file:)/.test(targetSpec)
      if (target !== undefined && !local
        && (target.source.kind !== 'npm' || !isDirectRegistrySpec(target.source.spec)
          || semver.valid(target.version) === null || semver.lt(latest, target.version))) {
        return refuse(id, 409, `plugin-manager: cannot migrate over ${name}@${target.version}`)
      }
      update.kind = 'migrate'
      update.target = name
      update.targetVersion = local && target ? target.version : latest
      entry = {
        kind: 'migrate', id, targetId: name, targetVersion: update.targetVersion, targetSpec,
        expected: { ...installed(row), ...target === undefined ? {} : { target: installed(target) } },
      }
    }

    const requiresDsh = dshRequirementOf(manifest)
    if (requiresDsh !== undefined) {
      host ??= resolveDshVersion().catch(() => undefined)
      Object.assign(update, compatibilityOf(await host, requiresDsh))
      if (!update.compatible) {
        const action = migration === undefined ? 'updating' : 'migrating'
        const error = update.hostVersion === undefined
          ? `plugin-manager: cannot verify the running DSH version for ${name} against the declared requirement ${requiresDsh}; check the declaration and the DSH runtime before ${action}`
          : `plugin-manager: ${name} requires DSH ${requiresDsh} (current DSH ${update.hostVersion}); use a compatible DSH version before ${action}`
        return refuse(id, 412, error, update)
      }
    }
    return { status: 200, entry, update }
  }))
}
