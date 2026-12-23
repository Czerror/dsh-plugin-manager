/// <reference types="vitest/jsdom" />
/** @vitest-environment jsdom */


import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import type { ComponentProps } from 'react'
import { PluginListToolbar } from '../src/client/PluginListToolbar.tsx'
import { en, type PluginManagerKey } from '../src/client/locales.ts'
import type { PluginBatchUpdateResult, PluginUpdateItem, PluginUpdateOutcome } from '../src/core/protocol.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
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

function summaryText(): string {
  return document.querySelector('[data-update-summary]')?.textContent ?? ''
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
    expect(check.getAttribute('title')).toBe(t('localOnlyBody'))
    expect(screen.queryByRole('button', { name: t('restartNow') })).toBeNull()
  })
})

describe('checking every installed plugin', () => {
  it('user sees the third-party count and only the third-party rows', async () => {
    // Given an installed set with one third-party and one shipped package
    const injected = face({ checkUpdates: vi.fn(async () => [thirdParty, official]) })
    renderToolbar(injected)

    // When the user checks for updates
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))

    // Then the summary counts the third-party update and the flyout lists only it
    await waitFor(() => { expect(summaryText()).toBe(t('updatesAvailable', { count: '1' })) })
    expect(listedRows()).toEqual(['dsh-usage'])
    expect(document.querySelector('[data-update-row="dsh-usage"]')?.getAttribute('data-compatible')).toBe('yes')
  })

  it('user is told when nothing needs updating', async () => {
    // Given every installed plugin is current
    renderToolbar(face({ checkUpdates: vi.fn(async () => [official]) }))

    // When the user checks for updates
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))

    // Then the summary reports the latest version and no bulk action is offered
    await waitFor(() => { expect(summaryText()).toBe(t('noUpdates')) })
    expect(document.querySelector('[data-update-all]')).toBeNull()
  })

  it('keeps the result closed if the user dismisses it during a new check', async () => {
    let finish!: (rows: PluginUpdateItem[]) => void
    const recheck = new Promise<PluginUpdateItem[]>(resolve => { finish = resolve })
    const checkUpdates = vi.fn(() => recheck).mockResolvedValueOnce([thirdParty])
    renderToolbar(face({ checkUpdates }))
    const check = screen.getByRole('button', { name: t('checkUpdates') })
    fireEvent.click(check)
    const summary = await screen.findByRole('button', { name: t('updatesAvailable', { count: '1' }) })
    fireEvent.click(summary)

    fireEvent.click(check)
    fireEvent.click(summary)
    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    finish([])

    await screen.findByRole('button', { name: t('noUpdates') })
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('group', { name: t('updatesPanelTitle') })).toBeNull()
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
  it('closes and reopens the result without retrying or forgetting a refused update', async () => {
    const updateAll = vi.fn(async () => batch([], [refused(thirdParty.id, 'incompatible version')]))
    renderToolbar(face({ checkUpdates: async () => [thirdParty], updateAll }))
    fireEvent.click(screen.getByRole('button', { name: t('checkUpdates') }))
    fireEvent.click(await screen.findByRole('button', { name: t('updateAll', { count: '1' }) }))
    const failure = t('updateFailedRow', { reason: 'incompatible version' })
    await screen.findByText(failure)

    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    const summary = screen.getByRole('button', { name: t('updatesAvailable', { count: '1' }) })
    expect(document.activeElement).toBe(summary)
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText(failure)).toBeNull()
    fireEvent.click(summary)
    expect(screen.getByText(failure)).toBeTruthy()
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
    await waitFor(() => { expect(updateAll).toHaveBeenCalledWith(['dsh-weather'], expect.anything()) })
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
    expect(summaryText()).toBe(t('updatesAvailable', { count: '1' }))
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
    expect(summaryText()).toBe(t('updatesAvailable', { count: '2' }))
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
