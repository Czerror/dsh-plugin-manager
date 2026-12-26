import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { MAX_BATCH_UPDATES } from '../core/protocol.ts'
import { asJsonObject, readJsonBody, writeJson } from './http.ts'
import { isLoopbackRequest } from './loopback.ts'
import { detectOfficialChannels, findDshBinary } from './cli.ts'
import { unsafeSpecReason, type CliGateway } from './gateway.ts'
import { createDshVersionResolver } from './dsh-version.ts'
import { fetchRegistryManifest, type FetchManifest } from './registry.ts'
import { planInstall, planUpdates, type UpdateRequest } from './update-planner.ts'
import { readPatchText, readProfileManifest, type ProfileFacts } from './profile.ts'
import { setRowEnabled, writePatchAtomic } from './rows.ts'
import { runDetached } from './detached-work.ts'
import { buildPluginRow, claimedEntryRowsOf, findRowOwner, LOCKED_ENTRY_IDS, snapshotGateway } from './state.ts'
import { performRestart, planRestart, readSystemdFacts, RESTART_WAIT_MS, type RestartFacts, type RestartRuntime } from './restart.ts'

export { isValidNpmPackageName, type RegistryVersionManifest } from './registry.ts'

export const GATEWAY_PREFIX = '/api/plugin-manager'

export interface GatewayRouteDeps {
  facts: ProfileFacts
  gateway: CliGateway
  // Application-owned profiles use the official manager, so their routes must not require a CLI.
  cliAvailable: () => boolean
  fetchManifest?: FetchManifest
  dshVersion?: () => Promise<string | undefined>
  // The install anchor is the primary host-version source because it belongs to the booted runtime.
  installAnchor?: string
  officialChannels?: () => Promise<boolean>
  restartFacts?: () => RestartFacts
  restartRuntime?: RestartRuntime
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function makeGatewayRoutes(deps: GatewayRouteDeps): WebRoute[] {
  const { facts, gateway } = deps
  const fetchManifest = deps.fetchManifest ?? fetchRegistryManifest
  const resolveDshVersion = deps.dshVersion ?? createDshVersionResolver(deps.cliAvailable, deps.installAnchor)
  const snapshot = async () => snapshotGateway(facts, await readPatchText(facts.patchPath))
  const plansFor = async (request: UpdateRequest) => {
    const { plugins } = request.kind === 'check' ? await snapshot() : await gateway.withMutationLock(snapshot)
    return planUpdates(plugins, request, gateway, fetchManifest, resolveDshVersion)
  }

  // The loopback fence is the security boundary for every route.
  const guard = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!isLoopbackRequest(req)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      try {
        await handler(req, res)
      } catch (error) {
        writeJson(res, 500, { error: messageOf(error) })
      }
    }

  // Cover body reads and registry lookups as well as jobs already queued at the gateway.
  let pendingWrites = 0
  let restarting = false
  const mutation = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    guard(async (req, res) => {
      if (restarting) {
        writeJson(res, 409, { error: 'plugin-manager: restart pending' })
        return
      }
      pendingWrites++
      try {
        await handler(req, res)
      } finally {
        pendingWrites--
      }
    })

  const writerAvailable = (res: ServerResponse): boolean => {
    if (deps.cliAvailable() || gateway.usesNativeWriter()) return true
    writeJson(res, 500, { error: 'plugin-manager: dsh CLI not found on PATH' })
    return false
  }

  const listHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    writeJson(res, 200, { plugins: (await snapshot()).plugins })
  }

  const installHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = asJsonObject(await readJsonBody(req)) ?? {}
    const spec = body['spec']
    if (typeof spec !== 'string' || spec.trim() === '') {
      writeJson(res, 400, { error: 'plugin-manager: install needs a spec' })
      return
    }
    const unsafeSpec = unsafeSpecReason(spec.trim())
    if (unsafeSpec !== undefined) {
      writeJson(res, 400, { error: unsafeSpec })
      return
    }
    if (!writerAvailable(res)) return
    const plan = await planInstall(spec.trim(), fetchManifest)
    if (plan.error !== undefined) {
      writeJson(res, plan.status, { error: plan.error })
      return
    }
    writeJson(res, 200, gateway.install(plan.spec))
  }

  const updateHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = asJsonObject(await readJsonBody(req)) ?? {}
    const id = body['id']
    if (typeof id !== 'string' || id.trim() === '') {
      writeJson(res, 400, { error: 'plugin-manager: update needs an id' })
      return
    }
    const target = id.trim()
    const unsafe = unsafeSpecReason(target)
    if (unsafe !== undefined) {
      writeJson(res, 400, { error: unsafe })
      return
    }
    if (!writerAvailable(res)) return
    const [{ status, entry }] = await plansFor({ kind: 'single', ids: [target] })
    if (entry.kind === 'refused') {
      writeJson(res, status, { error: entry.error })
      return
    }
    const job = entry.kind === 'migrate'
      ? gateway.migrate(target, entry.targetId, entry.targetVersion, entry.targetSpec, entry.expected)
      : gateway.update(target, entry.version, entry.expected)
    writeJson(res, status, job)
  }

  // Batch records per-row refusals instead of failing the whole request.
  const updatesHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = asJsonObject(await readJsonBody(req)) ?? {}
    const listed = body['ids']
    if (!Array.isArray(listed) || listed.length === 0) {
      writeJson(res, 400, { error: 'plugin-manager: updates needs a non-empty ids array' })
      return
    }
    if (listed.length > MAX_BATCH_UPDATES) {
      writeJson(res, 400, { error: `plugin-manager: updates accepts at most ${String(MAX_BATCH_UPDATES)} ids` })
      return
    }
    const targets: string[] = []
    for (const value of listed) {
      if (typeof value !== 'string' || value.trim() === '') {
        writeJson(res, 400, { error: 'plugin-manager: updates needs string ids' })
        return
      }
      const target = value.trim()
      const unsafe = unsafeSpecReason(target)
      if (unsafe !== undefined) {
        writeJson(res, 400, { error: unsafe })
        return
      }
      if (!targets.includes(target)) targets.push(target)
    }
    if (!writerAvailable(res)) return
    const plans = await plansFor({ kind: 'batch', ids: targets })
    writeJson(res, 200, gateway.updateAll(plans.map(plan => plan.entry)))
  }

  const removeHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = asJsonObject(await readJsonBody(req)) ?? {}
    const id = body['id']
    if (typeof id !== 'string' || id.trim() === '') {
      writeJson(res, 400, { error: 'plugin-manager: remove needs an id' })
      return
    }
    const unsafeId = unsafeSpecReason(id.trim())
    if (unsafeId !== undefined) {
      writeJson(res, 400, { error: unsafeId })
      return
    }
    if (!writerAvailable(res)) return
    writeJson(res, 200, gateway.remove(id.trim()))
  }

  const statusHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const jobId = url.searchParams.get('job')
    if (jobId === null) {
      writeJson(res, 400, { error: 'plugin-manager: status needs a job id' })
      return
    }
    const job = gateway.status(jobId)
    if (job === undefined) {
      writeJson(res, 404, { error: 'plugin-manager: unknown job' })
      return
    }
    writeJson(res, 200, { job })
  }

  const setEnabledHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = asJsonObject(await readJsonBody(req)) ?? {}
    const id = body['id']
    const enabled = body['enabled']
    if (typeof id !== 'string' || id.trim() === '' || typeof enabled !== 'boolean') {
      writeJson(res, 400, { error: 'plugin-manager: set-enabled needs an id and a boolean enabled' })
      return
    }
    const target = id.trim()
    const unsafeTarget = unsafeSpecReason(target)
    if (unsafeTarget !== undefined) {
      writeJson(res, 400, { error: unsafeTarget })
      return
    }
    const outcome = await gateway.withMutationLock(async () => {
      const patchText = await readPatchText(facts.patchPath)
      // Override rows must use the bundle's claimed entry id and exact inserted name.
      const manifest = await readProfileManifest(facts.packageJsonPath)
      let ownerName = target
      let entries: Awaited<ReturnType<typeof claimedEntryRowsOf>>
      if (Object.hasOwn(manifest.dependencies, target)) {
        entries = await claimedEntryRowsOf(facts, target, Object.keys(manifest.dependencies), patchText)
      } else {
        // A row-level toggle targets one aggregate entry, not the whole dependency.
        const owner = await findRowOwner(facts, Object.keys(manifest.dependencies), target, patchText)
        if (owner === undefined) {
          return { error: `plugin-manager: plugin ${target} is not installed` } as const
        }
        if (!enabled && LOCKED_ENTRY_IDS.has(target)) {
          // Never disable the rows that expose this writer; the UI must remain able to undo a change.
          return { error: `plugin-manager: row ${target} is required by this manager and cannot be disabled` } as const
        }
        ownerName = owner.packageName
        entries = [owner.row]
      }
      let next = patchText
      // Whole-package disable still keeps locked rows mounted.
      const desired = (id: string) => enabled || LOCKED_ENTRY_IDS.has(id)
      for (const entry of entries) {
        next = setRowEnabled(next, facts.patchPath, entry.id, entry.name, desired(entry.id), entry.baseEnabled, entry.profileId ?? entry.id)
      }
      // Validate the proposed response before committing; a broken snapshot must not leave a written override.
      const snapshot = await snapshotGateway(facts, next)
      const plugin = snapshot.plugins.find(item => item.id === ownerName)
      if (plugin === undefined || plugin.source.spec !== manifest.dependencies[ownerName]) {
        return { error: `plugin-manager: plugin ${ownerName} is not installed` } as const
      }
      for (const entry of entries) {
        const actual = plugin.children ? plugin.children.find(child => child.id === entry.id)?.enabled : plugin.enabled
        if (actual !== desired(entry.id)) {
          throw new Error(`plugin-manager: cannot verify requested state for ${entry.id}`)
        }
      }
      if (next !== patchText) {
        // Detach the patch write from the HMR transaction context to avoid nested-transaction rejection.
        await runDetached(() => new Promise<void>((resolve, reject) => {
          setImmediate(() => {
            writePatchAtomic(facts.patchPath, next, patchText).then(resolve, reject)
          })
        }))
      }
      return { plugin } as const
    })
    if ('error' in outcome) {
      writeJson(res, 404, { error: outcome.error })
      return
    }
    writeJson(res, 200, { plugin: outcome.plugin })
  }

  const failuresHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // This runtime has no boot-failure ring; install errors are the only repair surface.
    writeJson(res, 200, { items: [], pluginRoot: facts.profileDir, safeMode: false })
  }

  // The host verdict avoids a browser probe that 405s on the npm web runtime.
  let modePromise: Promise<{ official: boolean | null }> | undefined
  const probeOfficialChannels = (): Promise<boolean> => {
    const binary = findDshBinary()
    if (binary === null) return Promise.resolve(false)
    return detectOfficialChannels(binary, facts.profileName)
  }
  const modeHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (modePromise === undefined) {
      if (facts.desktop) {
        // Desktop registers installer services in process, so a null host verdict tells the browser to probe directly.
        modePromise = Promise.resolve({ official: null })
      } else {
        const probe = deps.officialChannels ?? probeOfficialChannels
        modePromise = probe().then(official => ({ official })).catch(() => ({ official: false }))
          .finally(() => { modePromise = undefined })
      }
    }
    writeJson(res, 200, await modePromise)
  }

  const checkUpdatesHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const plans = await plansFor({ kind: 'check' })
    const updates = plans.flatMap(plan => plan.update === undefined ? [] : [plan.update])
    const unavailable = plans.find(plan => plan.status === 503)
    if (!updates.length && unavailable?.entry.kind === 'refused') {
      writeJson(res, unavailable.status, { error: unavailable.entry.error })
      return
    }
    writeJson(res, 200, { updates })
  }

  // Restart facts come from the profile, this process's cgroup and environment, and its stdio.
  const liveRestartFacts = (): RestartFacts => ({
    desktop: facts.desktop,
    env: process.env,
    execPath: process.execPath,
    argv: process.argv.slice(1),
    execArgv: process.execArgv,
    cwd: process.cwd(),
    interactive: process.stdin.isTTY === true || process.stdout.isTTY === true,
    systemd: readSystemdFacts(),
  })

  // POST performs the planned restart; GET only reads the plan.
  const restartHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const plan = planRestart((deps.restartFacts ?? liveRestartFacts)())
    // GET must stay side-effect free so prefetch or probing can never stop the host.
    if (req.method === 'GET' || req.method === 'HEAD') {
      writeJson(res, 200, { restart: { mode: plan.mode, ...plan.unit === undefined ? {} : { unit: plan.unit } } })
      return
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'plugin-manager: restart needs GET (plan) or POST (execute)' })
      return
    }
    if (restarting || (plan.mode !== 'manual' && (pendingWrites > 0 || gateway.isBusy()))) {
      writeJson(res, 409, { error: 'plugin-manager: restart or profile mutation pending' })
      return
    }
    let failed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const release = () => {
      if (failed) return
      failed = true
      clearTimeout(timer)
      restarting = false
      gateway.setRestartPending(false)
    }
    const mode = performRestart(plan, deps.restartRuntime, release)
    if (mode !== 'manual' && !failed) {
      restarting = true
      gateway.setRestartPending(true)
      // A rejected systemd request can leave this same host running.
      if (mode === 'systemd') timer = setTimeout(release, RESTART_WAIT_MS).unref()
    }
    writeJson(res, 202, { restart: { mode } })
  }

  return [
    { kind: 'exact', path: `${GATEWAY_PREFIX}/list`, handler: guard(listHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/install`, handler: mutation(installHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/update`, handler: mutation(updateHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/updates`, handler: mutation(updatesHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/remove`, handler: mutation(removeHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/status`, handler: guard(statusHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/set-enabled`, handler: mutation(setEnabledHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/failures`, handler: guard(failuresHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/mode`, handler: guard(modeHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/check-updates`, handler: guard(checkUpdatesHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/restart`, handler: guard(restartHandler) },
  ]
}

export { buildPluginRow }
