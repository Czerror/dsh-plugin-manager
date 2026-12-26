/// <reference types="vitest/jsdom" />
/** @vitest-environment jsdom */


import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import type { ComponentProps } from 'react'
import { PluginListToolbar } from '../src/client/PluginListToolbar.tsx'
import { mountPluginListToolbar } from '../src/client/plugin-toolbar-mount.tsx'
import { createPluginManagerFace } from '../src/client/transport.ts'
import { IGNORED_UPDATES_STORAGE_KEY, loadIgnoredUpdates, rememberIgnoredUpdate } from '../src/client/ignored-updates.ts'
import { en, zh, type PluginManagerKey } from '../src/client/locales.ts'
import type { PluginBatchUpdateResult, PluginUpdateItem, PluginUpdateOutcome } from '../src/core/protocol.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

it('keeps Chinese and English message parameters in sync', () => {
  for (const key of Object.keys(zh) as PluginManagerKey[]) {
    expect(en[key].match(/\{\w+\}/g)?.sort(), key).toEqual(zh[key].match(/\{\w+\}/g)?.sort())
  }
})

const t: ComponentProps<typeof PluginListToolbar>['t'] = (key, params) => {
  const text = (en as Record<string, string>)[key as PluginManagerKey] ?? String(key)
  if (params === undefined) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => String(params[name] ?? match))
}

function applied(id: string, version: string, restartRequired = false): PluginUpdateOutcome {
  return { id, phase: 'done', targetVersion: version, landed: version, ...restartRequired ? { restartRequired: true } : {} }
}

function refused(id: string, error: string): PluginUpdateOutcome {
  return { id, phase: 'error', error }
}

function batch(appliedRows: PluginUpdateOutcome[], refusedRows: PluginUpdateOutcome[] = []): PluginBatchUpdateResult {
  return { applied: appliedRows, failed: refusedRows }
}

function face(overrides: Partial<ComponentProps<typeof PluginListToolbar>> = {}) {
  return {
    isLoopback: true,
    checkUpdates: vi.fn(async (): Promise<PluginUpdateItem[]> => []),
    updateAll: vi.fn(async (ids: string[]) => batch(ids.map(id => applied(id, '1.0.0')))),
    ...overrides,
  }
}

function renderToolbar(injected: ReturnType<typeof face>): HTMLElement {
  const { container } = render(
    <PluginListToolbar {...injected as unknown as ComponentProps<typeof PluginListToolbar>} t={t} />,
  )
  return container.querySelector('[data-update-toolbar]') as HTMLElement
}

function expectOnlyActions() {
  const toolbar = document.querySelector('[data-update-toolbar]')!
  expect([...toolbar.children].filter(el => !el.hasAttribute('data-update-panel'))).toEqual([
    toolbar.querySelector('[data-update-check]'), toolbar.querySelector('[data-update-restart]'),
  ])
  expect(toolbar.querySelector('[title]')).toBeNull()
}

function listedRows(): string[] {
  return [...document.querySelectorAll('[data-update-row]')].map(row => row.getAttribute('data-update-row') ?? '')
}

const thirdParty: PluginUpdateItem = { id: 'dsh-usage', current: '0.9.1', latest: '0.9.2' }
const official: PluginUpdateItem = { id: '@deepseek-ai/dsh-client-ui-chat', current: '0.2.0', latest: '0.3.0' }

describe('update toolbar gating', () => {
  it('user on a remote browser gets no usable action', () => {
    // Given a browser without loopback authority
    const toolbar = renderToolbar(face({ isLoopback: false }))

    // When the toolbar renders
    const check = screen.getByRole('button', { name: t('checkUpdates') }) as HTMLButtonElement

    // Then the only control is the disabled check button, explained in place
    expect(toolbar.getAttribute('data-state')).toBe('local-only')
    expect(check.disabled).toBe(true)
    expect(check.getAttribute('aria-description')).toBe(t('localOnlyBody'))
    expect(check.hasAttribute('title')).toBe(false)
    expect(screen.queryByRole('button', { name: t('restartNow') })).toBeNull()
  })
})

describe('navigation while an operation is active', () => {
  it('stops a running gateway batch when the panel leaves and reuses the toolbar without replay', async () => {
    const page = document.createElement('section')
    page.setAttribute('data-plugin-panel', '')
    page.innerHTML = '<div data-plugin-toolbar></div>'
    document.body.append(page)
    const lifetime = new AbortController()
    let poll: AbortSignal | null | undefined
    const request = vi.fn(async (path: string, options: RequestInit) => {
      if (path.endsWith('/mode')) return Response.json({ official: false })
      if (path.endsWith('/check-updates')) return Response.json({ updates: [thirdParty] })
      if (path.endsWith('/updates')) return Response.json({ jobId: 'active' })
      if (path.endsWith('/status?job=active')) {
        poll = options.signal
        return Response.json({ job: { phase: 'running', current: thirdParty.id } })
      }
      throw new Error(`Unexpected request: ${path}`)
    })
    vi.stubGlobal('fetch', request)
    const ctx = { get: () => ({ isLoopback: true }) } as unknown as Parameters<typeof createPluginManagerFace>[0]
    const manager = createPluginManagerFace(ctx, lifetime.signal)
    const dispose = mountPluginListToolbar({ props: () => ({ ...manager, t }) })
    try {
      const check = await screen.findByRole('button', { name: t('checkUpdates') })
      fireEvent.click(check)
      fireEvent.click(await screen.findByRole('button', { name: t('updateAll', { count: '1' }) }))
      await screen.findByText(t('updatingAll', { name: thirdParty.id, index: '1', total: '1' }))
      page.remove()
      await waitFor(() => { expect(poll?.aborted).toBe(true) })
      await waitFor(async () => { expect((await manager.status()).kind).toBe('idle') })
      document.body.append(page)
      expect(await screen.findByRole('button', { name: t('checkUpdates') })).toBe(check)
      expect(check.hasAttribute('disabled')).toBe(false)
      expect(document.querySelector('[data-update-panel]')).toBeNull()
      expect(document.querySelector('[data-update-all]')).toBeNull()
      expect(request.mock.calls.map(([path]) => path)).toEqual([
        'api/plugin-manager/mode', 'api/plugin-manager/check-updates',
        'api/plugin-manager/updates', 'api/plugin-manager/status?job=active',
      ])
    } finally {
      dispose()
      lifetime.abort()
      page.remove()
      vi.unstubAllGlobals()
    }
  })

  it('ignores late results and cleanup after a new visible check starts', async () => {
    let late!: (items: PluginUpdateItem[]) => void
    let current!: (items: PluginUpdateItem[]) => void
    const checkUpdates = vi.fn(() => new Promise<PluginUpdateItem[]>(resolve => { current = resolve }))
      .mockImplementationOnce(() => new Promise<PluginUpdateItem[]>(resolve => { late = resolve }))
    const toolbar = (mode: 'visible' | 'hidden') => (
      <React.Activity mode={mode}><PluginListToolbar {...face({ checkUpdates })} t={t} /></React.Activity>
    )
    const { rerender } = render(toolbar('visible'))
    const check = screen.getByRole('button', { name: t('checkUpdates') })
    fireEvent.click(check)
    rerender(toolbar('hidden'))
    rerender(toolbar('visible'))
    fireEvent.click(check)
    expect(checkUpdates).toHaveBeenCalledTimes(2)
    await act(async () => { late([thirdParty]) })
    expect(check.hasAttribute('disabled')).toBe(true)
    expect(listedRows()).toEqual([])
    await act(async () => { current([]) })
    expect(screen.getByRole('status').textContent).toBe(t('noUpdates'))
  })
})

describe('checking every installed plugin', () => {
  it('keeps the third-party count and rows inside the host popup only', async () => {
    // Given an installed set with one third-party and one shipped package
    const injected = face({ checkUpdates: vi.fn(async () => [thirdParty, official]) })
    renderToolbar(injected)

    // When the user checks for updates
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))

    // Then only the flyout counts and lists the third-party update; the toolbar stays unchanged.
    const all = await screen.findByRole('button', { name: t('updateAll', { count: '1' }) })
    expect(all.closest('[data-update-panel]')?.getAttribute('data-menu-material')).toBe('translucent')
    expectOnlyActions()
    expect(listedRows()).toEqual(['dsh-usage'])
    expect(document.querySelector('[data-update-row="dsh-usage"]')?.getAttribute('data-compatible')).toBe('yes')
    fireEvent.pointerDown(document.body)
    expect(document.querySelector('[data-update-panel]')).toBeNull()
    expectOnlyActions()
  })

  it('uses the host tooltip for the reload hint without adding a toolbar child', () => {
    // jsdom has no layout engine; the real Tooltip still owns the portal and its lifecycle.
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    try {
      renderToolbar(face())
      const restart = screen.getByRole('button', { name: t('restartNow') })
      fireEvent.pointerEnter(restart, { pointerType: 'pen' })
      const tip = screen.getByRole('tooltip', { hidden: true })
      expect(tip.textContent).toBe(t('reloadHint'))
      expect(tip.parentElement).toBe(document.body)
      expectOnlyActions()
      fireEvent.pointerLeave(restart)
      expect(tip.isConnected).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('user is told when nothing needs updating', async () => {
    // Given every installed plugin is current
    renderToolbar(face({ checkUpdates: vi.fn(async () => [official]) }))

    // When the user checks for updates
    const check = screen.getByRole('button', { name: t('checkUpdates') })
    const restart = screen.getByRole('button', { name: t('restartNow') })
    fireEvent.click(check)

    // Then the result panel alone reports the latest version and no bulk action is offered
    expect((await screen.findByText(t('noUpdates'))).closest('[data-update-panel]')).not.toBeNull()
    expect(check.nextElementSibling).toBe(restart)
    expect(document.querySelector('[data-update-summary]')).toBeNull()
    expect(document.querySelector('[data-update-all]')).toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.activeElement).toBe(check)
    expect(document.querySelector('[data-update-panel]')).toBeNull()
    expect(Array.from(check.parentElement!.children)).toEqual([check, restart])
  })

  it('keeps the result closed if the user dismisses it during a new check', async () => {
    let finish!: (rows: PluginUpdateItem[]) => void
    const recheck = new Promise<PluginUpdateItem[]>(resolve => { finish = resolve })
    const checkUpdates = vi.fn(() => recheck).mockResolvedValueOnce([thirdParty])
    renderToolbar(face({ checkUpdates }))
    const check = screen.getByRole('button', { name: t('checkUpdates') })
    fireEvent.click(check)
    await screen.findByText(thirdParty.id)
    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    expectOnlyActions()

    fireEvent.click(check)
    expect(screen.getByRole('status').textContent).toBe(t('checking'))
    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    finish([])

    await waitFor(() => { expect(check.hasAttribute('disabled')).toBe(false) })
    expect(check.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('[data-update-summary]')).toBeNull()
    expect(screen.queryByRole('group', { name: t('updatesPanelTitle') })).toBeNull()
  })

  it('checks only on demand, keeps controls adjacent and does not reopen a dismissed failure', async () => {
    let reject!: (error: Error) => void
    const checkUpdates = vi.fn(() => new Promise<PluginUpdateItem[]>((_, fail) => { reject = fail }))
    renderToolbar(face({ checkUpdates }))
    const check = screen.getByRole('button', { name: t('checkUpdates') })
    const restart = screen.getByRole('button', { name: t('restartNow') })
    expect(checkUpdates).not.toHaveBeenCalled()
    fireEvent.click(check)
    fireEvent.click(check)
    expect(check.textContent).toBe(t('checkUpdates'))
    expect(check.nextElementSibling).toBe(restart)
    expect(screen.getByRole('status').textContent).toBe(t('checking'))
    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    reject(new Error('offline'))
    await waitFor(() => { expect(check.hasAttribute('disabled')).toBe(false) })
    expect(Array.from(check.parentElement!.children)).toEqual([check, restart])
    expect(checkUpdates).toHaveBeenCalledTimes(1)
  })

  it('shows the replacement package and exact DSH range before updating', async () => {
    const migration: PluginUpdateItem = {
      ...thirdParty, kind: 'migrate', target: 'new-package', targetVersion: '1.2.3', latest: '1.2.3',
      compatible: false, hostVersion: '3.0.0', requiresDsh: '^1.0.0 || ^2.0.0',
    }
    renderToolbar(face({ checkUpdates: async () => [migration] }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    await waitFor(() => { expect(listedRows()).toEqual([thirdParty.id]) })
    const row = document.querySelector('[data-update-row]')!.textContent
    expect(row).toContain('new-package@1.2.3')
    expect(row).toContain('^1.0.0 || ^2.0.0')
    expect(row).not.toContain('>= ^')
    expect(row).not.toContain('upgrade DSH')
  })

  it('shares ignore rules across roots, merges a later change and rechecks storage before submitting', async () => {
    const second = { ...thirdParty, id: 'b' }
    const last = { ...thirdParty, id: 'c' }
    const updateAll = vi.fn(async () => batch([]))
    renderToolbar(face({ checkUpdates: async () => [thirdParty, second, last], updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    await waitFor(() => { expect(listedRows()).toHaveLength(3) })
    act(() => { rememberIgnoredUpdate([], thirdParty) })
    await waitFor(() => { expect(listedRows()).toEqual(['b', 'c']) })
    fireEvent.click(document.querySelector('[data-update-ignore="b"]')!)
    expect(loadIgnoredUpdates().map(rule => rule.id)).toEqual([thirdParty.id, 'b'])
    localStorage.setItem(IGNORED_UPDATES_STORAGE_KEY, JSON.stringify([...loadIgnoredUpdates(), { id: last.id, version: last.latest }]))
    fireEvent.click(document.querySelector('[data-update-all]')!)
    expect(updateAll).not.toHaveBeenCalled()
    localStorage.clear()
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })) })
    await waitFor(() => { expect(listedRows()).toHaveLength(3) })
  })

  it('user sees the host reason when a check fails', async () => {
    // Given the host refuses the check
    renderToolbar(face({ checkUpdates: vi.fn(async () => { throw new Error('registry unreachable') }) }))

    // When the user checks for updates
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))

    // Then the failure text carries the reason
    await waitFor(() => {
      expect(document.querySelector('[data-update-error]')?.textContent).toContain('registry unreachable')
    })
    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    expect(screen.queryByRole('group', { name: t('updatesPanelTitle') })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: t('checkUpdates') }))
  })
})

describe('updating every third-party plugin', () => {
  it('retries a refused migration only on demand and retires the matching direct offer on success', async () => {
    const migration: PluginUpdateItem = {
      ...thirdParty, id: 'legacy', kind: 'migrate', target: thirdParty.id, targetVersion: thirdParty.latest,
    }
    const updateAll = vi.fn(async (_ids: string[]) => batch([applied(migration.id, migration.latest)]))
      .mockResolvedValueOnce(batch([], [refused(migration.id, 'retry later')]))
    renderToolbar(face({ checkUpdates: async () => [thirdParty, migration], updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    const button = await screen.findByRole('button', { name: t('updateAll', { count: '1' }) })
    fireEvent.click(button)
    await screen.findByText(t('updateFailedRow', { reason: 'retry later' }))
    expect(listedRows()).toContain(migration.id)
    expect(updateAll).toHaveBeenCalledTimes(1)
    fireEvent.click(button)
    await waitFor(() => { expect(listedRows()).toEqual([]) })
    expect(updateAll.mock.calls.map(([ids]) => ids)).toEqual([['legacy'], ['legacy']])
    expect(document.querySelector('[data-update-all]')).toBeNull()
  })

  it.each([
    { latest: '2.0.0', landed: thirdParty.latest, compatible: false },
    { latest: thirdParty.latest, landed: thirdParty.current, compatible: true },
  ])('keeps an uninstalled target release visible ($latest, landed $landed)', async ({ latest, landed, compatible }) => {
    const migration: PluginUpdateItem = {
      ...thirdParty, id: 'legacy', kind: 'migrate', target: thirdParty.id, targetVersion: thirdParty.latest,
    }
    renderToolbar(face({
      checkUpdates: async () => [migration, { ...thirdParty, latest, compatible }],
      updateAll: async () => batch([applied(migration.id, landed)]),
    }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    fireEvent.click(await screen.findByRole('button', { name: t('updateAll', { count: '1' }) }))
    await waitFor(() => { expect(listedRows()).toEqual([thirdParty.id]) })
    expect(document.querySelector('[data-update-row]')?.textContent).toContain(latest)
  })

  it('reports one-based batch progress in the panel without moving the restart button', async () => {
    let finish!: (result: PluginBatchUpdateResult) => void
    renderToolbar(face({
      checkUpdates: async () => [thirdParty],
      updateAll: (ids, onRow) => {
        onRow?.({ id: ids[0], index: 1, total: ids.length })
        return new Promise(resolve => { finish = resolve })
      },
    }))
    const check = screen.getByRole('button', { name: t('checkUpdates') })
    fireEvent.click(check)
    fireEvent.click(await screen.findByRole('button', { name: t('updateAll', { count: '1' }) }))
    fireEvent.pointerDown(document.body)
    const status = screen.getByRole('status')
    expect(status.closest('[data-update-panel]')).not.toBeNull()
    expect(status.textContent).toBe(t('updatingAll', { name: thirdParty.id, index: '1', total: '1' }))
    expect(check.nextElementSibling).toBe(document.querySelector('[data-update-restart]'))
    await act(async () => { finish(batch([applied(thirdParty.id, thirdParty.latest)])) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('returns focus to Check and checks once more without retrying a refused write', async () => {
    const updateAll = vi.fn(async () => batch([], [refused(thirdParty.id, 'incompatible version')]))
    const checkUpdates = vi.fn(async () => [thirdParty])
    renderToolbar(face({ checkUpdates, updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    fireEvent.click(await screen.findByRole('button', { name: t('updateAll', { count: '1' }) }))
    fireEvent.pointerDown(document.body)
    const failure = t('updateFailedRow', { reason: 'incompatible version' })
    await screen.findByText(failure)

    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    const check = screen.getByRole('button', { name: t('checkUpdates') })
    expect(document.activeElement).toBe(check)
    expect(check.getAttribute('aria-expanded')).toBe('false')
    expectOnlyActions()
    expect(screen.queryByText(failure)).toBeNull()
    fireEvent.click(check)
    await screen.findByText(thirdParty.id)
    expect(checkUpdates).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(failure)).toBeNull()
    expect(updateAll).toHaveBeenCalledTimes(1)
  })

  it('user applies every applicable row in one run', async () => {
    // Given two third-party updates and one shipped package
    const updateAll = vi.fn(async (ids: string[]) => batch(ids.map(id => applied(id, '1.1.0'))))
    const second: PluginUpdateItem = { id: 'dsh-weather', current: '1.0.0', latest: '1.1.0' }
    renderToolbar(face({ checkUpdates: vi.fn(async () => [thirdParty, second, official]), updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    await waitFor(() => { expect(document.querySelector('[data-update-all]')?.textContent).toBe(t('updateAll', { count: '2' })) })

    // When the user updates everything
    fireEvent.click(document.querySelector('[data-update-all]') as HTMLElement)

    // Then the batch was asked for exactly the third-party rows, in one call
    await waitFor(() => {
      expect(document.querySelector('[data-update-restart]')?.getAttribute('data-restart-pending')).toBe('2')
    })
    expect(updateAll.mock.calls).toHaveLength(1)
    expect(updateAll.mock.calls[0]?.[0]).toEqual(['dsh-usage', 'dsh-weather'])
    expect(listedRows()).toEqual([])
    expect(document.querySelector('[data-update-applied]')?.textContent).toBe(t('updateAllDone'))
    const buttons = screen.getAllByRole('button', { name: t('restartNow') })
    expect(buttons).toHaveLength(2)
    for (const button of buttons) expectOneReload(button)
  })

  it('user ignores one exact version without touching the rest of the batch, then restores it', async () => {
    // Given two third-party updates
    const second: PluginUpdateItem = { id: 'dsh-weather', current: '1.0.0', latest: '1.1.0' }
    const updateAll = vi.fn(async (ids: string[]) => batch(ids.map(id => applied(id, '1.1.0'))))
    renderToolbar(face({ checkUpdates: vi.fn(async () => [thirdParty, second]), updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    await waitFor(() => { expect(listedRows()).toEqual(['dsh-usage', 'dsh-weather']) })

    // When only dsh-usage 0.9.2 is ignored
    fireEvent.click(document.querySelector('[data-update-ignore="dsh-usage"]') as HTMLElement)

    // Then it leaves the offered rows, remains restorable, and the batch contains only the other plugin
    expect(listedRows()).toEqual(['dsh-weather'])
    expect(document.querySelector('[data-ignored-update-row="dsh-usage"]')?.textContent).toContain('0.9.2')
    expect(JSON.parse(localStorage.getItem('dsh.plugin-manager.ignored-updates.v1') ?? '[]')).toEqual([{ id: 'dsh-usage', version: '0.9.2' }])
    fireEvent.click(document.querySelector('[data-update-all]') as HTMLElement)
    await waitFor(() => { expect(updateAll).toHaveBeenCalledWith(['dsh-weather'], expect.any(Function), expect.any(AbortSignal)) })
    expect(updateAll.mock.calls[0]?.[0]).toEqual(['dsh-weather'])

    await waitFor(() => { expect(document.querySelector('[data-update-restart]')?.getAttribute('data-restart-pending')).toBe('1') })
    fireEvent.click(document.querySelector('[data-update-restore="dsh-usage"]') as HTMLElement)

    expect(listedRows()).toEqual(['dsh-usage'])
    expect(document.querySelector('[data-ignored-update-row="dsh-usage"]')).toBeNull()
    expect(JSON.parse(localStorage.getItem('dsh.plugin-manager.ignored-updates.v1') ?? '[]')).toEqual([])
  })

  it('user sees a row below the declared DSH minimum listed but never applied', async () => {
    // Given an update whose manifest needs a newer DSH
    const blocked: PluginUpdateItem = { id: 'dsh-future', current: '1.0.0', latest: '2.0.0', requiresDsh: '>=9.0.0', compatible: false }
    const updateAll = vi.fn(async () => batch([]))
    renderToolbar(face({ checkUpdates: vi.fn(async () => [blocked]), updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))

    // When the check settles
    await waitFor(() => { expect(listedRows()).toEqual(['dsh-future']) })

    // Then it is listed with its gate and the bulk action is not offered
    expect(document.querySelector('[data-update-row="dsh-future"]')?.getAttribute('data-compatible')).toBe('no')
    expect(document.querySelector('[data-update-row="dsh-future"]')?.textContent).toContain('9.0.0')
    expect(document.querySelector('[data-update-all]')).toBeNull()
    expect(updateAll).not.toHaveBeenCalled()
  })

  it('user reads the same verdict on a row the host could not verify as on a row below the minimum', async () => {
    // Given one row the host proved too old and one it could not verify, so
    const below: PluginUpdateItem = {
      id: 'dsh-too-old', current: '1.0.0', latest: '2.0.0', requiresDsh: '>=9.0.0', compatible: false, hostVersion: '0.2.1-rc.3',
    }
    const unverified: PluginUpdateItem = {
      id: 'dsh-unverified', current: '1.0.0', latest: '2.0.0', requiresDsh: '>=9.0.0', compatible: false,
    }
    renderToolbar(face({ checkUpdates: vi.fn(async () => [below, unverified]) }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))

    // When the check settles
    await waitFor(() => { expect(listedRows()).toEqual(['dsh-too-old', 'dsh-unverified']) })

    // Then each row is named by its own verdict: only the compared one tells
    const belowRow = document.querySelector('[data-update-row="dsh-too-old"]')
    const unverifiedRow = document.querySelector('[data-update-row="dsh-unverified"]')
    expect(belowRow?.querySelector('[data-update-row-compat-reason]')?.getAttribute('data-update-row-compat-reason')).toBe('below-minimum')
    expect(belowRow?.textContent).toContain(t('updateBlockedDsh', { min: '9.0.0' }))
    expect(unverifiedRow?.querySelector('[data-update-row-compat-reason]')?.getAttribute('data-update-row-compat-reason')).toBe('unverified')
    expect(unverifiedRow?.textContent).toContain(t('updateUnverifiedDsh', { min: '9.0.0' }))
    expect(unverifiedRow?.textContent).not.toContain(t('updateBlockedDsh', { min: '9.0.0' }))
    expect(document.querySelector('[data-update-all]')).toBeNull()
  })

  it('user sees one refused row named in place while the rest of the run lands', async () => {
    // Given the host refuses the first row and applies the second
    const second: PluginUpdateItem = { id: 'dsh-weather', current: '1.0.0', latest: '1.1.0' }
    const updateAll = vi.fn(async () => batch([applied('dsh-weather', '1.1.0')], [refused('dsh-usage', 'pnpm refused the install')]))
    renderToolbar(face({ checkUpdates: vi.fn(async () => [thirdParty, second]), updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    await waitFor(() => { expect(document.querySelector('[data-update-all]')?.textContent).toBe(t('updateAll', { count: '2' })) })

    // When the user updates everything
    fireEvent.click(document.querySelector('[data-update-all]') as HTMLElement)

    // Then the applied row left the list, the refused row kept its place and
    await waitFor(() => {
      expect(document.querySelector('[data-update-row-error="dsh-usage"]')?.textContent)
        .toBe(t('updateFailedRow', { reason: 'pnpm refused the install' }))
    })
    expect(listedRows()).toEqual(['dsh-usage'])
    expect(document.querySelector('[data-update-applied]')?.textContent)
      .toBe(t('updateAllPartial', { done: '1', failed: '1' }))
    expectOnlyActions()
    expect(document.querySelector('[data-update-error]')).toBeNull()
    expect(document.querySelector('[data-update-restart]')?.getAttribute('data-restart-pending')).toBe('1')
  })

  it('user keeps every row when the whole batch request is refused', async () => {
    // Given the route refuses the batch before any row runs
    const second: PluginUpdateItem = { id: 'dsh-weather', current: '1.0.0', latest: '1.1.0' }
    const updateAll = vi.fn(async () => { throw new Error('plugin-manager: dsh CLI not found on PATH') })
    renderToolbar(face({ checkUpdates: vi.fn(async () => [thirdParty, second]), updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    await waitFor(() => { expect(document.querySelector('[data-update-all]')?.textContent).toBe(t('updateAll', { count: '2' })) })

    // When the user updates everything
    fireEvent.click(document.querySelector('[data-update-all]') as HTMLElement)

    // Then the reason is on the alert line, no row moved, and nothing applied
    await waitFor(() => {
      expect(document.querySelector('[data-update-error]')?.textContent).toContain('dsh CLI not found on PATH')
    })
    expect(listedRows()).toEqual(['dsh-usage', 'dsh-weather'])
    expect(document.querySelector('[data-update-applied]')).toBeNull()
    expect(document.querySelector('[data-update-restart]')?.getAttribute('data-restart-pending')).toBe('0')
    expectOnlyActions()
    fireEvent.keyDown(window, { key: 'Escape' })
    expectOnlyActions()
    expect(document.querySelector('[data-update-panel]')).toBeNull()
  })

  it('user sees an update that landed but needs a restart named, while the run carries on', async () => {
    // Given the host applies the first row only as far as a restart can load it
    const second: PluginUpdateItem = { id: 'dsh-weather', current: '1.0.0', latest: '1.1.0' }
    const updateAll = vi.fn(async () => batch([
      applied('dsh-usage', '0.9.2', true),
      applied('dsh-weather', '1.1.0'),
    ]))
    renderToolbar(face({ checkUpdates: vi.fn(async () => [thirdParty, second]), updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    await waitFor(() => { expect(document.querySelector('[data-update-all]')?.textContent).toBe(t('updateAll', { count: '2' })) })

    // When the user updates everything
    fireEvent.click(document.querySelector('[data-update-all]') as HTMLElement)

    // Then both rows were applied, nothing is reported as a failure, and the
    await waitFor(() => {
      expect(document.querySelector('[data-update-restart-row="dsh-usage"]')?.textContent).toContain(
        t('updateRestartRequired', { version: '0.9.2' }),
      )
    })
    expect(updateAll.mock.calls).toHaveLength(1)
    expect(document.querySelector('[data-update-error]')).toBeNull()
    expect(document.querySelector('[data-update-restart-row="dsh-weather"]')).toBeNull()
    expect(document.querySelector('[data-update-restart]')?.getAttribute('data-restart-pending')).toBe('2')
    expect(listedRows()).toEqual([])
  })
})

// jsdom reports document navigation on its virtual console instead of replacing the document.
function expectOneReload(button: HTMLElement): void {
  const navigations: Error[] = []
  const capture = (error: Error) => {
    if (error.message.includes('Not implemented: navigation')) navigations.push(error)
  }
  jsdom.virtualConsole.on('jsdomError', capture)
  try {
    fireEvent.click(button)
    expect(navigations).toHaveLength(1)
    expect(document.querySelector('[data-update-restart-panel]')).toBeNull()
  } finally {
    jsdom.virtualConsole.off('jsdomError', capture)
  }
}
