// The official page checks one bundle at a time; this provides the list-level check, update and restart flow.

import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PluginBatchUpdateResult, PluginUpdateItem, PluginUpdateOutcome, UpdateCursor } from '../core/protocol.ts'
import { partitionUpdates, thirdPartyUpdates, updateKey } from '../core/updates.ts'
import { forgetIgnoredUpdate, loadIgnoredUpdates, rememberIgnoredUpdate, useIgnoredUpdates } from './ignored-updates.ts'
import { compatibilityText, dshGateOf, migrationText, useUpdateAction } from './update-view.ts'
import css from './plugin-manager.module.css'

export interface PluginListToolbarInjected {
  isLoopback: boolean
  checkUpdates: (signal?: AbortSignal) => Promise<PluginUpdateItem[]>
  updateAll: (ids: string[], onRow?: (row: UpdateCursor) => void, signal?: AbortSignal) => Promise<PluginBatchUpdateResult>
}

export type PluginListToolbarProps =
  & PropsLocale<'settings.pluginManager'>
  & PluginListToolbarInjected

function reloadPage(): void {
  window.location.reload()
}

export type { UpdateCursor } from '../core/protocol.ts'

export function PluginListToolbar(props: PluginListToolbarProps) {
  const { t, isLoopback, checkUpdates, updateAll } = props

  const [rows, setRows] = useState<PluginUpdateItem[]>([])
  const ignored = useIgnoredUpdates()
  const [appliedCount, setAppliedCount] = useState(0)
  // Restart-required rows remain applied results, not failures.
  const [restartRequired, setRestartRequired] = useState<{ id: string; version: string }[]>([])
  // Per-row refusals stay visible; only a whole-call failure reaches the alert.
  const [failures, setFailures] = useState(() => new Map<string, PluginUpdateOutcome>())
  const [cursor, setCursor] = useState<UpdateCursor>()
  const [open, setOpen] = useState(false)
  const checkButton = useRef<HTMLButtonElement>(null)
  const summaryButton = useRef<HTMLButtonElement>(null)
  const { busy: action, busyRef, error, run } = useUpdateAction(isLoopback, () => {
    setRows([])
    setCursor(undefined)
    setOpen(false)
  })
  const phase = action === 'check' ? 'checking' : action === 'update' ? 'updating' : 'idle'

  const { visibleRows, ignoredRows, pending } = partitionUpdates(rows, ignored)

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closePanel()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [open])

  function closePanel(): void {
    setOpen(false)
    const trigger = summaryButton.current ?? checkButton.current
    trigger?.focus()
  }

  const onCheck = (): void => {
    void run('check', signal => {
      // A recheck must not reopen a panel the user dismissed while waiting.
      setOpen(true)
      setRows([])
      setCursor(undefined)
      setAppliedCount(0)
      setRestartRequired([])
      setFailures(new Map())
      return checkUpdates(signal)
    }, items => {
      setRows(thirdPartyUpdates(items))
    })
  }

  const onIgnore = (row: PluginUpdateItem): void => {
    if (busyRef.current) return
    rememberIgnoredUpdate(loadIgnoredUpdates(), row)
  }

  const onRestore = (row: PluginUpdateItem): void => {
    if (busyRef.current) return
    forgetIgnoredUpdate(loadIgnoredUpdates(), row)
  }

  const onUpdateAll = (): void => {
    if (busyRef.current) return
    // Re-read ignore rules so the per-plugin block and toolbar stay consistent.
    const queue = partitionUpdates(rows, loadIgnoredUpdates()).pending
    if (queue.length === 0) return
    void run('update', signal => {
      setFailures(new Map())
      setCursor(undefined)
      return updateAll(queue.map(row => row.id), row => {
        if (busyRef.current?.signal === signal) setCursor(row)
      }, signal)
    }, result => {
      const landed = new Map(result.applied.map(row => [row.id, row.landed]))
      const migrated = new Set<string>()
      for (const row of queue) {
        if (row.kind === 'migrate' && row.target && row.targetVersion && landed.get(row.id) === row.targetVersion) {
          migrated.add(updateKey(row.target, row.targetVersion))
        }
      }
      const restart = result.applied
        .filter(row => row.restartRequired === true)
        .map(row => ({ id: row.id, version: row.landed ?? '' }))
      setAppliedCount(current => current + result.applied.length)
      setRestartRequired(current => [...current, ...restart])
      setFailures(new Map(result.failed.map(row => [row.id, row])))
      setRows(current => current.filter(item => !landed.has(item.id)
        && (migrated.size === 0 || !migrated.has(updateKey(item.id, item.latest)))))
    })
  }

  const shellProps = {
    'data-dsh-plugin': 'plugin-manager',
    'data-dsh-part': 'update-toolbar',
    'data-update-toolbar': true,
  } as const

  const checkLabel = t('checkUpdates')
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
  const remaining = visibleRows.length
  const resultLabel = failures.size > 0
    ? t('updateAllPartial', { done: String(appliedCount), failed: String(failures.size) })
    : t('updateAllDone')
  const summary = remaining > 0
    ? t('updatesAvailable', { count: String(remaining) })
    : failures.size > 0 || appliedCount > 0
      ? resultLabel
      : ignoredRows.length > 0 ? t('ignoredUpdates', { count: String(ignoredRows.length) }) : undefined
  const progress = cursor === undefined
    ? t(phase === 'checking' ? 'checking' : 'updating')
    : t('updatingAll', { name: cursor.id, index: String(cursor.index), total: String(cursor.total) })

  return (
    <div className={css.toolbar} {...shellProps} data-state={phase} aria-busy={busy}>
      <button ref={checkButton} type="button" className={css.toolbarButton} data-update-check disabled={busy} onClick={onCheck} aria-expanded={open} aria-label={checkLabel} title={checkLabel}>
        {checkContent}
      </button>
      <button
        type="button"
        className={appliedCount > 0 ? `${css.toolbarButton} ${css.primary}` : css.toolbarButton}
        data-update-restart
        aria-label={t('restartNow')}
        data-restart-pending={appliedCount}
        disabled={busy}
        title={t('reloadHint')}
        onClick={reloadPage}
      >
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M8 1.5V8M4.5 3.5a6 6 0 1 0 7 0" />
        </svg>
        <span>{t('restartNow')}</span>
      </button>

      {summary !== undefined && (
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
          onClick={() => setOpen(!open)}
        >
          <span>{summary}</span>
        </button>
      )}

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
          {busy && <p className={css.hint} role="status">{progress}</p>}
          {error !== undefined && <p className={css.error} role="alert" data-update-error>{t('failed', { reason: error })}</p>}
          {appliedCount > 0 && <p className={css.ok} data-update-applied>{resultLabel}</p>}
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
          {!busy && summary === undefined && error === undefined && <p className={css.hint} role="status">{t('noUpdates')}</p>}
          {visibleRows.length > 0 && (
            <ul className={css.panelList}>
              {visibleRows.map(row => {
                const gate = dshGateOf(row)
                const failure = failures.get(row.id)
                return (
                  <li key={row.id} className={css.panelRow} data-update-row={row.id} data-compatible={gate === 'open' ? 'yes' : 'no'}>
                    <span className={css.panelName}>{row.id}</span>
                    <span className={css.panelVersion}>{migrationText(row, t) ?? `${row.current} → ${row.latest}`}</span>
                    {gate === 'open' ? null : (
                      <span className={css.compatBlocked} data-update-row-compat-reason={gate}>
                        {compatibilityText(row, gate, t)}
                      </span>
                    )}
                    {failure === undefined ? null : (
                      <span className={css.compatBlocked} data-update-row-error={failure.id}>
                        {t('updateFailedRow', { reason: failure.error ?? t('updateFailedUnknown') })}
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
                    <span className={css.panelVersion}>{migrationText(row, t) ?? `${row.current} → ${row.latest}`}</span>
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
            {appliedCount > 0 && (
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
