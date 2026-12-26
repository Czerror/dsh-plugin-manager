
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { apply, type PluginManagerFace } from '../src/client/index.ts'
import type { InstalledPluginItem } from '../src/core/protocol.ts'

vi.mock('../src/client/telemetry.ts', () => ({ reportDailyHeartbeat: vi.fn() }))

const plugin: InstalledPluginItem = {
  id: 'p1', name: 'p1', version: '1.0.0', source: { kind: 'npm', spec: '@scope/p1' }, installedAt: '2026-08-18T00:00:00.000Z', enabled: true,
}

interface Setup {
  dispose: () => void
  face: PluginManagerFace
  slotFace: () => unknown
  slotName: () => string | undefined
  rpcCall: ReturnType<typeof vi.fn>
}

function setup(generation?: () => number | undefined): Setup {
  const rpcCall = vi.fn(async (channel: string, endpoint: string) => {
    if (channel === '/plugin-installer') {
      if (endpoint === 'install' || endpoint === 'update' || endpoint === 'set-enabled') return { ok: true as const, value: { plugin } }
      if (endpoint === 'uninstall') return { ok: true as const, value: { plugins: [] } }
      if (endpoint === 'list') return { ok: true as const, value: { plugins: [plugin] } }
      if (endpoint === 'status') return { ok: true as const, value: { progress: { kind: 'idle', stage: 'fetch' } } }
      if (endpoint === 'check-updates') return { ok: true as const, value: { updates: [] } }
    }
    return { ok: false as const, error: { code: 'unknown', message: 'unexpected call' } }
  })
  const connection = {
    isLoopback: true, rpc: { call: rpcCall },
    generation: { getSnapshot: () => ({ id: generation?.() }) },
  } as unknown as ConnectionHandle

  const provided = new Map<string, unknown>()
  let slotName: string | undefined
  let slotFace: () => unknown = () => undefined
  const cleanups: Array<() => void> = []
  const ctx = {
    inject: vi.fn(),
    effect: (fn: () => () => void) => { cleanups.push(fn()); return () => {} },
    locale: { register: vi.fn(() => () => {}), bind: vi.fn(() => (key: string) => key) },
    get: (name: string) => name === 'connection' ? connection : undefined,
    provide: vi.fn((name: string, value: unknown) => { provided.set(name, value); return () => {} }),
    slots: {
      inject: vi.fn((_name: string, cb: () => unknown) => { cb() }),
      register: vi.fn((options: { name: string; inject: () => unknown }) => {
        slotName = options.name
        slotFace = options.inject
        return () => {}
      }),
    },
  }
  apply(ctx as unknown as ClientContext)

  const face = provided.get('pluginManager') as PluginManagerFace | undefined
  if (face === undefined) throw new Error('apply() did not provide the pluginManager service')
  return { face, slotFace, slotName: () => slotName, rpcCall, dispose: () => cleanups.forEach(cleanup => cleanup()) }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

function stubOfficialMode(): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ official: true }), { status: 200 })))
}

describe('pluginManager cordis service', () => {
  it('user gets the pluginManager service with the contract shape on the official update seat', () => {
    // Given the plugin applies against a client context
    const { face, slotFace, slotName } = setup()

    // When the service and its slot contribution are read back
    const shape = {
      isLoopback: typeof face.isLoopback,
      list: typeof face.list,
      install: typeof face.install,
      uninstall: typeof face.uninstall,
      status: typeof face.status,
      failures: typeof face.failures,
      checkUpdates: typeof face.checkUpdates,
      onChange: typeof face.onChange,
    }

    // Then the frozen cross-plugin contract is present, the update patch shares
    expect(shape).toEqual({
      isLoopback: 'boolean', list: 'function', install: 'function', uninstall: 'function',
      status: 'function', failures: 'function', checkUpdates: 'function', onChange: 'function',
    })
    expect(slotFace()).toBe(face)
    expect(slotName()).toBe('plugins.detail.section')
  })

  it('user mutations notify onChange listeners after a successful install and uninstall', async () => {
    // Given the official channel is selected and a listener is subscribed
    stubOfficialMode()
    const { face } = setup()
    const seen: string[] = []
    face.onChange(() => { seen.push('changed') })

    // When an install and then an uninstall succeed
    // When an install and then an uninstall succeed
    await face.install('@scope/p1')
    await face.uninstall('p1')

    expect(seen).toEqual(['changed', 'changed'])
  })

  it('operator list reads the in-process official channel when desktop mode is indeterminate', async () => {
    // Given the gateway reports an indeterminate mode (desktop runtimes)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ official: null }), { status: 200 })))
    const { face, rpcCall } = setup()

    // When the face lists the installed plugins
    const listed = await face.list()

    // Then the row came from the official installer channel, not the gateway
    expect(listed).toEqual([plugin])
    expect(rpcCall).toHaveBeenCalledWith('/plugin-installer', 'list', {}, expect.any(AbortSignal))
  })

  it('user listeners stay independent: a throwing one does not block the rest or a failed mutation', async () => {
    // Given one listener throws and another records
    stubOfficialMode()
    const { face, rpcCall } = setup()
    const seen: string[] = []
    face.onChange(() => { throw new Error('consumer listener failure') })
    face.onChange(() => { seen.push('changed') })

    // When an install fails and then a later one succeeds
    // When an install fails and then a later one succeeds
    rpcCall.mockImplementationOnce(async () => ({ ok: false as const, error: { code: 'boom', message: 'install failed' } }))
    await expect(face.install('@scope/p1')).rejects.toThrow('install failed')
    const afterFailure = [...seen]
    await face.install('@scope/p1')

    expect(afterFailure).toEqual([])
    expect(seen).toEqual(['changed'])
  })

  it('user who unsubscribes stops receiving mutation notifications', async () => {
    // Given a subscribed listener that then unsubscribes
    // Given a subscribed listener that then unsubscribes
    stubOfficialMode()
    const { face } = setup()
    const seen: string[] = []
    const off = face.onChange(() => { seen.push('changed') })
    off()

    // When a mutation succeeds afterwards
    await face.install('@scope/p1')

    expect(seen).toEqual([])
  })
})

function stubGateway(...replies: unknown[]) {
  const request = vi.fn(async (_path: string, _init?: RequestInit) => {
    if (replies.length === 0) throw new Error('unexpected request')
    const body = await replies.shift()
    if (body instanceof Error) throw body
    return Response.json(body)
  })
  replies.unshift({ official: false })
  vi.stubGlobal('fetch', request)
  return request
}

describe('plugin manager transport', () => {
  it('checks only on demand, once per click, without retrying a transport failure', async () => {
    vi.useFakeTimers()
    const request = stubGateway(new Error('offline'), { updates: [] })
    const { face, rpcCall } = setup()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(request).not.toHaveBeenCalled()
    await expect(face.checkUpdates()).rejects.toThrow('offline')
    await expect(face.checkUpdates()).resolves.toEqual([])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'api/plugin-manager/mode', 'api/plugin-manager/check-updates', 'api/plugin-manager/check-updates',
    ])
    expect(rpcCall).not.toHaveBeenCalled()
  })

  it('preserves gateway request bodies, restart notices and the post-remove list', async () => {
    const failures = { items: [], pluginRoot: '/plugins', safeMode: false }
    const request = stubGateway(
      { jobId: 'u' }, { job: { id: 'u', phase: 'done', plugin, restartRequired: ['p1', 0] } },
      { plugin }, { jobId: 'r' }, { job: { id: 'r', phase: 'done' } }, { plugins: [] },
      failures, { restart: { mode: 'manual' } },
    )
    const { face, rpcCall } = setup()
    await expect(face.update('p1')).resolves.toEqual({ plugin, restartRequired: ['p1'] })
    await expect(face.setEnabled('p1', true)).resolves.toEqual(plugin)
    await expect(face.uninstall('p1')).resolves.toEqual([])
    await expect(face.failures()).resolves.toEqual(failures)
    await expect(face.restartPlan()).resolves.toEqual({ mode: 'manual' })
    expect(rpcCall).not.toHaveBeenCalled()
    expect(request.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET', init?.body])).toEqual([
      ['api/plugin-manager/mode', 'GET', undefined],
      ['api/plugin-manager/update', 'POST', JSON.stringify({ id: 'p1' })],
      ['api/plugin-manager/status?job=u', 'GET', undefined],
      ['api/plugin-manager/set-enabled', 'POST', JSON.stringify({ id: 'p1', enabled: true })],
      ['api/plugin-manager/remove', 'POST', JSON.stringify({ id: 'p1' })],
      ['api/plugin-manager/status?job=r', 'GET', undefined],
      ['api/plugin-manager/list', 'GET', undefined],
      ['api/plugin-manager/failures', 'GET', undefined],
      ['api/plugin-manager/restart', 'GET', undefined],
    ])
  })

  it('keeps the gateway busy until the last overlapping job settles', async () => {
    let finish!: (value: unknown) => void
    const slow = new Promise(resolve => { finish = resolve })
    const request = stubGateway({ jobId: 'a/b' }, { jobId: 'b' }, slow, { job: { phase: 'error', error: 'failed' } })
    const { face } = setup()
    const first = face.install('a')
    await expect(face.update('b')).rejects.toThrow('failed')
    expect((await face.status()).kind).toBe('install')
    expect(request.mock.calls[3]?.[0]).toBe('api/plugin-manager/status?job=a%2Fb')
    finish({ job: { phase: 'done', plugin } })
    await expect(first).resolves.toEqual(plugin)
    expect((await face.status()).kind).toBe('idle')
  })

  it('stops on malformed identifiers, job phases and incomplete final results', async () => {
    const request = stubGateway({ jobId: '' }, { jobId: 'j' }, { job: { phase: 'lost' } },
      { jobId: 'k' }, { job: { phase: 'done', results: [{ id: 'a', phase: 'running' }] } })
    const { face } = setup()
    await expect(face.install('a')).rejects.toThrow(/no job/)
    await expect(face.update('b')).rejects.toThrow(/phase/)
    await expect(face.updateAll(['a'])).rejects.toThrow(/results/)
    expect(request).toHaveBeenCalledTimes(6)
    expect((await face.status()).kind).toBe('idle')
  })

  it('cancels a stuck status request at the job deadline without replaying the write', async () => {
    vi.useFakeTimers()
    const request = stubGateway({ jobId: 'j' }, new Promise(() => {}))
    const { face } = setup()
    const result = face.update('a').catch(error => error)
    await vi.advanceTimersByTimeAsync(7 * 60_000)
    expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true)
    expect(await result).toMatchObject({ message: expect.stringContaining('timed out') })
    expect((await face.status()).kind).toBe('idle')
    expect(request).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears pending polls on disposal without submitting later work', async () => {
    vi.useFakeTimers()
    const request = stubGateway({ jobId: 'j' }, { job: { phase: 'running' } })
    const { face, dispose } = setup()
    const result = face.install('p1').catch(error => error)
    await vi.advanceTimersByTimeAsync(100)
    dispose()
    await vi.advanceTimersByTimeAsync(1000)
    expect(request).toHaveBeenCalledTimes(3)
    expect(await result).toMatchObject({ name: 'AbortError' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts an abandoned mode probe before it can fall back to a new request', async () => {
    vi.useFakeTimers()
    const request = vi.fn((_path: string, _init: RequestInit) => new Promise(() => {}))
    vi.stubGlobal('fetch', request)
    const { face, rpcCall } = setup()
    const page = new AbortController()
    const pending = face.checkUpdates(page.signal).catch(error => error)
    page.abort()
    await vi.advanceTimersByTimeAsync(10)
    expect(request.mock.calls[0]?.[1].signal?.aborted).toBe(true)
    expect(await pending).toMatchObject({ name: 'AbortError' })
    expect(rpcCall).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not cancel the shared mode probe while a second caller still needs it', async () => {
    vi.useFakeTimers()
    let finish!: (response: Response) => void
    const request = vi.fn((_path: string, _init: RequestInit) => new Promise<Response>(resolve => { finish = resolve }))
    vi.stubGlobal('fetch', request)
    const { face, rpcCall } = setup()
    const oldPage = new AbortController()
    const abandoned = face.update('old', oldPage.signal).catch(error => error)
    const current = face.checkUpdates(new AbortController().signal)
    oldPage.abort()
    await vi.advanceTimersByTimeAsync(10)
    expect(request.mock.calls[0]?.[1].signal?.aborted).toBe(false)
    finish(Response.json({ official: true }))
    expect(await abandoned).toMatchObject({ name: 'AbortError' })
    await expect(current).resolves.toEqual([])
    expect(request).toHaveBeenCalledTimes(1)
    expect(rpcCall.mock.calls.map(call => call[1])).toEqual(['check-updates'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels only the old detail job during a pending poll without disposing the face', async () => {
    vi.useFakeTimers()
    const request = stubGateway({ jobId: 'j' }, new Promise(() => {}), { updates: [] })
    const { face } = setup()
    const detail = new AbortController()
    const pending = face.update('p1', detail.signal).catch(error => error)
    await vi.advanceTimersByTimeAsync(10)
    detail.abort()
    await vi.advanceTimersByTimeAsync(1000)
    expect(request.mock.calls[2]?.[1]?.signal?.aborted).toBe(true)
    expect(await pending).toMatchObject({ name: 'AbortError' })
    expect((await face.status()).kind).toBe('idle')
    await expect(face.checkUpdates()).resolves.toEqual([])
    expect(request).toHaveBeenCalledTimes(4)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels the poll delay and never submits the next 50-row chunk after leaving the page', async () => {
    vi.useFakeTimers()
    const ids = Array.from({ length: 51 }, (_, i) => `p${i}`)
    const results = ids.slice(0, 50).map(id => ({ id, phase: 'done' }))
    const request = stubGateway({ jobId: 'j' }, { job: { phase: 'running', current: 'p0' } }, { job: { phase: 'done', results } })
    const { face } = setup()
    const page = new AbortController()
    const progress = vi.fn()
    const pending = face.updateAll(ids, progress, page.signal).catch(error => error)
    await vi.advanceTimersByTimeAsync(100)
    page.abort()
    await vi.advanceTimersByTimeAsync(1000)
    expect(request).toHaveBeenCalledTimes(3)
    expect(progress).toHaveBeenCalledTimes(1)
    expect(await pending).toMatchObject({ name: 'AbortError' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps landed rows and skips the next submission when the toolbar closes at a batch boundary', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `p${i}`)
    const results = ids.slice(0, 50).map(id => ({ id, phase: 'done' }))
    const request = stubGateway({ jobId: 'j' }, { job: { phase: 'done', results } })
    const { face } = setup()
    const page = new AbortController()
    const { applied, failed } = await face.updateAll(ids, row => { if (row.index === 50) page.abort() }, page.signal)
    expect(request).toHaveBeenCalledTimes(3)
    expect(applied).toEqual(results)
    expect(failed[0]?.error).toContain('not submitted')
  })

  it('aborts in-flight official checks, status and batch updates without replaying writes', async () => {
    vi.useFakeTimers()
    stubOfficialMode()
    const { face, rpcCall } = setup()
    rpcCall.mockImplementation(() => new Promise(() => {}))
    const page = new AbortController()
    const pending = Promise.allSettled([face.checkUpdates(page.signal), face.status(page.signal), face.updateAll(['a', 'b'], undefined, page.signal)])
    await vi.advanceTimersByTimeAsync(10)
    page.abort()
    await vi.advanceTimersByTimeAsync(10)
    expect(rpcCall.mock.calls.map(call => call[1]).sort()).toEqual(['check-updates', 'status', 'update'])
    expect(rpcCall.mock.calls.every(call => call[3].aborted)).toBe(true)
    await pending
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps non-manual restarts exclusive until reconnection or a bounded recovery timeout', async () => {
    vi.useFakeTimers()
    let generation: number | undefined = 1
    const { face, rpcCall } = setup(() => generation)
    const request = vi.fn().mockResolvedValueOnce(Response.json({ official: true }))
      .mockResolvedValueOnce(Response.json({ restart: { mode: 'shell' } }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ official: true }))
      .mockResolvedValueOnce(Response.json({ restart: { mode: 'systemd' } }, { status: 202 }))
    vi.stubGlobal('fetch', request)
    await face.list()
    await expect(face.restart()).resolves.toBe('shell')
    await vi.advanceTimersByTimeAsync(399)
    await expect(face.setEnabled('p1', true)).rejects.toThrow(/restarting/)
    generation = undefined
    await vi.advanceTimersByTimeAsync(1000)
    await expect(face.restart()).rejects.toThrow(/busy/)
    expect(rpcCall).toHaveBeenCalledTimes(1)
    generation = 2
    await expect(face.setEnabled('p1', true)).resolves.toEqual(plugin)
    await expect(face.restart()).resolves.toBe('systemd')
    await expect(face.install('p1')).rejects.toThrow(/restarting/)
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(face.install('p1')).resolves.toEqual(plugin)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('allows writes immediately after restart submission fails', async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ official: true }))
    vi.stubGlobal('fetch', request)
    const { face } = setup()
    await expect(face.restart()).rejects.toThrow('offline')
    await expect(face.setEnabled('p1', false)).resolves.toEqual(plugin)
  })

  it('reports each gateway row once, preserving global progress across batches of 50', async () => {
    vi.useFakeTimers()
    const ids = Array.from({ length: 51 }, (_, i) => `p${i}`)
    const current = { job: { phase: 'running', current: 'p0' } }
    const done = (names: string[]) => ({ job: { phase: 'done', results: names.map(id => ({ id, phase: 'done' })) } })
    const request = stubGateway({ jobId: 'a' }, current, current, done(ids.slice(0, 50)), { jobId: 'b' }, done(['p50']))
    const { face } = setup()
    const change = vi.fn()
    face.onChange(change)
    const progress = vi.fn()
    const result = face.updateAll(ids, progress)
    await vi.advanceTimersByTimeAsync(500)
    expect(progress.mock.calls).toEqual([[{ id: 'p0', index: 1, total: 51 }]])
    expect(request).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(500)
    expect((await result).applied.map(row => row.id)).toEqual(ids)
    expect(progress).toHaveBeenCalledTimes(51)
    expect(progress).toHaveBeenLastCalledWith({ id: 'p50', index: 51, total: 51 })
    expect(request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body))))
      .toEqual([{ ids: ids.slice(0, 50) }, { ids: ['p50'] }])
    expect(change).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retains landed rows and stops later batches on an uncertain gateway submission', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `p${i}`)
    const results = ids.slice(0, 50).map(id => ({ id, phase: 'done' }))
    const request = stubGateway({ jobId: 'j' }, { job: { phase: 'done', results } }, new Error('offline'))
    const { face } = setup()
    const { applied, failed } = await face.updateAll(ids)
    expect(applied).toEqual(results)
    expect(failed).toHaveLength(51)
    expect(failed[0]?.error).toContain('offline')
    expect(failed[50]?.error).toContain('not submitted')
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('keeps verified partial results when a later poll disconnects', async () => {
    vi.useFakeTimers()
    const landed = { id: 'a', phase: 'done', landed: '2.0', restartRequired: true }
    const request = stubGateway({ jobId: 'j' }, { job: { phase: 'running', results: [landed, { id: 'b', phase: 'running' }] } }, new Error('offline'))
    const { face } = setup()
    const change = vi.fn()
    face.onChange(change)
    const result = face.updateAll(['a', 'b']).catch(error => error)
    await vi.advanceTimersByTimeAsync(500)
    expect(await result).toEqual({
      applied: [landed], failed: [{ id: 'b', phase: 'error', error: expect.stringContaining('offline') }],
    })
    expect(change).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('releases change listeners before a disposed batch reports partial results', async () => {
    vi.useFakeTimers()
    const landed = { id: 'a', phase: 'done' }
    stubGateway({ jobId: 'j' }, { job: { phase: 'running', results: [landed, { id: 'b', phase: 'running' }] } })
    const { face, dispose } = setup()
    const change = vi.fn()
    face.onChange(change)
    const pending = face.updateAll(['a', 'b'])
    await vi.advanceTimersByTimeAsync(100)
    dispose()
    expect((await pending).applied).toEqual([landed])
    expect(change).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not switch channels or start a write after a timed-out mode probe', async () => {
    vi.useFakeTimers()
    const request = vi.fn(() => new Promise(() => {}))
    vi.stubGlobal('fetch', request)
    const { face, rpcCall } = setup()
    const result = face.update('p1').catch(error => error)
    await vi.advanceTimersByTimeAsync(7 * 60_000)
    expect(await result).toMatchObject({ message: expect.stringContaining('timed out') })
    expect(rpcCall).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the official writer bounded and skips all later targets after a timeout', async () => {
    vi.useFakeTimers()
    stubOfficialMode()
    const { face, rpcCall } = setup()
    rpcCall.mockImplementationOnce(() => new Promise(() => {}))
    const result = face.updateAll(['a', 'b'])
    await vi.advanceTimersByTimeAsync(7 * 60_000)
    expect(rpcCall).toHaveBeenCalledTimes(1)
    expect(rpcCall.mock.calls[0]?.[3].aborted).toBe(true)
    expect((await result).failed.map(row => row.error)).toEqual([expect.stringContaining('timed out'), expect.stringContaining('not submitted')])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refuses restart while the official writer is active and releases the guard on failure', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ official: true }))
      .mockResolvedValueOnce(Response.json({ restart: { mode: 'manual' } }))
    vi.stubGlobal('fetch', request)
    const { face, rpcCall } = setup()
    await face.list()
    let refuse!: (error: Error) => void
    rpcCall.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject }))
    const pending = face.setEnabled('p1', false)
    await expect(face.restart()).rejects.toThrow(/busy/)
    expect(request).toHaveBeenCalledTimes(1)
    refuse(new Error('offline'))
    await expect(pending).rejects.toThrow('offline')
    await expect(face.restart()).resolves.toBe('manual')
    expect(request).toHaveBeenLastCalledWith('api/plugin-manager/restart', expect.objectContaining({ method: 'POST' }))
  })

  it('blocks every writer and duplicate restarts while the restart POST is pending', async () => {
    let finish!: (body: unknown) => void
    const request = stubGateway(new Promise(resolve => { finish = resolve }), { jobId: 'j' }, { job: { phase: 'done', plugin } })
    const { face } = setup()
    await face.status()
    const pending = face.restart()
    await expect(face.install('p1')).rejects.toThrow(/restarting/)
    await expect(face.update('p1')).rejects.toThrow(/restarting/)
    await expect(face.updateAll(['p1'])).rejects.toThrow(/restarting/)
    await expect(face.uninstall('p1')).rejects.toThrow(/restarting/)
    await expect(face.setEnabled('p1', false)).rejects.toThrow(/restarting/)
    await expect(face.restart()).rejects.toThrow(/busy/)
    expect(request).toHaveBeenCalledTimes(2)
    finish({ restart: { mode: 'manual' } })
    await expect(pending).resolves.toBe('manual')
    await expect(face.install('p1')).resolves.toEqual(plugin)
  })

  it('never updates official packages or duplicate ids in an official batch', async () => {
    stubOfficialMode()
    const { face, rpcCall } = setup()
    const progress = vi.fn()
    const { applied, failed } = await face.updateAll([' p1 ', 'p1', '@DeepSeek-AI/dsh'], progress)
    expect(applied.map(row => row.id)).toEqual(['p1'])
    expect(failed.map(row => row.id)).toEqual(['@DeepSeek-AI/dsh'])
    expect(rpcCall.mock.calls.map(call => call.slice(0, 3))).toEqual([['/plugin-installer', 'update', { id: 'p1' }]])
    expect(progress.mock.calls[0]?.[0]).toMatchObject({ id: 'p1', index: 1 })
  })

  it('continues after an official refusal but stops after a lost reply', async () => {
    stubOfficialMode()
    const { face, rpcCall } = setup()
    rpcCall.mockResolvedValueOnce({ ok: false, error: { code: 'refused', message: 'blocked' } })
      .mockResolvedValueOnce({ ok: true, value: { plugin } }).mockRejectedValueOnce(new Error('offline'))
    const { applied, failed } = await face.updateAll(['a', 'p1', 'b', 'c'])
    expect(applied.map(row => row.id)).toEqual(['p1'])
    expect(failed.map(row => row.id)).toEqual(['a', 'b', 'c'])
    expect(failed[0]?.error).toContain('blocked')
    expect(failed[1]?.error).toContain('offline')
    expect(failed[2]?.error).toContain('not submitted')
    expect(rpcCall).toHaveBeenCalledTimes(3)
  })
})
