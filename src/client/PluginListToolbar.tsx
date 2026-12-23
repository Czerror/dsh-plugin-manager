// The official page checks one bundle at a time; this provides the list-level check, update and restart flow.

import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PluginBatchUpdateResult, PluginUpdateItem } from '../core/protocol.ts'
import { applicableUpdates, ignoredUpdates, thirdPartyUpdates, unignoredUpdates, type IgnoredPluginUpdate } from '../core/updates.ts'
import { displayMinimumVersion } from '../core/version.ts'
import { forgetIgnoredUpdate, loadIgnoredUpdates, rememberIgnoredUpdate } from './ignored-updates.ts'
import { dshGateOf } from './PluginUpdatePatch.tsx'
import css from './plugin-manager.module.css'

export interface PluginListToolbarInjected {
  isLoopback: boolean
  checkUpdates: () => Promise<PluginUpdateItem[]>
  updateAll: (ids: string[], onRow?: (row: UpdateCursor) => void) => Promise<PluginBatchUpdateResult>
}

export type PluginListToolbarProps =
  & PropsLocale<'settings.pluginManager'>
  & PluginListToolbarInjected

function messageOf(error: unknown): string {
  if (error instanceof AggregateError) {
    const details = error.errors.map(messageOf).join('; ')
    return details === '' ? error.message : `${error.message}: ${details}`
  }
  return error instanceof Error ? error.message : String(error)
}

function reloadPage(): void {
  window.location.reload()
}

export interface UpdateCursor {
  id: string
  index: number
  total: number
}

type Phase = 'idle' | 'checking' | 'updating'

export function PluginListToolbar(props: PluginListToolbarProps) {
  const { t, isLoopback, checkUpdates, updateAll } = props

  const [phase, setPhase] = useState<Phase>('idle')
  const [checked, setChecked] = useState(false)
  const [rows, setRows] = useState<PluginUpdateItem[]>([])
  const [ignored, setIgnored] = useState<IgnoredPluginUpdate[]>(() => loadIgnoredUpdates())
  const [applied, setApplied] = useState<string[]>([])
  // Restart-required rows remain applied results, not failures.
  const [restartRequired, setRestartRequired] = useState<{ id: string; version: string }[]>([])
  // Per-row refusals stay visible; only a whole-call failure reaches the alert.
  const [failures, setFailures] = useState<{ id: string; error: string }[]>([])
  const [cursor, setCursor] = useState<{ name: string; index: number; total: number } | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [panel, setPanel] = useState<'closed' | 'opening' | 'open'>('closed')
  const open = panel === 'open'
  const checkButton = useRef<HTMLButtonElement>(null)
  const summaryButton = useRef<HTMLButtonElement>(null)
  // A synchronous guard prevents same-frame double activation.
  const busyRef = useRef(false)

  const visibleRows = unignoredUpdates(rows, ignored)
  const ignoredRows = ignoredUpdates(rows, ignored)
  const pending = applicableUpdates(visibleRows)

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPanel('closed')
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [open])

  const closePanel = (): void => {
    setPanel('closed')
    const trigger = summaryButton.current ?? checkButton.current
    trigger?.focus()
  }

  const onCheck = (): void => {
    if (busyRef.current) return
    busyRef.current = true
    setPhase('checking')
    if (!open) setPanel('opening')
    setError(undefined)
    // Re-read ignore rules so the per-plugin block and toolbar stay consistent.
    setIgnored(loadIgnoredUpdates())
    void checkUpdates().then(items => {
      const thirdParty = thirdPartyUpdates(items)
      setRows(thirdParty)
      setApplied([])
      setRestartRequired([])
      setFailures([])
      setChecked(true)
    }).catch(reason => {
      setError(t('failed', { reason: messageOf(reason) }))
    }).finally(() => {
      // A recheck must not reopen a panel the user dismissed while waiting.
      setPanel(current => current === 'opening' ? 'open' : current)
      busyRef.current = false
      setPhase('idle')
    })
  }

  const onIgnore = (row: PluginUpdateItem): void => {
    if (busyRef.current) return
    setIgnored(rememberIgnoredUpdate(ignored, row))
  }

  const onRestore = (row: PluginUpdateItem): void => {
    if (busyRef.current) return
    setIgnored(forgetIgnoredUpdate(ignored, row))
  }

  const onUpdateAll = (): void => {
    if (busyRef.current) return
    const queue = applicableUpdates(unignoredUpdates(rows, ignored))
    if (queue.length === 0) return
    busyRef.current = true
    setPhase('updating')
    setError(undefined)
    setFailures([])
    void updateAll(queue.map(row => row.id), row => {
      setCursor({ name: row.id, index: row.index, total: row.total })
    }).then(result => {
      const landed = new Set(result.applied.map(row => row.id))
      const restart = result.applied
        .filter(row => row.restartRequired === true)
        .map(row => ({ id: row.id, version: row.landed ?? '' }))
      setApplied(current => [...current, ...result.applied.map(row => row.id)])
      setRestartRequired(current => [...current, ...restart])
      setFailures(result.failed.map(row => ({ id: row.id, error: row.error ?? t('updateFailedUnknown') })))
      setRows(current => current.filter(item => !landed.has(item.id)))
    }).catch(reason => {
      setError(t('failed', { reason: messageOf(reason) }))
    }).finally(() => {
      setCursor(undefined)
      busyRef.current = false
      setPhase('idle')
    })
  }

  const shellProps = {
    'data-dsh-plugin': 'plugin-manager',
    'data-dsh-part': 'update-toolbar',
    'data-update-toolbar': true,
  } as const

  const checkLabel = phase === 'checking' ? t('checking') : t('checkUpdates')
  const checkContent = (
    <>
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="6.5" cy="6.5" r="5" />
        <path d="m10 10 4.5 4.5M4 6.5l1.7 1.7L9 5" />
      </svg>
      <span>{checkLabel}</span>
    </>
  )

  if (!isLoopback) {
    return (
      <div className={css.toolbar} {...shellProps} data-state="local-only">
        <button type="button" className={css.toolbarButton} disabled title={t('localOnlyBody')} aria-label={checkLabel}>
          {checkContent}
        </button>
      </div>
    )
  }

  const busy = phase !== 'idle'
  const errorLine = error === undefined
    ? null
    : <p className={css.error} role="alert" data-update-error>{error}</p>
  const remaining = visibleRows.length
  const failedCount = failures.length
  const summary = cursor !== undefined
    ? t('updatingAll', { name: cursor.name, index: String(cursor.index), total: String(cursor.total) })
    : remaining > 0
      ? t('updatesAvailable', { count: String(remaining) })
      : failedCount > 0
        ? t('updateAllPartial', { done: String(applied.length), failed: String(failedCount) })
        : applied.length > 0
          ? t('updateAllDone')
          : t('noUpdates')

  return (
    <div className={css.toolbar} {...shellProps} data-state={phase} aria-busy={busy}>
      <button ref={checkButton} type="button" className={css.toolbarButton} data-update-check disabled={busy} onClick={onCheck} aria-label={checkLabel} title={checkLabel}>
        {checkContent}
      </button>

      {checked && (
        <button
          type="button"
          className={css.toolbarSummary}
          ref={summaryButton}
          data-update-summary
          title={summary}
          aria-label={summary}
          data-available={remaining}
          data-pending={pending.length}
          aria-expanded={open}
          onClick={() => setPanel(open ? 'closed' : 'open')}
        >
          <span>{summary}</span>
        </button>
      )}

      <button
        type="button"
        className={applied.length > 0 ? `${css.toolbarButton} ${css.primary}` : css.toolbarButton}
        data-update-restart
        aria-label={t('restartNow')}
        data-restart-pending={applied.length}
        disabled={busy}
        title={t('reloadHint')}
        onClick={reloadPage}
      >
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M8 1.5V8M4.5 3.5a6 6 0 1 0 7 0" />
        </svg>
        <span>{t('restartNow')}</span>
      </button>

      {open && (
        <div className={css.panel} data-update-panel role="group" aria-label={t('updatesPanelTitle')}>
          <div className={css.panelHeader}>
            <strong className={css.title}>{t('updatesPanelTitle')}</strong>
            <button
              type="button"
              className={`${css.toolbarButton} ${css.panelClose}`}
              aria-label={t('close')}
              title={t('close')}
              onClick={closePanel}
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
          {errorLine}
          {applied.length > 0 && (
            <p className={css.ok} data-update-applied>
              {failedCount > 0
                ? t('updateAllPartial', { done: String(applied.length), failed: String(failedCount) })
                : t('updateAllDone')}
            </p>
          )}
          {restartRequired.length > 0 && (
            <ul className={css.restartRequired} data-update-restart-required>
              {restartRequired.map(item => (
                <li key={item.id} className={css.panelRow} data-update-restart-row={item.id}>
                  <span className={css.panelName}>{item.id}</span>
                  <span className={css.restartRequiredLine}>{t('updateRestartRequired', { version: item.version })}</span>
                </li>
              ))}
            </ul>
          )}
          {visibleRows.length === 0 && applied.length === 0 && error === undefined && <p className={css.hint}>{t('noUpdates')}</p>}
          {visibleRows.length > 0 && (
            <ul className={css.panelList}>
              {visibleRows.map(row => {
                const gate = dshGateOf(row)
                const failure = failures.find(item => item.id === row.id)
                return (
                  <li key={row.id} className={css.panelRow} data-update-row={row.id} data-compatible={gate === 'open' ? 'yes' : 'no'}>
                    <span className={css.panelName}>{row.id}</span>
                    <span className={css.panelVersion}>{row.current} → {row.latest}</span>
                    {gate === 'open' ? null : (
                      <span className={css.compatBlocked} data-update-row-compat-reason={gate}>
                        {row.requiresDsh !== undefined
                          ? t(gate === 'unverified' ? 'updateUnverifiedDsh' : 'updateBlockedDsh', {
                            min: displayMinimumVersion(row.requiresDsh),
                          })
                          : t('updateUnverifiedDshUnknownRange')}
                      </span>
                    )}
                    {failure === undefined ? null : (
                      <span className={css.compatBlocked} data-update-row-error={failure.id}>
                        {t('updateFailedRow', { reason: failure.error })}
                      </span>
                    )}
                    <button
                      type="button"
                      className={`${css.toolbarButton} ${css.rowAction}`}
                      data-update-ignore={row.id}
                      disabled={busy}
                      onClick={() => { onIgnore(row) }}
                    >
                      {t('ignoreUpdate')}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {ignoredRows.length > 0 && (
            <div data-ignored-updates>
              <p className={css.hint}>{t('ignoredUpdates', { count: String(ignoredRows.length) })}</p>
              <ul className={css.panelList}>
                {ignoredRows.map(row => (
                  <li key={row.id} className={css.panelRow} data-ignored-update-row={row.id}>
                    <span className={css.panelName}>{row.id}</span>
                    <span className={css.panelVersion}>{row.current} → {row.latest}</span>
                    <button
                      type="button"
                      className={`${css.toolbarButton} ${css.rowAction}`}
                      data-update-restore={row.id}
                      disabled={busy}
                      onClick={() => { onRestore(row) }}
                    >
                      {t('restoreUpdate')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className={css.panelActions}>
            {pending.length > 0 && (
              <button type="button" className={`${css.button} ${css.primary}`} data-update-all disabled={busy} onClick={onUpdateAll}>
                {phase === 'updating' ? t('updating') : t('updateAll', { count: String(pending.length) })}
              </button>
            )}
            {applied.length > 0 && (
              <button type="button" className={`${css.button} ${css.primary}`} data-update-panel-restart disabled={busy} title={t('reloadHint')} onClick={reloadPage}>
                {t('restartNow')}
              </button>
            )}
          </div>
          <p className={css.hint}>{t('thirdPartyOnly')}</p>
        </div>
      )}
    </div>
  )
}
