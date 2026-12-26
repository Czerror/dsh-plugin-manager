// The official page has no batch action slot, so this mounts a sibling React root in its toolbar or legacy Installed heading.

import { createElement } from 'react'
import { mountPluginPanel, pluginPanel } from './plugin-panel-mount.tsx'
import { PluginListToolbar, type PluginListToolbarProps } from './PluginListToolbar.tsx'
import css from './plugin-manager.module.css'

const MARKER = 'data-dsh-plugin-manager-toolbar'
export const TOOLBAR_MOUNT_SELECTOR = `[${MARKER}]`

export type PluginListToolbarMountInput = Omit<PluginListToolbarProps, 't'> & {
  t: PluginListToolbarProps['t']
}

export interface PluginToolbarMountOptions {
  props: () => PluginListToolbarMountInput
  subscribe?: (listener: () => void) => () => void
}

// Official class names are hashed, so locate the heading through data attributes and DOM position.
export function toolbarSeat(): HTMLElement | undefined {
  const page = pluginPanel()
  const group = page?.querySelector('[data-plugin-group="bundles"]')
  const head = group?.firstElementChild
  if (head instanceof HTMLElement) return head
  return page?.querySelector<HTMLElement>('[data-plugin-toolbar]') ?? undefined
}

export function mountPluginListToolbar(options: PluginToolbarMountOptions): () => void {
  return mountPluginPanel({
    marker: MARKER,
    className: css.mount,
    seat: toolbarSeat,
    content: () => createElement(PluginListToolbar, options.props()),
    subscribe: options.subscribe,
    preserveState: true,
    place(seat, container) {
      if (seat.hasAttribute('data-plugin-toolbar')) {
        if (seat.firstElementChild !== container) seat.prepend(container)
      } else if (container.parentElement !== seat) {
        seat.append(container)
      }
    },
  })
}
