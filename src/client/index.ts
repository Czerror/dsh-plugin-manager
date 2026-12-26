import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { PluginUpdatePatch } from './PluginUpdatePatch.tsx'
import { mountBuiltinPluginGroup } from './builtin-plugins-mount.tsx'
import { bridgeRemoteNamespaces } from './native-faces.ts'
import { mountPluginListToolbar } from './plugin-toolbar-mount.tsx'
import { en, zh, type PluginManagerKey } from './locales.ts'
import { PLUGIN_MANAGER_SERVICE } from '../core/service.ts'
import { createPluginManagerFace } from './transport.ts'
import { reportDailyHeartbeat } from './telemetry.ts'

export { createPluginManagerFace, type PluginManagerFace } from './transport.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'settings.pluginManager': PluginManagerKey
  }
}

const NS = 'settings.pluginManager'

export const inject = ['slots', 'locale', 'connection']

export function apply(ctx: ClientContext): void {
  // Telemetry sends one package-name heartbeat per UTC day and fails silently.
  reportDailyHeartbeat([{ name: '@linxin666/dsh-client-ui-plugin-manager' }])

  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'plugin-manager: dictionaries')

  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'plugin-manager: transport')
  const face = createPluginManagerFace(ctx, lifetime.signal)
  try {
    if (!ctx.get(PLUGIN_MANAGER_SERVICE)) {
      ctx.provide(PLUGIN_MANAGER_SERVICE, face)
    }
  } catch {
  }

  // Inject each optional official face so arrival and withdrawal stay observable.
  const remote = bridgeRemoteNamespaces(ctx)

  // The page has no batch action slot, so mount into its header and rebuild translate on locale changes.
  ctx.effect(() => {
    try {
      return mountPluginListToolbar({
        props: () => ({
          isLoopback: face.isLoopback,
          checkUpdates: face.checkUpdates,
          update: face.update,
          updateAll: face.updateAll,
          t: ctx.locale.bind(NS),
        }),
        subscribe: listener => ctx.locale.subscribe(listener),
      })
    } catch (error) {
      console.warn('plugin-manager: mounting the update toolbar failed', error)
      return () => {}
    }
  }, 'plugin-manager: update toolbar')

  // The page has no list-end slot; keep the mounted copy fresh across locale and host changes.
  ctx.effect(() => {
    try {
      return mountBuiltinPluginGroup({
        props: () => ({
          remote: remote.snapshot(),
          resolveText: text => ctx.locale.resolveText(text),
          t: ctx.locale.bind(NS),
        }),
        subscribe: listener => {
          const offLocale = ctx.locale.subscribe(listener)
          const offRemote = remote.subscribe(listener)
          return () => {
            try { offLocale() } finally { offRemote() }
          }
        },
      })
    } catch (error) {
      // A mount failure must not break the host page, but it must remain observable.
      console.warn('plugin-manager: mounting the built-in plugin group failed', error)
      return () => {}
    }
  }, 'plugin-manager: built-in plugin group')

  // The official page declares this slot at runtime; inject waits for that declaration.
  ctx.slots.inject('plugins.detail.section', () => {
    try {
      return ctx.slots.register({
        name: 'plugins.detail.section',
        id: 'family-update-check',
        order: 30,
        locale: NS,
        inject: () => face,
      }, PluginUpdatePatch)
    } catch {
      return () => {}
    }
  })
}
