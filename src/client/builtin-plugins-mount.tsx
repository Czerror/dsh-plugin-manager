// The official page has no list-end slot, so this mounts a sibling React root after its installed panel.

import { createElement } from 'react'
import { mountPluginPanel, pluginPanel } from './plugin-panel-mount.tsx'
import { BuiltinPlugins, type BuiltinPluginsProps } from './BuiltinPlugins.tsx'
import css from './plugin-manager.module.css'

const MARKER = 'data-dsh-plugin-manager-builtin'
export const BUILTIN_GROUP_MOUNT_SELECTOR = `[${MARKER}]`

export interface BuiltinGroupMountOptions {
  props: () => BuiltinPluginsProps
  subscribe?: (listener: () => void) => () => void
}

export function builtinGroupSeat(): HTMLElement | undefined {
  const page = pluginPanel()
  const panel = page?.querySelector('[data-plugin-group="bundles"]')?.parentElement
  return panel instanceof HTMLElement ? panel : undefined
}

export function mountBuiltinPluginGroup(options: BuiltinGroupMountOptions): () => void {
  return mountPluginPanel({
    marker: MARKER,
    className: css.builtinMount,
    seat: builtinGroupSeat,
    content: () => createElement(BuiltinPlugins, options.props()),
    subscribe: options.subscribe,
    place(seat, container) {
      // React may append its own blocks after the panel, so anchor to the panel's next sibling.
      if (container.previousElementSibling !== seat) seat.after(container)
    },
  })
}
