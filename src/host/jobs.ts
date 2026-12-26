import type { InstalledPluginItem, PluginUpdateOutcome } from '../core/protocol.ts'
import type { ControlChange } from '../core/conflict.ts'

const MAX_FINISHED_JOBS = 100

// The official CLI forwards to pnpm through cmd.exe on Windows, so shell metacharacters and leading option dashes must not reach its arguments.
const UNSAFE_SPEC_CHARS = /[&|<>"'`%!\n\r\0]/

export function unsafeSpecReason(spec: string): string | undefined {
  if (spec.trimStart().startsWith('-')) {
    return 'plugin-manager: spec 不能以 - 开头（防止命令行选项注入），已拒绝'
  }
  return UNSAFE_SPEC_CHARS.test(spec)
    ? 'plugin-manager: spec 含有危险的 shell 元字符或控制字符，已拒绝'
    : undefined
}

export type GatewayUpdateOutcome = PluginUpdateOutcome

export interface ExpectedPackage {
  version: string
  spec: string
}

export interface GatewayUpdateExpectation extends ExpectedPackage {
  target?: ExpectedPackage
}

export type GatewayUpdateEntry =
  | { kind: 'apply', id: string, version: string, expected?: ExpectedPackage }
  | { kind: 'migrate', id: string, targetId: string, targetVersion: string, targetSpec: string, expected?: GatewayUpdateExpectation }
  | { kind: 'refused', id: string, error: string }

export interface GatewayJob {
  id: string
  action: 'install' | 'update' | 'update-all' | 'migrate' | 'remove'
  spec: string
  targetId?: string
  targetVersion?: string
  sourceId?: string
  targetSpec?: string
  phase: 'running' | 'done' | 'error'
  plugin?: InstalledPluginItem
  conflicts?: ControlChange[]
  // Notices record duplicate bundle entries stripped after the CLI re-added an existing patch-row mount.
  notices?: ControlChange[]
  // A restart-required job is still done: the version landed, but this process has not loaded it.
  restartRequired?: string[]
  results?: GatewayUpdateOutcome[]
  current?: string
  // Warnings preserve pnpm's tolerated non-zero exit after the profile confirms the change landed.
  warnings?: string[]
  error?: string
}

type Mutation = Exclude<GatewayUpdateEntry, { kind: 'refused' }> | { kind: 'install' | 'remove'; spec: string }

function requestFor(entry: Mutation): Omit<GatewayJob, 'id' | 'phase'> {
  if (entry.kind === 'migrate') {
    const { id: sourceId, targetId, targetVersion, targetSpec } = entry
    const error = unsafeSpecReason(sourceId) ?? unsafeSpecReason(targetId) ?? unsafeSpecReason(targetSpec)
    return { action: 'migrate', spec: targetSpec, sourceId, targetId, targetVersion, targetSpec, error }
  }
  if (entry.kind === 'apply') {
    const spec = `${entry.id}@${entry.version}`
    return { action: 'update', spec, targetId: entry.id, targetVersion: entry.version, error: unsafeSpecReason(spec) }
  }
  return { action: entry.kind, spec: entry.spec, error: unsafeSpecReason(entry.spec) }
}

export class GatewayJobs {
  private readonly jobs = new Map<string, GatewayJob>()
  private readonly finishedOrder: string[] = []
  private counter = 0
  // One mutation queue prevents interleaved before/after captures.
  private queue: Promise<void> = Promise.resolve()
  private pending = 0
  restartPending = false
  private readonly attemptedUpdates = new WeakSet<GatewayJob>()

  constructor(private readonly execute: (job: GatewayJob, expected?: GatewayUpdateExpectation) => Promise<void>) {}

  isBusy(): boolean {
    return this.pending !== 0
  }

  // Recover the queue tail after every task so one failed write cannot block later mutations.
  withMutationLock<T>(task: () => Promise<T>): Promise<T> {
    if (this.restartPending) return Promise.reject(new Error('plugin-manager: restart pending'))
    this.pending += 1
    const result = this.queue.then(task)
    const release = (): void => { this.pending -= 1 }
    this.queue = result.then(release, release)
    return result
  }

  markUpdateAttempt(job: GatewayJob): void {
    this.attemptedUpdates.add(job)
  }

  private create(input: Omit<GatewayJob, 'id' | 'phase'>): GatewayJob {
    const job: GatewayJob = { ...input, id: `job-${++this.counter}`, phase: 'running' }
    this.jobs.set(job.id, job)
    return job
  }

  private async settle(job: GatewayJob, run: () => Promise<void>): Promise<void> {
    try {
      if (job.error === undefined) await run()
    } catch (error) {
      job.error = error instanceof Error ? error.message : String(error)
    }
    job.phase = job.error === undefined ? 'done' : 'error'
    this.finishedOrder.push(job.id)
    while (this.finishedOrder.length > MAX_FINISHED_JOBS) {
      const evicted = this.finishedOrder.shift()
      if (evicted !== undefined) this.jobs.delete(evicted)
    }
  }

  private enqueue(job: GatewayJob, run: () => Promise<void>): { jobId: string } {
    void this.settle(job, () => this.withMutationLock(run))
    return { jobId: job.id }
  }

  submit(entry: Mutation): { jobId: string } {
    const expected = 'expected' in entry ? structuredClone(entry.expected) : undefined
    const job = this.create(requestFor(entry))
    return this.enqueue(job, () => this.execute(job, expected))
  }

  // Batch is a serial sequence over the single-plugin writer; one refused row must not end the run.
  updateAll(plan: readonly GatewayUpdateEntry[]): { jobId: string } {
    const entries = structuredClone(plan).map(entry => entry.kind === 'refused' ? entry : {
      id: entry.id, expected: entry.expected, input: requestFor(entry),
    })
    const migrations = new Map<string, { index: number; spec: string }>()
    const results = entries.map((entry, index): PluginUpdateOutcome => {
      if ('error' in entry) return { id: entry.id, phase: 'error', error: entry.error }
      const { error, targetVersion } = entry.input
      if (error !== undefined) return { id: entry.id, phase: 'error', error }
      if (entry.input.action === 'migrate' && entry.input.targetId) {
        migrations.set(entry.input.targetId, { index, spec: entry.input.spec })
      }
      return { id: entry.id, targetVersion, phase: 'pending' }
    })
    // A local migration preserves the installed target, so it must read it before an npm update changes it.
    const order = new Set<number>()
    for (const [index, entry] of entries.entries()) {
      const migration = migrations.get(entry.id)
      if (migration && 'input' in entry && entry.input.action === 'update') order.add(migration.index)
      order.add(index)
    }
    const job = this.create({ action: 'update-all', spec: '', results })
    return this.enqueue(job, async () => {
      for (const index of order) {
        const entry = entries[index]
        const row = results[index]
        if (row.phase === 'error' || !('input' in entry)) continue
        // Only identical name@version writes overlap. A link: or file: migration never covers an npm update.
        const migration = migrations.get(entry.id)
        if (entry.input.action === 'update' && migration?.spec === entry.input.spec) {
          Object.assign(row, results[migration.index], { id: entry.id })
          continue
        }
        job.current = entry.id
        row.phase = 'running'
        const child = this.create(entry.input)
        // Batch children already hold the queue; settle them here without scheduling another lock.
        await this.settle(child, () => this.execute(child, entry.expected))
        row.phase = child.phase
        if (child.phase === 'done') {
          row.landed = child.plugin?.version ?? child.targetVersion
          if (child.restartRequired !== undefined && child.restartRequired.length > 0) row.restartRequired = true
        } else {
          row.error = child.error ?? 'plugin-manager: 更新失败'
        }
      }
      job.current = undefined
    })
  }

  status(jobId: string): GatewayJob | undefined {
    return structuredClone(this.jobs.get(jobId))
  }

  // A newest failed update at the current version must remain retryable instead of becoming already-latest.
  lastUpdateFailed(id: string, version: string): boolean {
    for (let index = this.finishedOrder.length - 1; index >= 0; index -= 1) {
      const jobId = this.finishedOrder[index]
      if (jobId === undefined) continue
      const job = this.jobs.get(jobId)
      if (job === undefined || !this.attemptedUpdates.has(job) || job.targetId !== id) continue
      return job.phase === 'error' && job.targetVersion === version
    }
    return false
  }
}
