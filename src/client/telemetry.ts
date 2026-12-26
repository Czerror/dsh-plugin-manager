/**
 * Sends one anonymous heartbeat per UTC day per browser for each wired plugin.
 * The payload carries package identity and a random local UUID only; the server hashes the UUID and does not persist IPs.
 * Opt-out and Do Not Track suppress storage and network access; storage or send failures stay silent and retry later.
 */

export type TelemetryChannel = 'market' | 'npm' | 'unknown'

export interface TelemetryItem {
  name: string
  version?: string
  channel?: TelemetryChannel
}

/** Family-wide opt-out key; '1' means disabled. */
export const TELEMETRY_OPT_OUT_KEY = 'dsh-web-ui-telemetry-opt-out'

const VISITOR_KEY = 'dsh-web-ui-telemetry-visitor'
const DAY_KEY_PREFIX = 'dsh-web-ui-telemetry-day:'
const ENDPOINT = 'https://dsh-market.com/api/telemetry/event'

// Concurrent mounts share the in-flight day; failed sends remain retryable.
let pendingDay: string | undefined

export function isTelemetryOptedOut(): boolean {
  try {
    return localStorage.getItem(TELEMETRY_OPT_OUT_KEY) === '1'
  } catch {
    // A storage failure must not opt in; visitorId() suppresses the heartbeat.
    return false
  }
}

/** Persists the family-wide opt-out without throwing when storage is unavailable. */
export function setTelemetryOptedOut(optedOut: boolean): void {
  try {
    if (optedOut) localStorage.setItem(TELEMETRY_OPT_OUT_KEY, '1')
    else localStorage.removeItem(TELEMETRY_OPT_OUT_KEY)
  } catch {
    // Storage unavailable: the preference cannot be persisted.
  }
}

function doNotTrackRequested(): boolean {
  try {
    // DNT uses '1'; older Firefox builds report 'yes'.
    return navigator.doNotTrack === '1' || navigator.doNotTrack === 'yes'
  } catch {
    return false
  }
}

export function isTelemetrySuppressed(): boolean {
  return isTelemetryOptedOut() || doNotTrackRequested()
}

/** Lazily creates the anonymous visitor id, or returns null when storage is unavailable. */
function visitorId(): string | null {
  try {
    const existing = localStorage.getItem(VISITOR_KEY)
    if (existing && /^[A-Za-z0-9_-]{16,64}$/.test(existing)) return existing
    const fresh = crypto.randomUUID().replaceAll('-', '')
    localStorage.setItem(VISITOR_KEY, fresh)
    return fresh
  } catch {
    return null
  }
}

/** Removes stale daily keys so localStorage does not grow indefinitely. */
function pruneDayKeys(today: string): void {
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index)
      if (key !== null && key.startsWith(DAY_KEY_PREFIX) && key !== DAY_KEY_PREFIX + today) {
        localStorage.removeItem(key)
      }
    }
  } catch { /* pruning is best effort */ }
}

/**
 * Queues at most one heartbeat per UTC day without throwing or blocking.
 * Project only the package name, even when the caller provides release metadata.
 */
export function reportDailyHeartbeat(items: readonly TelemetryItem[]): void {
  try {
    // Suppression runs before minting an id, marking the day, or reaching the network.
    if (isTelemetrySuppressed()) return
    if (items.length === 0) return
    const today = new Date().toISOString().slice(0, 10)
    // Webdriver sessions mint fresh ids and would inflate instance counts.
    if (navigator.webdriver) return
    if (pendingDay === today || localStorage.getItem(DAY_KEY_PREFIX + today) !== null) return
    const visitor = visitorId()
    if (visitor === null) return
    pruneDayKeys(today)
    const payloadItems = items.map(({ name }) => ({ name }))
    const body = JSON.stringify({ kind: 'heartbeat', visitor, items: payloadItems })
    const sending = fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive: true,
    })
    pendingDay = today
    void sending.then((response) => {
      // Mark the day only after an accepted send so offline browsers retry on a later mount.
      if (response.ok) localStorage.setItem(DAY_KEY_PREFIX + today, '1')
    }).catch(() => { /* retry on a later mount */ }).finally(() => {
      if (pendingDay === today) pendingDay = undefined
    })
  } catch { /* telemetry must never break the host UI */ }
}
