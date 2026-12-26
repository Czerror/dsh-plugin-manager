/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { subscribeBodyMutations } from '../src/client/body-mutations.ts'
import { BUILTIN_GROUP_MOUNT_SELECTOR, mountBuiltinPluginGroup } from '../src/client/builtin-plugins-mount.tsx'

const panel = '<section data-plugin-panel><div><section data-plugin-group="bundles"></section></div></section>'

function context(label: string) {
  const listeners = new Set<() => void>()
  const list = vi.fn(async () => ({ ok: true, value: { entries: [], managementAvailable: true } }))
  const remote = { version: 0, inventory: { list }, manager: null }
  const props = vi.fn(() => ({ remote, t: () => label, resolveText: () => '' }))
  return {
    list, props, listeners,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('plugin panel ownership', () => {
  it('only reads and subscribes on the list page, even across overlapping mounts', async () => {
    const first = context('First')
    const next = context('Next')
    const dispose = mountBuiltinPluginGroup(first)
    const stop = mountBuiltinPluginGroup(next)
    try {
      expect(first.props).not.toHaveBeenCalled()
      expect(first.listeners.size).toBe(0)
      document.body.innerHTML = panel
      await vi.waitFor(() => { expect(first.list).toHaveBeenCalledTimes(1) })
      expect(document.querySelectorAll(BUILTIN_GROUP_MOUNT_SELECTOR)).toHaveLength(1)
      const seat = document.querySelector('[data-plugin-panel]')!.firstElementChild!
      seat.after(document.createElement('aside'))
      await vi.waitFor(() => { expect(seat.nextElementSibling?.matches(BUILTIN_GROUP_MOUNT_SELECTOR)).toBe(true) })
      expect(first.props).toHaveBeenCalledTimes(1)
      expect(next.props).not.toHaveBeenCalled()
      expect(next.listeners.size).toBe(0)
      const [stale] = first.listeners
      document.body.replaceChildren()
      await vi.waitFor(() => { expect(first.listeners.size).toBe(0) })
      stale()
      expect(first.props).toHaveBeenCalledTimes(1)
      expect(first.list).toHaveBeenCalledTimes(1)
      document.body.innerHTML = panel
      await vi.waitFor(() => { expect(first.list).toHaveBeenCalledTimes(2) })
      dispose()
      await vi.waitFor(() => { expect(document.body.textContent).toContain('Next') })
      expect(next.list).toHaveBeenCalledTimes(1)
      expect(first.listeners.size).toBe(0)
      expect(next.listeners.size).toBe(1)
    } finally {
      dispose()
      stop()
    }
    expect(next.listeners.size).toBe(0)
    expect(document.querySelector(BUILTIN_GROUP_MOUNT_SELECTOR)).toBeNull()
    expect(Reflect.has(globalThis, Symbol.for('dsh-web.body-mutation-hub'))).toBe(false)
  })

  it('hands off a sibling mount when the bundles group is a direct child of the page', async () => {
    document.body.innerHTML = '<section data-plugin-panel><section data-plugin-group="bundles"></section></section>'
    const first = mountBuiltinPluginGroup(context('First'))
    const next = context('Next')
    const stop = mountBuiltinPluginGroup(next)
    try {
      await vi.waitFor(() => { expect(document.body.textContent).toContain('First') })
      first()
      await vi.waitFor(() => { expect(next.list).toHaveBeenCalledTimes(1) })
    } finally {
      first()
      stop()
    }
  })

  it('skips unrelated body changes while still delivering records to other subscribers', async () => {
    const records = vi.fn<(batch: MutationRecord[]) => void>()
    const unsubscribe = subscribeBodyMutations(records)
    const stop = mountBuiltinPluginGroup(context('Idle'))
    try {
      const query = vi.spyOn(document, 'querySelector')
      const aside = document.createElement('aside')
      document.body.append(aside)
      await vi.waitFor(() => { expect(records).toHaveBeenCalledTimes(1) })
      expect(records.mock.calls[0][0][0].addedNodes[0]).toBe(aside)
      expect(query).not.toHaveBeenCalledWith('[data-plugin-panel]')
    } finally {
      unsubscribe()
      stop()
    }
  })

  it('rolls back the container and observer on a failed subscription', () => {
    document.body.innerHTML = panel
    expect(() => mountBuiltinPluginGroup({
      ...context('Failed'),
      subscribe() { throw new Error('inactive context') },
    })).toThrow('inactive context')
    expect(document.querySelector(BUILTIN_GROUP_MOUNT_SELECTOR)).toBeNull()
    expect(Reflect.has(globalThis, Symbol.for('dsh-web.body-mutation-hub'))).toBe(false)
  })
})
