import { describe, expect, it, vi } from 'vitest'
import { mountOnce } from '../src/mount-once.ts'

function fiber() {
  const disposers: Array<() => void> = []
  return {
    effect: vi.fn((setup: () => () => void) => { disposers.push(setup()) }),
    dispose: () => { for (const dispose of disposers.splice(0).reverse()) dispose() },
  }
}

describe('overlapping reloads', () => {
  it('hands off after teardown and skips cancelled fibers without registering effects again', async () => {
    const active = fiber()
    const cancelled = fiber()
    const next = fiber()
    const last = fiber()
    const applied = vi.fn((_ctx: ReturnType<typeof fiber>) => {})
    const apply = mountOnce('test:handover', applied)
    apply(active)
    apply(cancelled)
    apply(next)
    apply(last)
    active.dispose()
    expect(applied).toHaveBeenCalledTimes(1)
    cancelled.dispose()
    await Promise.resolve()
    expect(applied.mock.calls.map(([ctx]) => ctx)).toEqual([active, next])
    next.dispose()
    await Promise.resolve()
    last.dispose()
    expect(applied.mock.calls.map(([ctx]) => ctx)).toEqual([active, next, last])
    expect(last.effect).toHaveBeenCalledTimes(1)
  })

  it('reports a failed deferred apply and continues with the next live fiber', async () => {
    const active = fiber()
    const failed = fiber()
    const next = fiber()
    const error = new Error('duplicate route')
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    const applied = vi.fn((ctx: ReturnType<typeof fiber>) => {
      if (ctx === failed) throw error
    })
    const apply = mountOnce('test:recovery', applied)
    try {
      apply(active)
      apply(failed)
      apply(next)
      active.dispose()
      await Promise.resolve()
      expect(report).toHaveBeenCalledWith(expect.any(String), error)
      expect(applied.mock.calls[2][0]).toBe(next)
    } finally {
      failed.dispose()
      next.dispose()
      report.mockRestore()
    }
  })

  it('never replays a fiber whose effect registration failed', async () => {
    const active = fiber()
    const failed = fiber()
    const next = fiber()
    failed.effect.mockImplementationOnce(() => { throw new Error('inactive context') })
    const applied = vi.fn((_ctx: ReturnType<typeof fiber>) => {})
    const apply = mountOnce('test:failed', applied)
    apply(active)
    expect(() => apply(failed)).toThrow('inactive context')
    apply(next)
    active.dispose()
    await Promise.resolve()
    failed.dispose()
    next.dispose()
    expect(applied.mock.calls.map(([ctx]) => ctx)).toEqual([active, next])
  })
})
