import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { bridgeRemoteNamespaces } from '../src/client/native-faces.ts'

function mount() {
  const manager = { listBundles: vi.fn() }
  const disposers: (() => void)[] = []
  let notify = () => {}
  const ctx = {
    inject: (_names: string[], inject: (inner: unknown) => void) => inject({
      get(name: string) {
        if (name === 'remote.pluginManager') return manager
        if (name === 'remote') return { $on: (_event: string, cb: () => void) => { notify = cb; return () => { notify = () => {} } } }
        return null
      },
      effect(register: () => () => void) { disposers.push(register()) },
    }),
  }
  const faces = bridgeRemoteNamespaces(ctx as unknown as Context)
  return { manager, faces, notify: () => notify(), dispose: () => disposers.forEach(stop => stop()) }
}

describe('remote namespace lifetimes', () => {
  it('isolates overlapping applications and their subscriptions', () => {
    const first = mount()
    const second = mount()
    const listener = vi.fn()
    const stop = second.faces.subscribe(listener)
    expect(first.faces.snapshot().manager).toBe(first.manager)
    expect(second.faces.snapshot().manager).toBe(second.manager)
    first.notify()
    first.dispose()
    expect(listener).not.toHaveBeenCalled()
    expect(second.faces.snapshot().manager).toBe(second.manager)
    second.notify()
    expect(listener).toHaveBeenCalledTimes(1)
    stop()
    second.notify()
    expect(listener).toHaveBeenCalledTimes(1)
    second.dispose()
    expect(second.faces.snapshot().manager).toBeNull()
  })
})
