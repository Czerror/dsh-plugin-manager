// These optional official faces are contract observations; ctx.inject keeps arrival and withdrawal observable.

import type { Context } from '@deepseek-ai/cordis'

export interface InventoryFace {
  list(): Promise<unknown>
}

export interface ManagerFace {
  listPlugins(): Promise<unknown>
  listBundles(options: { readonly names?: readonly string[] }): Promise<unknown>
  setPluginEnabled(entryId: string, enabled: boolean): Promise<unknown>
}

export interface RemoteEventFace {
  $on?(event: string, listener: (payload: unknown) => void): () => void
}

export interface RemoteSnapshot {
  readonly version: number
  readonly inventory: InventoryFace | null
  readonly manager: ManagerFace | null
}

/** Keep the optional faces and their subscriptions local to one Cordis application. */
export function bridgeRemoteNamespaces(ctx: Context) {
  let snapshot: RemoteSnapshot = { version: 0, inventory: null, manager: null }
  const listeners = new Set<() => void>()

  function patchRemote(patch: { inventory?: InventoryFace | null; manager?: ManagerFace | null }): void {
    snapshot = {
      version: snapshot.version + 1,
      inventory: patch.inventory === undefined ? snapshot.inventory : patch.inventory,
      manager: patch.manager === undefined ? snapshot.manager : patch.manager,
    }
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // One listener failure must not stop the rest.
      }
    }
  }

  try {
    ctx.inject(['remote.pluginInventory'], inner => {
      inner.effect(() => {
        patchRemote({ inventory: (inner.get('remote.pluginInventory') as InventoryFace | undefined) ?? null })
        return () => { patchRemote({ inventory: null }) }
      }, 'plugin-manager: built-in group inventory face')
    })
    ctx.inject(['remote.pluginManager'], inner => {
      inner.effect(() => {
        patchRemote({ manager: (inner.get('remote.pluginManager') as ManagerFace | undefined) ?? null })
        return () => { patchRemote({ manager: null }) }
      }, 'plugin-manager: built-in group manager face')
    })
    ctx.inject(['remote'], inner => {
      inner.effect(() => {
        const remote = inner.get('remote') as RemoteEventFace | undefined
        let off: (() => void) | undefined
        try {
          off = remote?.$on?.('plugin-manager/changed', () => { patchRemote({}) })
        } catch {
          // Forwarded events require an answer-capable Connection; otherwise keep the local read-after-write path.
        }
        return () => { off?.() }
      }, 'plugin-manager: built-in group change feed')
    })
  } catch (error) {
    console.warn('plugin-manager: bridging the official plugin faces failed', error)
  }

  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
