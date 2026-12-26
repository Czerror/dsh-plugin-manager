import { readProfileManifest, reorderProfileBundle } from './profile.ts'

// The official in-process manager is an optional host service observed by contract, not imported.
export interface NativePluginManager {
  installBundle(spec: string, options?: { enabled?: boolean; requestId?: string }): Promise<unknown>
  updateBundle?(name: string, version: string, options?: { requestId?: string }): Promise<unknown>
  removeBundle(name: string): Promise<unknown>
  setBundleEnabled?(name: string, enabled: boolean): Promise<unknown>
}

// The official manager folds failures into resolved verdicts, so callers must inspect application and error.
export interface NativeManagerOutcome {
  application?: string
  changed?: boolean
  error?: {
    code?: string
    diagnostic?: string
    incompatible?: readonly { name?: string; version?: string; runtimeVersion?: string }[]
  }
}

export function nativeManagerFailure(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined
  const verdict = outcome as NativeManagerOutcome
  if (verdict.application === 'cancelled') return '本次操作已取消（profile 未改动）'
  if (verdict.application !== 'failed') return undefined
  const failure = verdict.error
  const diagnostic = typeof failure?.diagnostic === 'string' ? failure.diagnostic.trim() : ''
  if (diagnostic !== '') return diagnostic
  const incompatible = failure?.incompatible
  if (Array.isArray(incompatible) && incompatible.length > 0) {
    return incompatible
      .map(item => `${item.name ?? '未知包'}@${item.version ?? '未知版本'} 与 dsh ${item.runtimeVersion ?? '当前版本'} 不兼容`)
      .join('；')
  }
  const code = failure?.code
  return typeof code === 'string' && code !== '' ? `官方插件管理器拒绝执行（${code}）` : '官方插件管理器报告失败'
}

export function nativeManagerRefusalCode(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined
  const verdict = outcome as NativeManagerOutcome
  if (verdict.application !== 'failed') return undefined
  const code = verdict.error?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

// restart-required means the profile moved while this process still serves the old state.
export function nativeManagerRestartRequired(outcome: unknown): boolean {
  if (typeof outcome !== 'object' || outcome === null) return false
  const verdict = outcome as NativeManagerOutcome
  return verdict.application === 'restart-required'
}

export interface NativeUpdateOutcome {
  from?: string
  to?: string
  step?: 'check' | 'remove' | 'install'
  result?: unknown
  restore?: unknown
}

const NATIVE_UPDATE_STEP_LABELS: Record<string, string> = {
  check: '检查新版本时被拒',
  remove: '移除已安装版本时被拒',
  install: '安装新版本时失败',
}

export function nativeUpdateFailure(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined
  const value = outcome as NativeUpdateOutcome
  const failure = nativeManagerFailure(value.result)
  if (failure === undefined) return undefined
  const label = NATIVE_UPDATE_STEP_LABELS[value.step ?? ''] ?? '更新未完成'
  return `${label}（${failure}）`
}

export function nativeUpdateRefusalCode(outcome: unknown): string | undefined {
  if (typeof outcome !== 'object' || outcome === null) return undefined
  return nativeManagerRefusalCode((outcome as NativeUpdateOutcome).result)
}

export function nativeUpdateRestartRequired(outcome: unknown): boolean {
  if (typeof outcome !== 'object' || outcome === null) return false
  return nativeManagerRestartRequired((outcome as NativeUpdateOutcome).result)
}

export function nativeUpdateRestoreNote(outcome: unknown): string {
  if (typeof outcome !== 'object' || outcome === null) return ''
  const value = outcome as NativeUpdateOutcome
  if (value.restore === undefined) return ''
  const from = typeof value.from === 'string' && value.from !== '' ? value.from : '更新前的版本'
  const failure = nativeManagerFailure(value.restore)
  return failure === undefined
    ? `；已装回 ${from}`
    : `；装回 ${from} 也失败：${failure}，请手动重新安装`
}

// The official guard checks after reload, so retry bundle-in-use exactly once and never loop.
export async function applyNativeUpdate(
  updateBundle: NonNullable<NativePluginManager['updateBundle']>,
  targetId: string,
  targetVersion: string,
  requestId: string,
): Promise<{ outcome: unknown, remedy: string }> {
  const first = await updateBundle(targetId, targetVersion, { requestId })
  if (nativeUpdateRefusalCode(first) !== 'bundle-in-use') return { outcome: first, remedy: '' }
  const second = await updateBundle(targetId, targetVersion, { requestId })
  if (nativeUpdateRefusalCode(second) !== 'bundle-in-use') return { outcome: second, remedy: '' }
  return {
    outcome: second,
    remedy: '；该插件仍由当前 DSH 进程加载，重启 DSH 后再执行本次更新即可',
  }
}

// Bundle order controls patch inheritance; restore the replaced bundle's original layer index.
export async function restoreBundleIndex(path: string, name: string, index: number): Promise<void> {
  if (index < 0) return
  try {
    const manifest = await readProfileManifest(path)
    if (!Object.hasOwn(manifest.dependencies, name)) return
    if (manifest.bundles.indexOf(name) === index) return
    await reorderProfileBundle(path, name, index)
  } catch (error) {
    // The update landed, so an uncorrectable layer order is a warning rather than a failed update.
    console.warn(`[plugin-manager] 未能恢复 ${name} 的 bundle 顺序：${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function restoreBundleSelection(path: string, native: NativePluginManager, name: string): Promise<string> {
  try {
    const manifest = await readProfileManifest(path)
    if (!Object.hasOwn(manifest.dependencies, name) || manifest.bundles.includes(name)) return ''
    if (native.setBundleEnabled === undefined) return `；请手动恢复 ${name} 的启用状态`
    const refusal = nativeManagerFailure(await native.setBundleEnabled(name, true))
    if (refusal !== undefined) return `；恢复 ${name} 的启用状态失败：${refusal}`
    if ((await readProfileManifest(path)).bundles.includes(name)) return ''
    return `；未能恢复 ${name} 的启用状态，请手动检查`
  } catch (error) {
    return `；恢复 ${name} 的启用状态失败：${error instanceof Error ? error.message : String(error)}`
  }
}
