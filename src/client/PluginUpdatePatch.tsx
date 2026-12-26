import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { JOB_WAIT_MS, type InstallProgressItem, type PluginUpdateItem, type PluginUpdateResult } from '../core/protocol.ts'
import { isUpdateIgnored, type IgnoredPluginUpdate } from '../core/updates.ts'
import { subscribeBodyInvalidations } from './body-mutations.ts'
import { forgetIgnoredUpdate, loadIgnoredUpdates, rememberIgnoredUpdate, saveIgnoredUpdates, useIgnoredUpdates } from './ignored-updates.ts'
import { compatibilityText, dshGateOf, migrationText, useUpdateAction } from './update-view.ts'
import css from './plugin-manager.module.css'

export const NATIVE_VERSIONS_SELECTOR = '[data-plugin-versions]'

function hasNativeVersionsSection(): boolean {
  return typeof document !== 'undefined' && document.querySelector(NATIVE_VERSIONS_SELECTOR) !== null
}

export { dshGateOf, type DshGate } from './update-view.ts'

// Progress uses one compositor-scaled custom property instead of relayout.
const PROGRESS_VARIABLE = '--plugin-manager-progress'

export interface PluginPageRowRef {
  rowId: string
  moduleName: string
  enabled: boolean
}

export interface PluginPageBundleRef {
  name: string
  version?: string
  installed: boolean
  enabled: boolean
  rows: readonly PluginPageRowRef[]
}

export type PluginPageSubject =
  | { kind: 'bundle'; pkg: PluginPageBundleRef }
  | { kind: 'row'; pkg: PluginPageBundleRef; row: PluginPageRowRef }
  | { kind: 'item'; id: string }

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    // The official page declares this slot at runtime; re-declare it here to avoid a value import.
    'plugins.detail.section': {
      kind: 'list'
      scope: 'root'
      owner: { subject: PluginPageSubject }
    }
  }
}

export interface PluginUpdatePatchInjected {
  isLoopback: boolean
  checkUpdates: (signal?: AbortSignal) => Promise<PluginUpdateItem[]>
  // A landed update that needs a restart is still a successful update.
  update: (id: string, signal?: AbortSignal) => Promise<PluginUpdateResult>
  status: (signal?: AbortSignal) => Promise<InstallProgressItem>
}

export type PluginUpdatePatchProps =
  PropsRuntime<'plugins.detail.section'>
  & PropsLocale<'settings.pluginManager'>
  & InjectFace<PluginUpdatePatchInjected>

function progressLabel(progress: InstallProgressItem, t: PluginUpdatePatchProps['t']): string {
  if (progress.stage === 'fetch') return t('fetching')
  if (progress.stage === 'extract') return t('extracting')
  if (progress.stage === 'write') return t('writing')
  return progress.percent === undefined ? t('downloading') : t('downloadingPercent', { percent: String(progress.percent) })
}

// Checking is explicit because one check reads every installed registry manifest.
export function PluginUpdatePatch(props: PluginUpdatePatchProps) {
  const { subject } = props
  if (subject.kind !== 'bundle' || !subject.pkg.installed) return null
  return <BundleUpdates key={subject.pkg.name} {...props} name={subject.pkg.name} />
}

function BundleUpdates(props: PluginUpdatePatchProps & { name: string }) {
  const { t, name, isLoopback, checkUpdates, update, status } = props

  const [checked, setChecked] = useState(false)
  const [found, setFound] = useState<PluginUpdateItem | undefined>(undefined)
  const rules = useIgnoredUpdates()
  const ignored = found !== undefined && isUpdateIgnored(found, rules)
  const [progress, setProgress] = useState<InstallProgressItem>({ kind: 'idle', stage: 'fetch' })
  const [dirty, setDirty] = useState(false)
  const [restartRequired, setRestartRequired] = useState<string | undefined>(undefined)

  // Defer to the official Versions section; keep only the restore strip for local ignores.
  const nativeVersions = useSyncExternalStore(subscribeBodyInvalidations, hasNativeVersionsSection, hasNativeVersionsSection)
  const { busy, busyRef, error, run } = useUpdateAction(isLoopback && !nativeVersions, () => {
    setFound(undefined)
    setChecked(false)
  })

  useEffect(() => {
    if (busy !== 'update' || !isLoopback || nativeVersions) {
      setProgress({ kind: 'idle', stage: 'fetch' })
      return
    }
    const deadline = Date.now() + JOB_WAIT_MS
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = (delay: number): void => {
      timer = setTimeout(() => {
        if (Date.now() >= deadline) return
        void status(controller.signal).then(snapshot => {
          if (!controller.signal.aborted && snapshot !== undefined) {
            setProgress(snapshot)
            tick(400)
          }
        }).catch(() => { /* Polling owns no error row; the update request reports the failure. */ })
      }, delay)
    }
    tick(100)
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [busy, status, isLoopback, nativeVersions])

  if (nativeVersions) {
    const storedIgnored = rules.filter(entry => entry.id === name)
    if (storedIgnored.length === 0) return null
    const onRestoreStored = (entry: IgnoredPluginUpdate): void => {
      const next = loadIgnoredUpdates().filter(item => !(item.id === entry.id && item.version === entry.version))
      saveIgnoredUpdates(next)
    }
    return (
      <section className={css.section} data-update-patch data-update-patch-mode="ignored-only">
        <div className={css.actionRow}>
          {storedIgnored.map(entry => (
            <div key={entry.version} className={css.actionRow}>
              <span className={css.hint} data-update-ignored data-update-latest={entry.version}>
                {t('ignoredUpdate')} ({entry.version})
              </span>
              <button
                type="button"
                className={css.button}
                data-update-restore
                onClick={() => { onRestoreStored(entry) }}
              >
                {t('restoreUpdate')}
              </button>
            </div>
          ))}
        </div>
      </section>
    )
  }

  const onCheck = (): void => {
    void run('check', signal => {
      setFound(undefined)
      setChecked(false)
      return checkUpdates(signal)
    }, items => {
      setFound(items.find(item => item.id === name))
      setChecked(true)
    })
  }

  const onIgnore = (): void => {
    if (busyRef.current || found === undefined) return
    rememberIgnoredUpdate(loadIgnoredUpdates(), found)
  }

  const onRestore = (): void => {
    if (busyRef.current || found === undefined) return
    forgetIgnoredUpdate(loadIgnoredUpdates(), found)
  }

  const onUpdate = (): void => {
    if (found === undefined || blocked || isUpdateIgnored(found, loadIgnoredUpdates())) return
    void run('update', signal => update(found.id, signal), result => {
      setFound(undefined)
      setChecked(false)
      setDirty(true)
      // A landed version not yet loaded is a restart fact, not an update failure.
      setRestartRequired(result.restartRequired.length > 0 ? result.plugin.version : undefined)
    })
  }

  if (!isLoopback) {
    return (
      <section className={css.notice} data-update-patch data-state="local-only">
        <strong>{t('localOnlyTitle')}</strong>
        <p>{t('localOnlyBody')}</p>
      </section>
    )
  }

  const requiresDsh = found?.requiresDsh
  const gate = dshGateOf(found)
  const blocked = gate !== 'open'

  return (
    <section className={css.section} data-update-patch aria-busy={busy !== undefined}>
      <h3 className={css.title}>{t('updateSection')}</h3>
      <div className={css.actionRow}>
        <button
          type="button"
          className={css.button}
          disabled={busy !== undefined}
          onClick={onCheck}
        >
          {busy === 'check' ? t('checking') : t('checkUpdates')}
        </button>
        {checked && found === undefined && busy === undefined && (
          <p className={css.ok}>{t('noUpdates')}</p>
        )}
        {found !== undefined && (
          <span className={css.latest} data-update-latest={found.latest}>
            {migrationText(found, t) ?? t('latest', { version: found.latest })}
          </span>
        )}
        {found !== undefined && (requiresDsh !== undefined || blocked) && (
          <span
            className={blocked ? css.compatBlocked : css.compatHint}
            data-update-compat={blocked ? 'blocked' : 'ok'}
            data-update-compat-reason={blocked ? gate : undefined}
          >
            {compatibilityText(found, gate, t)}
          </span>
        )}
        {found !== undefined && !ignored && (
          <button
            type="button"
            className={`${css.button} ${css.primary}`}
            disabled={busy !== undefined || blocked}
            onClick={onUpdate}
          >
            {busy === 'update' ? t('updating') : t('update')}
          </button>
        )}
        {found !== undefined && !ignored && (
          <button type="button" className={css.button} data-update-ignore disabled={busy !== undefined} onClick={onIgnore}>
            {t('ignoreUpdate')}
          </button>
        )}
        {found !== undefined && ignored && (
          <span className={css.hint} data-update-ignored>{t('ignoredUpdate')}</span>
        )}
        {found !== undefined && ignored && (
          <button type="button" className={css.button} data-update-restore disabled={busy !== undefined} onClick={onRestore}>
            {t('restoreUpdate')}
          </button>
        )}
      </div>

      {busy === 'update' && (
        <div className={css.progressRow} role="status">
          <div className={css.progressTrack}>
            <div
              className={css.progressBar}
              style={progress.percent === undefined
                ? undefined
                : { [PROGRESS_VARIABLE]: String(progress.percent / 100) } as CSSProperties}
              data-indeterminate={progress.percent === undefined ? 'true' : undefined}
              data-update-progress={progress.percent === undefined ? 'indeterminate' : 'determinate'}
            />
          </div>
          <p className={css.hint}>{progressLabel(progress, t)}</p>
        </div>
      )}

      {error !== undefined && (
        <p className={css.error} role="alert" data-update-error>{t('failed', { reason: error })}</p>
      )}

      {restartRequired !== undefined ? (
        <div className={css.restartRow} data-update-restart-required="yes">
          <p>{t('updateRestartRequired', { version: restartRequired })}</p>
        </div>
      ) : dirty && (
        <div className={css.restartRow}>
          <p>{t('restartHint')}</p>
        </div>
      )}
    </section>
  )
}
