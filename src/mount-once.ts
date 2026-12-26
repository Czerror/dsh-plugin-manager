/**
 * Keeps one live mount per package while preserving a mount refused during an overlapping reload.
 * A refused live fiber waits for the holder and replays unless its own fiber disposes first.
 * MOUNTED is a cross-repository Set contract; WAITERS is additive and tolerates foreign MOUNTED values.
 * Global symbols let npm and linked copies share one verdict.
 */

/** Cross-repository contract: package names currently mounted; the value must remain a Set. */
const MOUNTED = Symbol.for('dsh-web.mounted-plugins')

/** Additive key for mounts waiting on a live holder. */
const WAITERS = Symbol.for('dsh-web.mounted-plugins.waiters')

interface MountContext {
  effect?: (effect: () => unknown) => unknown
}

interface PendingMount {
  /** Replays the refused mount unless its fiber has disposed. */
  run(): void
}

interface MountRegistry {
  [MOUNTED]?: unknown
  [WAITERS]?: Map<string, PendingMount[]>
}

/**
 * Repairs a foreign MOUNTED value to a Set so an incompatible build cannot break every family mount.
 */
function mountedSet(): Set<string> {
  const registry = globalThis as MountRegistry
  const existing = registry[MOUNTED]
  if (existing instanceof Set) return existing as Set<string>
  const created = new Set<string>()
  registry[MOUNTED] = created
  return created
}

function mountWaiters(): Map<string, PendingMount[]> {
  const registry = globalThis as MountRegistry
  return (registry[WAITERS] ??= new Map())
}

/** Wraps apply so one package name is live at a time; refused mounts wait for release unless their fiber disposes first. */
export function mountOnce<T extends (...args: any[]) => unknown>(packageName: string, fn: T): T {
  const mount = (...args: unknown[]): unknown => {
    const mounted = mountedSet()
    const ctx = args[0] as MountContext | undefined
    const waiters = mountWaiters()
    let holder = false
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      const queue = waiters.get(packageName)
      if (!holder) {
        // A disposed waiting fiber must never replay into its dead context.
        if (!queue) return
        const index = queue.indexOf(pending)
        if (index >= 0) queue.splice(index, 1)
        if (!queue.length) waiters.delete(packageName)
        return
      }
      mounted.delete(packageName)
      if (!queue) return
      waiters.delete(packageName)
      // Defer handover one microtask so the outgoing mount tears down before the next registers.
      queueMicrotask(() => {
        for (const waiter of queue) {
          try {
            waiter.run()
          } catch (error) {
            // Failed deferred mount already called release(); isolate so remaining waiters still run.
            console.error('[plugin-manager] deferred mount failed', error)
          }
        }
      })
    }
    const pending = {
      run(): unknown {
        if (released) return
        if (mounted.has(packageName)) {
          // The holder may be an outgoing reload entry; queue so the incoming fiber can take over after disposal.
          const queue = waiters.get(packageName) ?? []
          queue.push(pending)
          waiters.set(packageName, queue)
          return
        }
        holder = true
        mounted.add(packageName)
        try {
          return fn(...args)
        } catch (error) {
          release()
          throw error
        }
      },
    }
    // ctx.effect uses the callback's return value as the fiber disposer.
    ctx?.effect?.(() => release)
    return pending.run()
  }
  return mount as T
}
