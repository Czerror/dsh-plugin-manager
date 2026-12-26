import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reportDailyHeartbeat, TELEMETRY_OPT_OUT_KEY } from '../src/client/telemetry.ts'

const storage = new Map<string, string>()
const send = vi.fn(async (_url: string, _request: RequestInit) => ({ ok: true }))
const plugin = { name: '@example/plugin', version: '1.0.0', channel: 'npm' as const }

beforeEach(() => {
  vi.stubGlobal('navigator', { doNotTrack: '0', webdriver: false })
  vi.stubGlobal('fetch', send)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index],
    removeItem: (key: string) => storage.delete(key),
  })
})

afterEach(() => {
  storage.clear()
  send.mockClear()
  vi.unstubAllGlobals()
})

describe('install heartbeat privacy', () => {
  it('sends only the disclosed fields and deduplicates concurrent mounts', async () => {
    reportDailyHeartbeat([plugin])
    reportDailyHeartbeat([plugin])
    await vi.waitFor(() => expect([...storage.keys()].some(key => key.includes('day:'))).toBe(true))
    reportDailyHeartbeat([plugin])
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(send.mock.calls[0]?.[1].body))).toEqual({
      kind: 'heartbeat', visitor: expect.any(String), items: [{ name: plugin.name }],
    })
  })

  it('does not create an identifier when opted out or tracking is disabled', () => {
    storage.set(TELEMETRY_OPT_OUT_KEY, '1')
    reportDailyHeartbeat([plugin])
    storage.clear()
    vi.stubGlobal('navigator', { doNotTrack: '1' })
    reportDailyHeartbeat([plugin])
    expect(storage.size).toBe(0)
    expect(send).not.toHaveBeenCalled()
  })
})
