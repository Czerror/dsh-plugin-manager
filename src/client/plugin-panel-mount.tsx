import { Activity, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { subscribeBodyInvalidations } from './body-mutations.ts'

const PANEL = '[data-plugin-panel]'

export function pluginPanel(): Element | null {
  return document.querySelector(PANEL)
}

function containsPanel(nodes: NodeList): boolean {
  for (const node of nodes) {
    if (node instanceof Element && (node.matches(PANEL) || node.querySelector(PANEL))) return true
  }
  return false
}

function affectsPanel(records: MutationRecord[]): boolean {
  return records.some(({ target, previousSibling, addedNodes, removedNodes }) =>
    (target instanceof Element && target.closest(PANEL))
    || (previousSibling instanceof Element && previousSibling.matches(PANEL))
    || containsPanel(addedNodes) || containsPanel(removedNodes))
}

interface PanelMount {
  marker: string
  className: string
  seat(): HTMLElement | undefined
  place(seat: HTMLElement, container: HTMLElement): void
  content(): ReactElement
  subscribe?: (listener: () => void) => () => void
  preserveState?: boolean
}

export function mountPluginPanel(options: PanelMount): () => void {
  if (typeof document === 'undefined') return () => {}
  const container = document.createElement('div')
  container.setAttribute(options.marker, '')
  container.className = options.className
  let root: Root | undefined
  let child: ReactElement | undefined
  let unsubscribe: (() => void) | undefined

  const detach = (preserve = false): void => {
    const stop = unsubscribe
    unsubscribe = undefined
    container.remove()
    try {
      stop?.()
    } finally {
      // Keep toolbar nodes and state across navigation, but disconnect their effects.
      if (preserve) root?.render(<Activity mode="hidden">{child}</Activity>)
      else root?.unmount()
      if (!preserve) root = undefined
      child = undefined
    }
  }

  const refresh = (): void => {
    if (child) reconcile(true)
  }
  const reconcile = (refreshContent = false): void => {
    const seat = options.seat()
    // DOM idempotency also covers HMR re-injection.
    // Two mounts can subscribe before the page exists; only one may claim its first position.
    if (!seat || (!container.isConnected && document.querySelector(`[${options.marker}]`))) {
      if (child) detach(options.preserveState)
      return
    }
    options.place(seat, container)
    const mounting = !child
    if (!mounting && !refreshContent) return
    child = options.content()
    root ??= createRoot(container)
    root.render(options.preserveState ? <Activity mode="visible">{child}</Activity> : child)
    if (mounting) unsubscribe = options.subscribe?.(refresh)
  }

  const stop = subscribeBodyInvalidations(() => {
    try {
      reconcile()
    } catch (error) {
      dispose()
      console.error('plugin-manager: panel mount failed', error)
    }
  }, affectsPanel)
  const dispose = (): void => {
    stop()
    detach()
  }
  try {
    reconcile()
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}
