import type { LayerChange } from './patch-diff.ts'

export interface ControlChange extends LayerChange {
  name: string
}
