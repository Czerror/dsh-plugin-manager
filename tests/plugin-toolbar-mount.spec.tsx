/** @vitest-environment jsdom */


import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountPluginListToolbar, TOOLBAR_MOUNT_SELECTOR, toolbarSeat, type PluginToolbarMountOptions } from '../src/client/plugin-toolbar-mount.tsx'
import { en, type PluginManagerKey } from '../src/client/locales.ts'
import type { PluginListToolbarProps } from '../src/client/PluginListToolbar.tsx'

afterEach(() => { document.body.innerHTML = '' })

const t: PluginListToolbarProps['t'] = (key, params) => {
  const text = (en as Record<string, string>)[key as PluginManagerKey] ?? String(key)
  if (params === undefined) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => String(params[name] ?? match))
}

function pluginPage(): { page: HTMLElement; group: HTMLElement; head: HTMLElement } {
  const page = document.createElement('section')
  page.setAttribute('data-plugin-panel', '')
  const group = document.createElement('section')
  group.setAttribute('data-plugin-group', 'bundles')
  const head = document.createElement('div')
  head.className = 'Page_module_groupHead-hash'
  const title = document.createElement('h3')
  title.textContent = 'Installed'
  const count = document.createElement('span')
  count.textContent = '7'
  head.append(title, count)
  const list = document.createElement('ul')
  group.append(head, list)
  page.append(group)
  document.body.append(page)
  return { page, group, head }
}

const updateAll: PluginListToolbarProps['updateAll'] = async ids => ({
  applied: ids.map(id => ({ id, phase: 'done', landed: '1.0.0' }) as const),
  failed: [],
})

function options(extra: Partial<PluginToolbarMountOptions> = {}): PluginToolbarMountOptions {
  return {
    props: () => ({
      isLoopback: true,
      checkUpdates: async () => [],
      updateAll,
      t,
    }),
    ...extra,
  }
}

async function mountedToolbar(): Promise<Element | null> {
  await vi.waitFor(() => {
    expect(document.querySelector('[data-update-toolbar]')?.getAttribute('data-dsh-plugin')).toBe('plugin-manager')
  })
  return document.querySelector('[data-update-toolbar]')
}

describe('toolbar placement', () => {
  it('keeps update actions before Refresh and Add across workspace redraws and navigation', async () => {
    const page = document.createElement('section')
    page.setAttribute('data-plugin-panel', '')
    const actions = document.createElement('div')
    actions.setAttribute('data-plugin-toolbar', '')
    actions.innerHTML = '<button>Refresh</button><button>Add plugin</button>'
    page.append(actions)
    document.body.append(page)
    const dispose = mountPluginListToolbar(options())
    try {
      const toolbar = await mountedToolbar()
      expect(actions.firstElementChild?.matches(TOOLBAR_MOUNT_SELECTOR)).toBe(true)
      expect(toolbar?.querySelector('[data-update-restart]')?.textContent).toBe(en.restartNow)
      toolbar?.querySelector<HTMLButtonElement>('[data-update-check]')?.click()
      await vi.waitFor(() => { expect(actions.querySelector('[data-update-panel]')?.textContent).toContain(en.noUpdates) })
      expect(toolbar?.querySelector('[data-update-check]')?.nextElementSibling?.matches('[data-update-restart]')).toBe(true)
      toolbar?.querySelector<HTMLButtonElement>('[data-update-panel] button')?.click()
      await vi.waitFor(() => { expect(toolbar?.children).toHaveLength(2) })
      expect(toolbar?.querySelector('[data-update-summary]')).toBeNull()

      actions.prepend(document.createElement('span'))
      await vi.waitFor(() => { expect(actions.firstElementChild?.contains(toolbar)).toBe(true) })
      page.remove()
      await vi.waitFor(() => { expect(actions.querySelector(TOOLBAR_MOUNT_SELECTOR)).toBeNull() })
      const rebuilt = actions.cloneNode(true)
      page.replaceChildren(rebuilt)
      document.body.append(page)
      await vi.waitFor(() => { expect(rebuilt.firstChild?.contains(toolbar)).toBe(true) })
      expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(1)
      const native = page.querySelectorAll('[data-plugin-toolbar] > button')
      expect(Array.from(native, button => button.textContent)).toEqual(['Refresh', 'Add plugin'])
    } finally {
      dispose()
    }
    expect(page.querySelector(TOOLBAR_MOUNT_SELECTOR)).toBeNull()
  })

  it('shows only one set of actions when both mounts precede opening Plugins', async () => {
    const first = mountPluginListToolbar(options())
    const second = mountPluginListToolbar(options())
    try {
      document.body.innerHTML = '<section data-plugin-panel><div data-plugin-toolbar></div></section>'
      await mountedToolbar()
      expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(1)
      expect(document.querySelectorAll('[data-update-check]')).toHaveLength(1)
    } finally {
      first()
      second()
    }
  })

  it('hands a visible toolbar to the next live context without automatic update checks', async () => {
    const { page } = pluginPage()
    const off = vi.spyOn(window, 'removeEventListener')
    const checkUpdates = vi.fn(async () => [])
    const props = vi.fn(() => ({ ...options().props(), checkUpdates, t: () => 'Second' }))
    const first = mountPluginListToolbar(options())
    const second = mountPluginListToolbar({ props })
    try {
      await mountedToolbar()
      expect(props).not.toHaveBeenCalled()
      first()
      await vi.waitFor(() => { expect(document.querySelector('[data-update-check]')?.textContent).toBe('Second') })
      expect(checkUpdates).not.toHaveBeenCalled()
      document.querySelector<HTMLButtonElement>('[data-update-check]')?.click()
      await vi.waitFor(() => { expect(document.querySelector('[data-update-panel]')).not.toBeNull() })
      page.remove()
      await vi.waitFor(() => { expect(off).toHaveBeenCalledWith('keydown', expect.any(Function)) })
      expect(checkUpdates).toHaveBeenCalledTimes(1)
    } finally {
      first()
      second()
      off.mockRestore()
    }
  })

  it('user finds the toolbar in the Installed heading', async () => {
    // Given the official Plugins page list view
    const { head } = pluginPage()

    // When the toolbar mounts
    const dispose = mountPluginListToolbar(options())

    // Then its container is a child of that heading, rendering the toolbar
    const container = document.querySelector(TOOLBAR_MOUNT_SELECTOR)
    expect(container?.parentElement).toBe(head)
    const toolbar = await mountedToolbar()
    expect(toolbar?.getAttribute('data-dsh-part')).toBe('update-toolbar')
    dispose()
  })

  it('user keeps exactly one toolbar when the mount runs twice', async () => {
    // Given one mounted toolbar
    pluginPage()
    const first = mountPluginListToolbar(options())
    await mountedToolbar()

    // When a duplicate apply mounts again
    const second = mountPluginListToolbar(options())

    // Then the second mount is an inert no-op, and its own disposal leaves the first
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(1)
    second()
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(1)
    first()
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(0)
  })

  it('user sees no toolbar while the page is off the list view', () => {
    // Given a Plugins page showing a detail view (no Installed group)
    const page = document.createElement('section')
    page.setAttribute('data-plugin-panel', '')
    document.body.append(page)

    // When the toolbar is mounted and the seat is resolved
    const dispose = mountPluginListToolbar(options())

    // Then nothing is left behind on the page
    expect(toolbarSeat()).toBeUndefined()
    expect(document.querySelector(TOOLBAR_MOUNT_SELECTOR)).toBeNull()
    dispose()
  })

  it('user keeps the toolbar when the page rebuilds the heading', async () => {
    // Given a mounted toolbar
    const { page, group } = pluginPage()
    const dispose = mountPluginListToolbar(options())
    await mountedToolbar()
    const container = document.querySelector(TOOLBAR_MOUNT_SELECTOR)

    // When the page re-renders the group head from scratch
    const rebuilt = document.createElement('div')
    rebuilt.className = 'Page_module_groupHead-hash'
    rebuilt.append(document.createElement('h3'), document.createElement('span'))
    group.replaceChild(rebuilt, group.firstElementChild as HTMLElement)
    page.append(document.createElement('div'))

    // Then the container re-seats into the new heading
    await vi.waitFor(() => { expect(container?.parentElement).toBe(rebuilt) })
    dispose()
  })

  it('user loses the toolbar once the plugin unmounts it', async () => {
    // Given a mounted toolbar
    pluginPage()
    const dispose = mountPluginListToolbar(options())
    await mountedToolbar()

    // When the apply body disposes the mount
    dispose()

    // Then the container left the page
    expect(document.querySelectorAll(TOOLBAR_MOUNT_SELECTOR)).toHaveLength(0)
  })

  it('user sees the mounted toolbar follow a language switch', async () => {
    // Given a mount subscribed to locale changes
    pluginPage()
    const listeners = new Set<() => void>()
    let label = 'Check for updates'
    const dispose = mountPluginListToolbar({
      props: () => ({
        isLoopback: true,
        checkUpdates: async () => [],
        updateAll,
        t: () => label,
      }),
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    })
    await vi.waitFor(() => {
      expect(document.querySelector('[data-update-toolbar]')?.textContent).toContain('Check for updates')
    })

    // When the active language moves
    label = 'Проверить обновления'
    for (const listener of [...listeners]) listener()

    // Then the mounted copy follows it
    await vi.waitFor(() => {
      expect(document.querySelector('[data-update-toolbar]')?.textContent).toContain('Проверить обновления')
    })
    dispose()
  })
})
