// The CLI is the profile writer except on application-owned profiles, which use the official in-process manager.

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import semver from 'semver'
import { awaitCliExit, capture, composedEntryIdsOf, findDshBinary, hostBundleDir, MAX_DUMP_CONFIG_BYTES, spawnDsh } from './cli.ts'
import { applyNativeUpdate, nativeManagerFailure, nativeUpdateFailure, nativeUpdateRestartRequired, nativeUpdateRestoreNote, restoreBundleIndex, restoreBundleSelection, type NativePluginManager } from './native-manager.ts'
import type { InstalledPluginItem } from '../core/protocol.ts'
import type { ControlChange } from '../core/conflict.ts'
import { diffLayer, overlappingIds, significantChanges, type LayerChange, type LayerSnapshot } from '../core/patch-diff.ts'
import { declaresBundle, duplicateMountBundles } from './bundle-guard.ts'
import { readPatchText, readProfileManifest, reorderProfileBundle, stripProfileBundles, type ProfileFacts, type ProfileManifest } from './profile.ts'
import { declaredRowIds, insertRowsOf, inspectBundlePatch, pruneOrphanRowOverrides, repairStaleRowNames, writePatchAtomic, type PrunedOverrides, type RepairedRowNames } from './rows.ts'
import { isDirectRegistrySpec, isValidNpmPackageName } from './registry.ts'
import { buildPluginRow, claimedEntryIdsOf } from './state.ts'
import { createOutputCapture } from './console-output.ts'
import { GatewayJobs, type ExpectedPackage, type GatewayJob, type GatewayUpdateEntry, type GatewayUpdateExpectation } from './jobs.ts'

export { unsafeSpecReason, type GatewayJob, type GatewayUpdateEntry, type GatewayUpdateExpectation, type GatewayUpdateOutcome } from './jobs.ts'

export { nativeManagerFailure, nativeManagerRefusalCode, nativeManagerRestartRequired, nativeUpdateFailure, nativeUpdateRefusalCode, nativeUpdateRestartRequired, nativeUpdateRestoreNote, type NativePluginManager, type NativeManagerOutcome, type NativeUpdateOutcome } from './native-manager.ts'

export { findDshBinary, hostBundleDir, readFileHead, isNodeScript, dshSpawnCommand, windowsCmdPath, windowsCmdShimArgs, withPrependedPath, SPAWN_FAILURE_EXIT_CODE, guardSpawnFailure, type ChildExit, awaitChildExit, awaitCliExit, spawnDsh, composedEntryIdsOf, detectOfficialChannels } from './cli.ts'

const ADD_TIMEOUT_MS = 6 * 60_000
const REMOVE_TIMEOUT_MS = 2 * 60_000
const MAX_OUTPUT_BYTES = 32_000

function controlChange(change: LayerChange): ControlChange {
  return { ...change, name: change.id }
}

// Match pnpm's bracketed ignored-build diagnostic through the end of its line.
const IGNORED_BUILDS_PATTERN = /\[ERR_PNPM_IGNORED_BUILDS\][ \t]*Ignored build scripts:[^\n\r]*/

// pnpm prints this non-zero exit after writing the profile; only the profile can prove whether the run landed.
export function reportsIgnoredBuilds(output: string): boolean {
  return IGNORED_BUILDS_PATTERN.test(output)
}

interface CapturedState extends ProfileManifest {
  layer: LayerSnapshot
  patchText: string
}

// A tolerated exit carries pnpm's diagnostic while the profile decides whether the change landed.
interface TolerableExit {
  code: number | null
  output: string
}

export class CliGateway {
  private readonly jobs = new GatewayJobs((job, expected) => this.executeJob(job, expected))

  constructor(
    private readonly facts: ProfileFacts,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly deps: {
      spawnImpl?: typeof spawnDsh
      findBinary?: (env: NodeJS.ProcessEnv) => string | null
      nativeManager?: () => NativePluginManager | undefined
      writePatch?: typeof writePatchAtomic
    } = {},
  ) {}

  isBusy(): boolean {
    return this.jobs.isBusy()
  }

  setRestartPending(pending: boolean): void {
    this.jobs.restartPending = pending
  }

  withMutationLock<T>(task: () => Promise<T>): Promise<T> {
    return this.jobs.withMutationLock(task)
  }

  private binary(): string | null {
    return this.deps.findBinary !== undefined ? this.deps.findBinary(this.env) : findDshBinary(this.env)
  }

  // Application-owned profiles use the official manager because the CLI refuses to write them.
  private nativeManager(): NativePluginManager | undefined {
    if (this.facts.desktop !== true) return undefined
    return this.deps.nativeManager?.()
  }

  // Route guards must not demand a CLI when the official manager owns the write.
  usesNativeWriter(): boolean {
    return this.nativeManager() !== undefined
  }

  private async runCli(
    binary: string,
    args: string[],
    timeoutMs: number,
    maxOutputBytes: number = MAX_OUTPUT_BYTES,
  ): Promise<{ code: number | null; output: string; trimmed: boolean }> {
    const output = createOutputCapture(maxOutputBytes)
    const child = this.spawnCli(binary, args)
    child.stdout?.on('data', (chunk: Buffer) => { capture(chunk, output) })
    child.stderr?.on('data', (chunk: Buffer) => { capture(chunk, output) })
    const code = await awaitCliExit(child, output, timeoutMs)
    return { code, output: output.read(), trimmed: output.trimmed() }
  }

  private restoreSpec(name: string, spec: string): string {
    if (/^(?:link:|file:|git:|git\+|github:|https?:\/\/|npm:)/.test(spec)) return spec
    if (spec === '') return name
    return `${name}@${spec}`
  }

  private async runMigration(job: GatewayJob, expected?: GatewayUpdateExpectation): Promise<void> {
    if (this.usesNativeWriter()) throw new Error('plugin-manager: 官方插件管理器不支持聚合包迁移')
    const binary = this.binary()
    if (binary === null) {
      job.error = 'plugin-manager: dsh CLI not found on PATH'
      return
    }
    const sourceId = job.sourceId
    const targetId = job.targetId
    const targetVersion = job.targetVersion
    const targetSpec = job.targetSpec
    if (sourceId === undefined || targetId === undefined || targetVersion === undefined || targetSpec === undefined) {
      job.error = 'plugin-manager: migration job is missing source/target identity'
      return
    }
    const before = await this.capture('before')
    await this.assertCurrent(before, sourceId, expected)
    const oldSpec = before.dependencies[sourceId]
    const oldIndex = before.bundles.indexOf(sourceId)
    const targetPreviouslyInstalled = Object.hasOwn(before.dependencies, targetId)
    const targetIsLocal = /^(?:link:|file:)/.test(targetSpec)
    if (expected !== undefined && targetPreviouslyInstalled !== (expected.target !== undefined)) {
      throw new Error(`plugin-manager: migration target ${targetId} changed; check for updates again`)
    }
    if (targetPreviouslyInstalled) {
      const current = await this.assertCurrent(before, targetId, expected?.target)
      if (!targetIsLocal && (current.source.kind !== 'npm' || !isDirectRegistrySpec(current.source.spec)
        || !semver.valid(current.version) || semver.gt(current.version, targetVersion))) {
        throw new Error(`plugin-manager: cannot replace ${targetId}@${current.version} with ${targetSpec}`)
      }
    }

    const remove = await this.runCli(
      binary,
      ['plugin', '--profile', this.facts.profileName, 'remove', sourceId],
      REMOVE_TIMEOUT_MS,
    )
    if (remove.code !== 0) {
      job.error = remove.output === ''
        ? `plugin-manager: dsh plugin remove ${sourceId} failed with code ${String(remove.code)}`
        : remove.output
      return
    }
    let after = await this.capture()
    if (Object.hasOwn(after.dependencies, sourceId)) {
      job.error = `plugin-manager: dsh plugin remove 报告成功，但 ${sourceId} 仍在 profile 中`
      return
    }
    const shouldAddTarget = targetPreviouslyInstalled
      ? !targetIsLocal
      : !Object.hasOwn(after.dependencies, targetId)
    // Migration shares the install path's tolerated pnpm exit, so the profile remains the landing authority.
    let tolerated: TolerableExit | undefined
    if (shouldAddTarget) {
      const add = await this.runCli(
        binary,
        ['plugin', '--profile', this.facts.profileName, 'add', targetSpec],
        ADD_TIMEOUT_MS,
      )
      if (add.code !== null && add.code > 0 && reportsIgnoredBuilds(add.output)) tolerated = { code: add.code, output: add.output }
      if (add.code !== 0 && tolerated === undefined) {
        if (await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)) {
          job.error = `plugin-manager: 迁移安装 ${targetSpec} 失败${add.output === '' ? '' : `：\n${add.output}`}`
        }
        return
      }
      after = await this.capture()
    }
    if (!Object.hasOwn(after.dependencies, targetId)) {
      const rolledBack = await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)
      if (rolledBack) {
        job.error = tolerated === undefined
          ? `plugin-manager: dsh plugin add 报告成功，但 ${targetId} 未出现在 profile 中`
          : `plugin-manager: 迁移安装 ${targetSpec} 失败${tolerated.output === '' ? '' : `：\n${tolerated.output}`}`
      }
      return
    }
    // The migration install can write a bundle package without selecting it, which mounts nothing.
    if (shouldAddTarget && await this.bundleSelectionMissing(
      targetId,
      after.bundles,
      !targetPreviouslyInstalled || before.bundles.includes(targetId),
    )) {
      if (await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)) {
        job.error = this.halfMountError(targetId, '迁移安装只写入了依赖，', tolerated)
      }
      return
    }
    const stripped = await this.stripDuplicateMounts(job, before, after)
    if (stripped === undefined) {
      await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)
      return
    }
    if (stripped.length > 0) {
      job.notices = stripped.map(name => ({ id: name, name, from: 'enabled', to: 'uninstalled' }))
    }
    let updated: InstalledPluginItem
    try {
      if (oldIndex >= 0) await reorderProfileBundle(this.facts.packageJsonPath, targetId, oldIndex)
      after = await this.capture()
      const verify = await this.dumpProfile(binary)
      if (verify.code !== 0) {
        throw new Error(`迁移后的启动预检失败${verify.output === '' ? '' : `：\n${verify.output}`}`)
      }
      updated = await buildPluginRow(this.facts, targetId, after.dependencies[targetId], after.layer.rows)
      // Local links carry checkout versions, so only registry migrations require the exact target version.
      if (!targetIsLocal && updated.version !== targetVersion) {
        throw new Error(`迁移后 ${targetId} 版本为 ${updated.version}，预期 ${targetVersion}`)
      }
      // Retired aggregate rows leave user overrides orphaned after migration; skip pruning on truncated dumps.
      if (!verify.trimmed && await this.pruneOrphanOverrides(job, verify.output) === undefined) return
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      await this.rollbackMigration(job, sourceId, targetId, oldSpec, oldIndex, targetPreviouslyInstalled)
      job.error = `plugin-manager: ${reason}；${job.error}`
      return
    }
    job.plugin = updated
    job.conflicts = significantChanges(diffLayer(before.layer, after.layer)).map(controlChange)
    if (tolerated !== undefined) this.recordToleratedExit(job, tolerated)
  }

  private async rollbackMigration(
    job: GatewayJob,
    sourceId: string,
    targetId: string,
    oldSpec: string,
    oldIndex: number,
    targetPreviouslyInstalled: boolean,
  ): Promise<boolean> {
    const binary = this.binary()
    if (binary === null) {
      job.error = 'plugin-manager: 迁移失败且无法回滚：dsh CLI not found on PATH'
      return false
    }
    const current = await this.capture()
    const restoreOld = this.restoreSpec(sourceId, oldSpec)
    if (!targetPreviouslyInstalled && Object.hasOwn(current.dependencies, targetId)) {
      const removed = await this.runCli(binary, ['plugin', '--profile', this.facts.profileName, 'remove', targetId], REMOVE_TIMEOUT_MS)
      if (removed.code !== 0 || Object.hasOwn((await this.capture()).dependencies, targetId)) {
        job.error = this.incompleteRollback(
          targetId,
          restoreOld,
          `dsh plugin remove ${targetId} 失败（退出码 ${String(removed.code)}）${removed.output === '' ? '' : `：\n${removed.output}`}`,
        )
        return false
      }
    }
    // Re-adding the legacy package would recreate two aggregates with the same row ids.
    if (targetPreviouslyInstalled) {
      job.error = 'plugin-manager: 聚合包迁移失败，已保留当前聚合包并移除旧包'
      return true
    }
    const restored = await this.runCli(
      binary,
      ['plugin', '--profile', this.facts.profileName, 'add', restoreOld],
      ADD_TIMEOUT_MS,
    )
    if (restored.code !== 0 || !Object.hasOwn((await this.capture()).dependencies, sourceId)) {
      job.error = `plugin-manager: 迁移失败且回滚到 ${restoreOld} 失败${restored.output === '' ? '' : `：\n${restored.output}`}`
      return false
    }
    if (oldIndex >= 0) {
      try {
        await reorderProfileBundle(this.facts.packageJsonPath, sourceId, oldIndex)
        if ((await readProfileManifest(this.facts.packageJsonPath)).bundles.indexOf(sourceId) !== oldIndex) {
          throw new Error('profile 未保留旧包层位置')
        }
      } catch (error) {
        job.error = `plugin-manager: 回滚未完成：旧包已装回，但未能恢复 ${sourceId} 的 bundle 顺序：${error instanceof Error ? error.message : String(error)}`
        return false
      }
    }
    job.error = 'plugin-manager: 聚合包迁移失败，已回滚到旧包'
    return true
  }

  // A failed rollback leaves only the current aggregate, which is safer than restoring duplicate row ids.
  private incompleteRollback(targetId: string, restoreOld: string, reason: string): string {
    return [
      `plugin-manager: 迁移失败且回滚未完成：需手工 remove ${targetId}`,
      `请执行：dsh plugin --profile ${this.facts.profileName} remove ${targetId}`,
      `如需恢复旧包，再执行：dsh plugin --profile ${this.facts.profileName} add ${restoreOld}`,
      `原因：${reason}`,
    ].join('\n')
  }

  private spawnCli(binary: string, args: string[]) {
    return (this.deps.spawnImpl ?? spawnDsh)(binary, args, this.env)
  }

  install(spec: string): { jobId: string } {
    return this.jobs.submit({ kind: 'install', spec })
  }

  update(id: string, version: string, expected?: ExpectedPackage): { jobId: string } {
    return this.jobs.submit({ kind: 'apply', id, version, expected })
  }

  updateAll(entries: readonly GatewayUpdateEntry[]): { jobId: string } {
    return this.jobs.updateAll(entries)
  }

  migrate(sourceId: string, targetId: string, targetVersion: string, targetSpec: string, expected?: GatewayUpdateExpectation): { jobId: string } {
    return this.jobs.submit({ kind: 'migrate', id: sourceId, targetId, targetVersion, targetSpec, expected })
  }

  remove(id: string): { jobId: string } {
    return this.jobs.submit({ kind: 'remove', spec: id })
  }

  status(jobId: string): GatewayJob | undefined {
    return this.jobs.status(jobId)
  }

  lastUpdateFailed(id: string, version: string): boolean {
    return this.jobs.lastUpdateFailed(id, version)
  }

  private async executeJob(job: GatewayJob, expected?: GatewayUpdateExpectation): Promise<void> {
    let failure = 'unexpected gateway failure'
    try {
      if (job.action === 'migrate') {
        failure = 'unexpected migration failure'
        await this.runMigration(job, expected)
        return
      }
      const native = this.nativeManager()
      const before = await this.capture('before')
      if (job.action === 'update' && job.targetId !== undefined) {
        await this.assertCurrent(before, job.targetId, expected, this.lastUpdateFailed(job.targetId, job.targetVersion ?? ''))
        this.jobs.markUpdateAttempt(job)
      } else if (job.action === 'remove' && !Object.hasOwn(before.dependencies, job.spec)) {
        throw new Error(`plugin-manager: plugin ${job.spec} is not installed`)
      }
      if (native === undefined) {
        const remove = job.action === 'remove'
        const args = ['plugin', '--profile', this.facts.profileName, remove ? 'remove' : 'add', job.spec]
        await this.runInner(job, args, remove ? REMOVE_TIMEOUT_MS : ADD_TIMEOUT_MS, before)
      } else if (job.action === 'update') {
        failure = '官方插件管理器更新失败'
        await this.runNativeUpdate(job, native, before)
      } else if (job.action === 'install') {
        failure = '官方插件管理器安装失败'
        await this.runNativeInstall(job, native, before)
      } else {
        failure = '官方插件管理器卸载失败'
        await this.runNativeRemove(job, native, before)
      }
    } catch (error) {
      job.error = `plugin-manager: ${failure}: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  // Native install resolves successfully even on refusal, so inspect the verdict and verify the profile changed.
  private async runNativeInstall(job: GatewayJob, native: NativePluginManager, before: CapturedState): Promise<void> {
    const verdict = await native.installBundle(job.spec, { enabled: true, requestId: job.id })
    const refusal = nativeManagerFailure(verdict)
    if (refusal !== undefined) {
      job.error = `plugin-manager: 官方插件管理器安装失败：${refusal}`
      return
    }
    const after = await this.capture()
    const name = this.newDependency(before, after, job.spec)
    if (name === undefined) {
      job.error = 'plugin-manager: 官方插件管理器报告成功，但 profile 未新增任何依赖（安装未生效）'
      return
    }
    job.plugin = await buildPluginRow(this.facts, name, after.dependencies[name], after.layer.rows)
    job.conflicts = significantChanges(diffLayer(before.layer, after.layer)).map(controlChange)
  }

  // Native update owns replacement and rollback; this path only restores bundle order and retries one bundle-in-use refusal.
  private async runNativeUpdate(job: GatewayJob, native: NativePluginManager, before: CapturedState): Promise<void> {
    const targetId = job.targetId
    const targetVersion = job.targetVersion
    if (targetId === undefined || targetVersion === undefined) {
      job.error = 'plugin-manager: update job is missing the target id or version'
      return
    }
    const updateBundle = native.updateBundle?.bind(native)
    if (updateBundle === undefined) {
      job.error = `plugin-manager: 官方插件管理器没有提供 updateBundle（需要 DSH >= 0.2.2-rc.1），无法在该 profile 上更新 ${targetId}`
      return
    }
    // Capture the layer index before the official removal drops the bundle.
    const index = before.bundles.indexOf(targetId)
    const attempt = await applyNativeUpdate(updateBundle, targetId, targetVersion, job.id)
    const refusal = nativeUpdateFailure(attempt.outcome)
    if (refusal !== undefined) {
      // A refused removal can deselect the bundle on disk; restore it before reporting failure.
      const restore = index < 0 ? '' : await restoreBundleSelection(this.facts.packageJsonPath, native, targetId)
      job.error = `plugin-manager: 官方插件管理器更新失败：${refusal}${attempt.remedy}${nativeUpdateRestoreNote(attempt.outcome)}${restore}`
      return
    }
    const after = await this.capture()
    if (!Object.hasOwn(after.dependencies, targetId)) {
      job.error = 'plugin-manager: 官方插件管理器报告成功，但目标插件未保留在 profile 中（更新未生效）'
      return
    }
    const updated = await buildPluginRow(this.facts, targetId, after.dependencies[targetId], after.layer.rows)
    if (updated.version !== targetVersion) {
      job.error = `plugin-manager: 官方插件管理器报告成功，但 ${targetId} 仍为 ${updated.version}，预期 ${targetVersion}（更新未生效）`
      return
    }
    // restart-required is a landed update awaiting restart, never a failure.
    if (nativeUpdateRestartRequired(attempt.outcome)) job.restartRequired = [targetId]
    await restoreBundleIndex(this.facts.packageJsonPath, targetId, index)
    // Prune orphan overrides only when composition succeeds; otherwise leave the patch untouched.
    if (await this.pruneOrphanOverrides(job) === undefined) return
    job.plugin = updated
    job.conflicts = significantChanges(diffLayer(before.layer, after.layer)).map(controlChange)
  }

  // Native removal resolves on refusal, so inspect the verdict and verify the dependency disappeared.
  private async runNativeRemove(job: GatewayJob, native: NativePluginManager, before: CapturedState): Promise<void> {
    const verdict = await native.removeBundle(job.spec)
    const refusal = nativeManagerFailure(verdict)
    if (refusal !== undefined) {
      job.error = `plugin-manager: 官方插件管理器卸载失败：${refusal}`
      return
    }
    const after = await this.capture()
    if (Object.hasOwn(after.dependencies, job.spec)) {
      job.error = 'plugin-manager: 官方插件管理器报告成功，但依赖仍在 profile 中（卸载未生效）'
      return
    }
    job.plugin = await buildPluginRow(this.facts, job.spec, before.dependencies[job.spec], after.layer.rows)
    job.conflicts = significantChanges(diffLayer(before.layer, after.layer)).map(controlChange)
  }

  private async capture(phase: 'before' | 'after' = 'after'): Promise<CapturedState> {
    const patchText = await readPatchText(this.facts.patchPath)
    // A broken before-state patch must not block a mutation; the CLI owns the write error.
    const { defaults: rows } = inspectBundlePatch(patchText, phase === 'before' ? undefined : this.facts.patchPath)
    const manifest = await readProfileManifest(this.facts.packageJsonPath)
    return { ...manifest, layer: { rows, bundles: manifest.bundles }, patchText }
  }

  // A route may have planned against a profile that changed while this job was queued.
  private async assertCurrent(before: CapturedState, id: string, expected?: ExpectedPackage, repair = false): Promise<InstalledPluginItem> {
    if (!Object.hasOwn(before.dependencies, id)) throw new Error(`plugin-manager: plugin ${id} is not installed`)
    const spec = before.dependencies[id]
    const current = await buildPluginRow(this.facts, id, spec, before.layer.rows, repair)
    if (expected !== undefined && (spec !== expected.spec || current.version !== expected.version || current.version === 'unknown')) {
      throw new Error(`plugin-manager: ${id} changed; check for updates again`)
    }
    return current
  }

  private async runInner(job: GatewayJob, args: string[], timeoutMs: number, before: CapturedState): Promise<void> {
    const binary = this.binary()
    if (binary === null) {
      job.error = 'plugin-manager: dsh CLI not found on PATH'
      return
    }
    const { code, output } = await this.runCli(binary, args, timeoutMs)
    const tail = output.trim()
    // pnpm's ignored-build exit arrives after the profile write, so landing is decided from the profile.
    const tolerated: TolerableExit | undefined =
      code !== null && code > 0 && reportsIgnoredBuilds(tail) ? { code, output: tail } : undefined
    if (code !== 0 && tolerated === undefined) {
      job.error = tail === '' ? `plugin-manager: dsh plugin ${job.action} exited with code ${String(code)}` : tail
      return
    }
    let after = await this.capture()
    // Capture CLI selection before duplicate correction so the correction is not mistaken for landing evidence.
    const reconciledBundles = after.bundles
    // CLI reconciliation can re-add an existing patch-row mount; strip those new entries before validation.
    const stripped = await this.stripDuplicateMounts(job, before, after)
    if (stripped === undefined) return
    if (stripped.length > 0) {
      job.notices = stripped.map(name => ({ id: name, name, from: 'enabled', to: 'uninstalled' }))
      after = await this.capture()
    }
    const conflicts = significantChanges(diffLayer(before.layer, after.layer))
    if (job.action === 'install') {
      const name = this.newDependency(before, after, job.spec)
      if (name === undefined) {
        // Neither a zero nor a tolerated exit proves an install landed.
        job.error = tolerated?.output ?? 'plugin-manager: dsh plugin add 报告成功，但 profile 未新增任何依赖（安装未生效）'
        return
      }
      // A dependency without bundle selection is a half mount even when the pnpm exit is tolerated.
      if (await this.bundleSelectionMissing(name, reconciledBundles)) {
        job.error = this.halfMountError(name, 'dsh plugin add 只写入了依赖，', tolerated)
        return
      }
      let claimed: string[]
      let installed: InstalledPluginItem
      try {
        claimed = await claimedEntryIdsOf(this.facts, name)
        installed = await buildPluginRow(this.facts, name, after.dependencies[name], after.layer.rows)
      } catch (error) {
        await this.rollbackInstall(job, name, `无法读取新增包 ${name} 的补丁：${error instanceof Error ? error.message : String(error)}`, conflicts)
        return
      }
      // A duplicate entry id is boot-blocking; roll back the new package instead of disabling shared rows.
      const duplicate = await this.detectDuplicateClaims(name, claimed, after)
      if (duplicate.ids.length > 0) {
        await this.rollbackInstall(job, name, `与现有插件的入口 id 冲突（${duplicate.ids.join(', ')}）`, conflicts)
        return
      }
      // Composition cannot detect an unresolvable insert package, so check it statically before boot.
      const missing = await this.unresolvableInsertNames(name)
      if (missing.length > 0) {
        await this.rollbackInstall(job, name, `入口引用了不可解析的包（${missing.join(', ')}）`, conflicts)
        return
      }
      await this.verifyBoot(job, conflicts, { name, claimed })
      if (job.error !== undefined) return
      if (duplicate.unreadable !== undefined) throw duplicate.unreadable
      job.plugin = installed
    } else if (job.action === 'update') {
      const targetId = job.targetId
      const targetVersion = job.targetVersion
      if (targetId === undefined || targetVersion === undefined || !Object.hasOwn(after.dependencies, targetId)) {
        job.error = tolerated?.output ?? 'plugin-manager: dsh plugin add 报告成功，但目标插件未保留在 profile 中（更新未生效）'
        return
      }
      const updated = await buildPluginRow(this.facts, targetId, after.dependencies[targetId], after.layer.rows)
      if (updated.version !== targetVersion) {
        job.error = tolerated?.output ?? `plugin-manager: dsh plugin add 报告成功，但 ${targetId} 仍为 ${updated.version}，预期 ${targetVersion}（更新未生效）`
        return
      }
      // A patch-row-mounted replacement was never selected, so its missing selection is not a loss.
      if (await this.bundleSelectionMissing(targetId, reconciledBundles, before.bundles.includes(targetId))) {
        job.error = this.halfMountError(targetId, 'dsh plugin add 更新了版本，但 ', tolerated)
        return
      }
      job.plugin = updated
      const boot = await this.verifyBoot(job, conflicts)
      if (job.error !== undefined) return
      // The composed target profile decides which override ids still exist after an update; skip truncated dumps.
      if (boot !== undefined && !boot.trimmed && await this.pruneOrphanOverrides(job, boot.dump) === undefined) return
    } else {
      // A removal is done only when the dependency disappeared from the profile.
      if (Object.hasOwn(after.dependencies, job.spec)) {
        job.error = tolerated?.output ?? 'plugin-manager: dsh plugin remove 报告成功，但依赖仍在 profile 中（卸载未生效）'
        return
      }
      job.plugin = await buildPluginRow(this.facts, job.spec, before.dependencies[job.spec], after.layer.rows)
    }
    job.conflicts = conflicts.map(controlChange)
    if (tolerated !== undefined) this.recordToleratedExit(job, tolerated)
  }

  // Keep pnpm's tolerated diagnostic on a done job so the accepted non-zero exit remains observable.
  private recordToleratedExit(job: GatewayJob, tolerated: TolerableExit): void {
    job.warnings = [...(job.warnings ?? []), tolerated.output]
    console.warn(
      `[plugin-manager] 退出码 ${String(tolerated.code)} 已按完成处理：profile 变更已落地，pnpm 只是跳过了构建脚本（可用 pnpm approve-builds 复核）：\n${tolerated.output}`,
    )
  }

  // Strip only bundle entries newly added for packages the before-state already mounted through patch rows.
  private async stripDuplicateMounts(job: GatewayJob, before: CapturedState, after: CapturedState): Promise<string[] | undefined> {
    try {
      const strip = await duplicateMountBundles(
        this.facts,
        { patchText: before.patchText, dependencies: Object.keys(before.dependencies), rowEnabled: before.layer.rows },
        before.layer.bundles,
        after.layer.bundles,
      )
      if (strip.length === 0) return []
      await stripProfileBundles(this.facts.packageJsonPath, strip)
      return strip
    } catch (error) {
      job.error = `plugin-manager: 重复挂载保护写回失败：${error instanceof Error ? error.message : String(error)}（profile 的 dsh.profile.bundles 可能仍处于重复挂载状态，下次启动前请手动检查 ${this.facts.packageJsonPath}）`
      return undefined
    }
  }

  // --dump-config is read-only and binds no port, so it is safe as a boot preflight on every runtime.
  private dumpProfile(binary: string) {
    return this.runCli(binary, ['--profile', this.facts.profileName, '--dump-config'], 90_000, MAX_DUMP_CONFIG_BYTES)
  }

  private async compositionOf(): Promise<string | undefined> {
    const binary = this.binary()
    if (binary === null) return undefined
    try {
      const dump = await this.dumpProfile(binary)
      return dump.code === 0 && !dump.trimmed ? dump.output : undefined
    } catch {
      return undefined
    }
  }

  // Keep overrides for ids declared by the composition or any still-listed bundle layer.
  private async liveOverrideIds(composed: ReadonlySet<string>): Promise<Set<string> | undefined> {
    const live = new Set(composed)
    let manifest
    try {
      manifest = await readProfileManifest(this.facts.packageJsonPath)
    } catch {
      return undefined
    }
    const binary = this.binary()
    for (const name of manifest.bundles) {
      const dir = await this.bundleLayerDir(name, manifest.dependencies, binary)
      if (dir === undefined) return undefined
      let text: string
      try {
        text = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
      } catch (error) {
        // A plain plugin declares no rows; any other read failure leaves its declarations unknown.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        return undefined
      }
      try {
        for (const id of declaredRowIds(text, join(dir, 'cordis.patch.yml'))) live.add(id)
      } catch {
        return undefined
      }
    }
    return live
  }

  private async bundleLayerDir(name: string, dependencies: Record<string, string>, binary: string | null): Promise<string | undefined> {
    const dir = join(this.facts.profileDir, 'node_modules', ...name.split('/'))
    try {
      await readFile(join(dir, 'package.json'), 'utf8')
      return dir
    } catch {
      // An absent profile copy may be installation-provided or the package being replaced; dependencies distinguish them.
    }
    if (Object.hasOwn(dependencies, name)) return undefined
    return hostBundleDir(binary, name)
  }

  // Live row names come from the installed bundle patches the loader composes.
  private async liveEntryNames(): Promise<Map<string, string> | undefined> {
    const names = new Map<string, string>()
    let manifest
    try {
      manifest = await readProfileManifest(this.facts.packageJsonPath)
    } catch {
      return undefined
    }
    for (const name of manifest.bundles) {
      const dir = join(this.facts.profileDir, 'node_modules', ...name.split('/'))
      let text: string
      try {
        text = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        return undefined
      }
      for (const row of inspectBundlePatch(text, join(dir, 'cordis.patch.yml')).insertRows) {
        if (row.id === undefined || row.name === undefined) continue
        const prior = names.get(row.id)
        if (prior !== undefined && prior !== row.name) return undefined
        names.set(row.id, row.name)
      }
    }
    return names
  }

  // Include semantics skip rows whose name differs from the inserted entry, so renamed packages leave dead overrides.
  async repairProfileRowNames(): Promise<Array<{ id: string; from: string; to: string }>> {
    if (this.jobs.restartPending) return []
    return await this.withMutationLock(() => this.repairProfileRowNamesLocked())
  }

  private async repairProfileRowNamesLocked(): Promise<Array<{ id: string; from: string; to: string }>> {
    const names = await this.liveEntryNames()
    if (names === undefined || names.size === 0) return []
    let text: string
    try {
      text = await readFile(this.facts.patchPath, 'utf8')
    } catch {
      return []
    }
    let repaired: RepairedRowNames
    try {
      repaired = repairStaleRowNames(text, this.facts.patchPath, names)
    } catch {
      // The CLI owns patch parse errors; this gateway must not repair an unreadable file.
      return []
    }
    if (repaired.repaired.length === 0) return []
    await (this.deps.writePatch ?? writePatchAtomic)(this.facts.patchPath, repaired.text, text)
    return repaired.repaired
  }

  // Drop only this package's overrides for ids absent from the composed target and every bundle layer.
  private async pruneOrphanOverrides(job: GatewayJob, dumpText?: string): Promise<string[] | undefined> {
    // Repair renamed rows before pruning so a live row is not mistaken for an orphan.
    try {
      const repaired = await this.repairProfileRowNamesLocked()
      if (repaired.length > 0) {
        console.warn('[plugin-manager] 已修复 profile 中失效的行名：' + repaired.map(row => `${row.id}（${row.from} → ${row.to}）`).join('、'))
      }
    } catch (error) {
      console.warn('[plugin-manager] profile 行名修复失败：' + (error instanceof Error ? error.message : String(error)))
    }
    const dump = dumpText ?? await this.compositionOf()
    if (dump === undefined) return []
    const composed = composedEntryIdsOf(dump)
    if (composed === undefined) return []
    const live = await this.liveOverrideIds(composed)
    if (live === undefined) return []
    let text: string
    try {
      text = await readFile(this.facts.patchPath, 'utf8')
    } catch {
      return []
    }
    let pruned: PrunedOverrides
    try {
      pruned = pruneOrphanRowOverrides(text, this.facts.patchPath, live)
    } catch {
      return []
    }
    if (pruned.pruned.length === 0) return []
    try {
      await (this.deps.writePatch ?? writePatchAtomic)(this.facts.patchPath, pruned.text, text)
      return pruned.pruned
    } catch (error) {
      job.error = `plugin-manager: 失效行覆盖清理写回失败：${error instanceof Error ? error.message : String(error)}（备份路径为 ${this.facts.patchPath}.bak-plugin-manager，下次启动前请手动检查 ${this.facts.patchPath}）`
      return undefined
    }
  }

  // A conflicting new dependency is rolled back through the official remove path so its bundle selection is dropped too.
  private async rollbackInstall(job: GatewayJob, name: string, reason: string, conflicts: LayerChange[]): Promise<void> {
    let rolledBack = false
    let tail = ''
    const binary = this.binary()
    if (binary !== null) {
      const removal = await this.runCli(binary, ['plugin', '--profile', this.facts.profileName, 'remove', name], REMOVE_TIMEOUT_MS)
      rolledBack = removal.code === 0 && !Object.hasOwn((await this.capture()).dependencies, name)
      tail = removal.output.trim()
    }
    job.error = rolledBack
      ? `plugin-manager: ${reason}，已自动回滚 ${name}`
      : `plugin-manager: ${reason}；自动回滚失败，请手动执行 dsh plugin --profile ${this.facts.profileName} remove ${name}${tail === '' ? '' : `：\n${tail}`}`
    if (rolledBack) conflicts.push({ id: name, from: 'enabled', to: 'uninstalled' })
    job.conflicts = conflicts.map(controlChange)
  }

  // Static resolution cannot prove import-time success, but it catches insert names absent from every reachable node_modules.
  private async unresolvableInsertNames(name: string): Promise<string[]> {
    const moduleDir = join(this.facts.profileDir, 'node_modules', ...name.split('/'))
    let text: string
    try {
      text = await readFile(join(moduleDir, 'cordis.patch.yml'), 'utf8')
    } catch {
      return []
    }
    const missing: string[] = []
    for (const row of insertRowsOf(text)) {
      const target = row.name
      if (target === undefined || target === '') continue
      if (target === name) continue
      if (target.startsWith('@deepseek-ai/')) continue
      if (existsSync(join(this.facts.profileDir, 'node_modules', ...target.split('/')))) continue
      if (existsSync(join(moduleDir, 'node_modules', ...target.split('/')))) continue
      missing.push(target)
    }
    return missing
  }

  private newDependency(before: CapturedState, after: CapturedState, spec: string): string | undefined {
    const added = Object.keys(after.dependencies).filter(name => !Object.hasOwn(before.dependencies, name))
    const separator = spec.indexOf('@', 1)
    const name = separator < 0 ? spec : spec.slice(0, separator)
    if (isValidNpmPackageName(name)) return added.includes(name) ? name : undefined
    if (added.length > 1) throw new Error('plugin-manager: multiple new dependencies; cannot identify the installed package')
    return added[0]
  }

  // A bundle-declaring dependency is mounted only through dsh.profile.bundles; missing selection is a half mount.
  private async bundleSelectionMissing(
    name: string,
    bundles: readonly string[],
    required = true,
  ): Promise<boolean> {
    if (!required || bundles.includes(name)) return false
    return declaresBundle(this.facts, name)
  }

  // Re-running add cannot reconcile an existing dependency, so repair requires approval, remove and add.
  private halfMountError(name: string, lead: string, tolerated: TolerableExit | undefined): string {
    const reason = `${lead}${name} 未进入 dsh.profile.bundles（半挂载：该组合不会挂载它）。请先在 ${join(this.facts.profileDir, 'pnpm-workspace.yaml')} 的 allowBuilds 里把要批准的包键写成 \`<包名>: true\` 的映射形式（写成列表会被 pnpm 改写成占位条目），再 dsh plugin --profile ${this.facts.profileName} remove ${name} 后重新 add`
    return tolerated === undefined
      ? `plugin-manager: ${reason}`
      : `plugin-manager: ${reason}：\n${tolerated.output}`
  }

  private async detectDuplicateClaims(name: string, claimed: string[], after: CapturedState) {
    const taken = new Set(declaredRowIds(after.patchText, this.facts.patchPath))
    let unreadable: unknown
    for (const dep of Object.keys(after.dependencies)) {
      if (dep === name) continue
      try {
        for (const id of await claimedEntryIdsOf(this.facts, dep)) taken.add(id)
      } catch (error) {
        // A damaged neighbor cannot rule out a conflict with another, readable owner.
        unreadable ??= error
      }
    }
    return { ids: overlappingIds(claimed, taken), unreadable }
  }

  // Boot preflight composes without binding a port; implicate the new plugin before rolling it back.
  private async verifyBoot(
    job: GatewayJob,
    conflicts: LayerChange[],
    installed?: { name: string; claimed: string[] },
  ): Promise<{ dump: string; trimmed: boolean } | undefined> {
    const binary = this.binary()
    if (binary === null) return undefined
    const { code, output: dump, trimmed } = await this.dumpProfile(binary)
    if (code === 0) return { dump, trimmed }
    const tail = dump.trim()
    if (installed === undefined) {
      job.error = tail === '' ? 'plugin-manager: boot preflight failed' : tail
      return undefined
    }
    const { name, claimed } = installed
    const implicated = tail.includes(name) || claimed.some(id => tail.includes(id))
    if (implicated) {
      // Roll back the new owner instead of disabling shared rows, which cannot cover every failure shape.
      await this.rollbackInstall(job, name, `启动预检失败${tail === '' ? '' : `：\n${tail}`}`, conflicts)
    } else {
      job.error = tail === ''
        ? 'plugin-manager: 启动预检失败（与本次安装无关）'
        : `plugin-manager: 启动预检失败（与本次安装无关）：\n${tail}`
    }
    return undefined
  }
}
