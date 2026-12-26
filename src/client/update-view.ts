import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PluginUpdateItem } from '../core/protocol.ts'
import { displayMinimumVersion } from '../core/version.ts'

type Translate = PropsLocale<'settings.pluginManager'>['t']

export function messageOf(error: unknown): string {
  if (error instanceof AggregateError) {
    const details = error.errors.map(messageOf).join('; ')
    return details === '' ? error.message : `${error.message}: ${details}`
  }
  return error instanceof Error ? error.message : String(error)
}

export function useUpdateAction(enabled: boolean, onInterrupt: () => void) {
  const [busy, setBusy] = useState<'check' | 'update'>()
  const [error, setError] = useState<string>()
  // A synchronous guard prevents same-frame double activation.
  const busyRef = useRef<AbortController | null>(null)
  const interrupt = useEffectEvent(onInterrupt)

  // Activity disconnects layout effects while preserving the toolbar's completed state.
  useLayoutEffect(() => () => {
    if (!busyRef.current) return
    busyRef.current.abort()
    busyRef.current = null
    setBusy(undefined)
    interrupt()
  }, [enabled])

  async function run<T>(kind: 'check' | 'update', request: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) {
    if (!enabled || busyRef.current) return
    const controller = new AbortController()
    busyRef.current = controller
    setBusy(kind)
    setError(undefined)
    try {
      const result = await request(controller.signal)
      if (!controller.signal.aborted) accept(result)
    } catch (reason) {
      if (!controller.signal.aborted) setError(messageOf(reason))
    } finally {
      if (busyRef.current === controller) {
        busyRef.current = null
        setBusy(undefined)
      }
    }
  }

  return { busy, busyRef, error, run }
}

// Only a blocked row with hostVersion was compared; an absent hostVersion means unverified.
export type DshGate = 'open' | 'below-minimum' | 'unverified'

export function dshGateOf(item: Pick<PluginUpdateItem, 'compatible' | 'hostVersion'> | undefined): DshGate {
  if (item?.compatible !== false) return 'open'
  return item.hostVersion === undefined ? 'unverified' : 'below-minimum'
}

// An unverified requirement must not be described as a host-version shortfall.
export function compatibilityText(item: PluginUpdateItem, gate: DshGate, t: Translate): string {
  if (item.requiresDsh === undefined) return t('updateUnverifiedDshUnknownRange')
  const min = displayMinimumVersion(item.requiresDsh)
  if (min === item.requiresDsh.trim()) {
    return t(gate === 'open' ? 'updateRange' : gate === 'unverified' ? 'updateUnverifiedRange' : 'updateBlockedRange', { range: min })
  }
  return t(gate === 'open' ? 'updateRequiresDsh' : gate === 'unverified' ? 'updateUnverifiedDsh' : 'updateBlockedDsh', { min })
}

export function migrationText(item: PluginUpdateItem, t: Translate): string | undefined {
  if (item.kind !== 'migrate' || !item.target || !item.targetVersion) return undefined
  return t('updateMigration', { source: item.id, target: item.target, version: item.targetVersion })
}
