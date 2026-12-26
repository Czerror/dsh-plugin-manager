import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { PluginUpdatePatchInjected } from './PluginUpdatePatch.tsx'
import type { PluginManagerService } from '../core/service.ts'
import { isThirdPartyPlugin } from '../core/updates.ts'
import {
  JOB_WAIT_MS, MAX_BATCH_UPDATES, RESTART_WAIT_MS, batchUpdateResult, parseFailuresSnapshot, parseFinishedUpdates,
  parseGatewayJob, parseGatewayJobId, parseInstallStatus, parseInstalledPlugin, parsePluginList,
  parseRestartMode, parseRestartPlan, parseRestartRequired, parseUpdateList, parseUpdateOutcomes,
  type InstallProgressItem, type PluginBatchUpdateResult, type PluginUpdateOutcome, type PluginUpdateResult,
  type RestartMode, type RestartPlanWire, type UpdateCursor,
} from '../core/protocol.ts'

const CHANNEL = '/plugin-installer'
// The GUI uses <base href="./">, so gateway URLs resolve from the entry directory.
const GATEWAY_PREFIX = 'api/plugin-manager'
const JOB_POLL_MS = 500

export type PluginManagerFace = PluginUpdatePatchInjected & PluginManagerService & {
  // Official channels expose no restart method, so restart always uses this loopback route.
  restart: () => Promise<RestartMode>
  restartPlan: () => Promise<RestartPlanWire>
  updateAll: (ids: readonly string[], onRow?: (row: UpdateCursor) => void, signal?: AbortSignal) => Promise<PluginBatchUpdateResult>
}

class RpcRefusal extends Error {}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function gatewayJson(endpoint: string, signal: AbortSignal, init?: RequestInit): Promise<unknown> {
  signal.throwIfAborted()
  const path = `${GATEWAY_PREFIX}/${endpoint}`
  const response = await fetch(path, { ...init, signal, headers: { 'content-type': 'application/json' } })
  if (response.status === 403) {
    throw new Error('plugin-manager: plugin management is only available from a local browser')
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(typeof body?.error === 'string' ? body.error : `plugin-manager: gateway ${path} failed: HTTP ${String(response.status)}`)
  }
  return response.json()
}

async function untilAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let cancel!: () => void
  const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(signal.reason) })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([run(), cancelled])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function pollDelay(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, JOB_POLL_MS)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export function createPluginManagerFace(ctx: ClientContext, lifetime?: AbortSignal): PluginManagerFace {
  const connection = ctx.get('connection') as ConnectionHandle

  // The deadline includes body decoding and carriers that ignore cancellation.
  async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, owner?: AbortSignal, ms = JOB_WAIT_MS): Promise<T> {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, lifetime, owner].filter(item => item !== undefined))
    const timeout = setTimeout(() => controller.abort(new Error('plugin-manager: request timed out')), ms)
    try {
      return await untilAbort(signal, () => run(signal))
    } finally {
      clearTimeout(timeout)
    }
  }

  const call = (endpoint: string, payload: unknown, owner?: AbortSignal, ms?: number) => bounded(async signal => {
    const result = await connection.rpc.call(CHANNEL, endpoint, payload, signal)
    if (!result.ok) {
      const { code, message } = result.error
      const detail = `plugin-installer ${endpoint} failed: ${code}: ${message}`
      if (code === 'gateway/internal' || code === 'internal') throw new Error(detail)
      throw new RpcRefusal(detail)
    }
    return result.value
  }, owner, ms)

  // Prefer the host verdict; probe directly only when the host cannot answer.
  const detectMode = async (signal: AbortSignal): Promise<boolean> => {
    try {
      const mode = await gatewayJson('mode', signal) as { official?: unknown }
      if (typeof mode?.official === 'boolean') return mode.official
    } catch { /* Desktop runtimes may not expose the gateway. */ }
    signal.throwIfAborted()
    try {
      const result = await connection.rpc.call(CHANNEL, 'list', {}, signal)
      return result.ok
    } catch {
      return false
    }
  }
  let mode: boolean | undefined
  let probe: { result: Promise<boolean>; controller: AbortController; users: number } | undefined
  const useOfficial = async (owner?: AbortSignal) => {
    owner?.throwIfAborted()
    if (mode !== undefined) return mode
    if (!probe) {
      // Leave room for the host's 30-second channel probe, but never write after a timeout.
      const controller = new AbortController()
      probe = { result: bounded(detectMode, controller.signal, 35_000), controller, users: 0 }
    }
    // A detail view and the list can be waiting for the same mode decision.
    const active = probe
    active.users++
    try {
      mode = await (owner ? untilAbort(owner, () => active.result) : active.result)
      return mode
    } finally {
      if (--active.users === 0) {
        probe = undefined
        if (mode === undefined) active.controller.abort()
      }
    }
  }

  const gatewayJob = (
    endpoint: string, payload: object, owner?: AbortSignal, ms?: number,
    onProgress?: (job: Record<string, unknown>) => void,
  ) => bounded(async signal => {
    const started = await gatewayJson(endpoint, signal, { method: 'POST', body: JSON.stringify(payload) })
    const jobId = parseGatewayJobId(started, endpoint)
    const status = `status?job=${encodeURIComponent(jobId)}`
    for (;;) {
      const job = parseGatewayJob(await gatewayJson(status, signal), jobId)
      signal.throwIfAborted()
      if (job.phase === 'done') return job
      onProgress?.(job)
      await pollDelay(signal)
    }
  }, owner, ms)

  const request = async (endpoint: string, payload?: object, owner?: AbortSignal) => (await useOfficial(owner))
    ? call(endpoint, payload ?? {}, owner)
    : bounded(signal => gatewayJson(endpoint, signal, payload && { method: 'POST', body: JSON.stringify(payload) }), owner)

  const listeners = new Set<() => void>()
  lifetime?.addEventListener('abort', () => listeners.clear(), { once: true })
  // One listener failure must not stop the others.
  const changed = <T>(value: T): T => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
      }
    }
    return value
  }

  const update = async (id: string, official: boolean, owner?: AbortSignal, ms?: number): Promise<PluginUpdateResult> => {
    if (official) return { plugin: parseInstalledPlugin(await call('update', { id }, owner, ms)), restartRequired: [] }
    const job = await gatewayJob('update', { id }, owner, ms)
    // A done job may still need a restart before this process loads the update.
    return { plugin: parseInstalledPlugin(job), restartRequired: parseRestartRequired(job.restartRequired) }
  }

  const updateAll: PluginManagerFace['updateAll'] = async (ids, onRow, owner) => {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('plugin-manager: updates needs string ids')
    }
    const rows: PluginUpdateOutcome[] = []
    const targets: string[] = []
    for (const id of new Set(ids.map(id => id.trim()))) {
      if (isThirdPartyPlugin(id)) targets.push(id)
      else rows.push({ id, phase: 'error', error: 'plugin-manager: batch updates exclude official packages' })
    }
    if (!targets.length) return batchUpdateResult(rows)
    const official = await useOfficial(owner)
    // The official channel has no batch endpoint, so batch remains a loop over its single writer.
    const size = official ? 1 : MAX_BATCH_UPDATES
    const deadline = Date.now() + JOB_WAIT_MS
    let cursor = 0
    const reportThrough = (end: number) => {
      while (cursor < end && !owner?.aborted && !lifetime?.aborted) {
        const id = targets[cursor++]
        try { onRow?.({ id, index: cursor, total: targets.length }) } catch { /* Progress cannot interrupt a write. */ }
      }
    }
    for (let start = 0; start < targets.length; start += size) {
      if (owner?.aborted || lifetime?.aborted) {
        for (const id of targets.slice(start)) rows.push({ id, phase: 'error', error: 'plugin-manager: not submitted' })
        break
      }
      const batch = targets.slice(start, start + size)
      const remaining = deadline - Date.now()
      const confirmed = new Map<string, PluginUpdateOutcome>()
      try {
        if (remaining <= 0) throw new Error('plugin-manager: batch timed out')
        if (official) {
          const id = batch[0]
          reportThrough(start + 1)
          const result = await update(id, true, owner, remaining)
          rows.push({ id, phase: 'done', landed: result.plugin.version })
        } else {
          const job = await gatewayJob('updates', { ids: batch }, owner, remaining, snapshot => {
            const progress = parseUpdateOutcomes(snapshot.results)
            if (progress.length === batch.length && progress.every((row, i) => row.id === batch[i])) {
              for (const row of progress) {
                if (row.phase === 'done' || row.phase === 'error') confirmed.set(row.id, row)
              }
            }
            const current = snapshot.current ?? progress.find(row => row.phase === 'running')?.id
            if (typeof current === 'string') reportThrough(start + batch.indexOf(current) + 1)
          })
          rows.push(...parseFinishedUpdates(job.results, batch))
          reportThrough(start + batch.length)
        }
      } catch (error) {
        if (error instanceof RpcRefusal) {
          rows.push({ id: batch[0], phase: 'error', error: error.message })
          continue
        }
        if (!official && start === 0 && !confirmed.size) throw error
        const reason = remaining <= 0 ? 'not submitted' : 'outcome unknown'
        for (const id of batch) {
          rows.push(confirmed.get(id) ?? { id, phase: 'error', error: `plugin-manager: ${reason}: ${failureText(error)}` })
        }
        for (const id of targets.slice(start + size)) rows.push({ id, phase: 'error', error: 'plugin-manager: not submitted' })
        break
      }
    }
    return batchUpdateResult(rows)
  }

  let pendingWrites = 0
  let restarting = false
  let restartGuard: { generation?: number; until: number } | undefined
  const restartPending = () => {
    if (!restartGuard) return restarting
    const current = connection.generation?.getSnapshot()?.id
    if (current !== undefined && current !== restartGuard.generation) mode = undefined
    else if (Date.now() < restartGuard.until) return true
    restartGuard = undefined
    return false
  }

  async function write<T>(run: () => Promise<T>): Promise<T> {
    if (restartPending()) throw new Error('plugin-manager: host is restarting')
    pendingWrites++
    try {
      return await run()
    } finally {
      pendingWrites--
    }
  }

  const list = async () => parsePluginList(await request('list'))
  return {
    isLoopback: connection.isLoopback,
    list,
    install: spec => write(async () => {
      const value = await useOfficial() ? await call('install', { spec }) : await gatewayJob('install', { spec })
      return parseInstalledPlugin(value)
    }).then(changed),
    update: (id, owner) => write(async () => update(id, await useOfficial(owner), owner)).then(changed),
    updateAll: (ids, onRow, owner) => write(() => updateAll(ids, onRow, owner)).then(result => {
      // Notify consumers only when at least one batch row landed.
      return result.applied.length > 0 ? changed(result) : result
    }),
    uninstall: id => write(async () => {
      if (await useOfficial()) return parsePluginList(await call('uninstall', { id }))
      await gatewayJob('remove', { id })
      return list()
    }).then(changed),
    setEnabled: (id, enabled) => write(async () => parseInstalledPlugin(await request('set-enabled', { id, enabled }))).then(changed),
    checkUpdates: async owner => parseUpdateList(await request('check-updates', undefined, owner)),
    restartPlan: async () => parseRestartPlan(await bounded(signal => gatewayJson('restart', signal))),
    restart: async () => {
      if (restartPending() || pendingWrites > 0) throw new Error('plugin-manager: host is busy')
      restarting = true
      try {
        const result = parseRestartMode(await bounded(signal => gatewayJson('restart', signal, { method: 'POST' })))
        // A 202 response precedes host exit. Release on reconnect or when a failed restart times out.
        if (result !== 'manual') {
          restartGuard = { generation: connection.generation?.getSnapshot()?.id, until: Date.now() + RESTART_WAIT_MS }
        }
        return result
      } finally {
        restarting = false
      }
    },
    status: async (owner?: AbortSignal): Promise<InstallProgressItem> => {
      if (await useOfficial(owner)) return parseInstallStatus(await call('status', {}, owner))
      return pendingWrites > 0 ? { kind: 'install', stage: 'download' } : { kind: 'idle', stage: 'fetch' }
    },
    failures: async () => parseFailuresSnapshot(await request('failures')),
    onChange: cb => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
  }
}
