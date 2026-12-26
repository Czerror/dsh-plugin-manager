import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  awaitCliExit,
  CliGateway,
  detectOfficialChannels,
  guardSpawnFailure,
  SPAWN_FAILURE_EXIT_CODE,
  spawnDsh,
  windowsCmdPath,
} from '../src/host/gateway.ts'
import { createOutputCapture } from '../src/host/console-output.ts'
import type { ProfileFacts } from '../src/host/profile.ts'
import { startRelaunchHelper } from '../src/host/restart.ts'

const MISSING_BINARY = 'dsh-missing-cli-1857'

const uncaught: string[] = []
const recordUncaught = (error: unknown): void => {
  uncaught.push(error instanceof Error ? error.message : String(error))
}

beforeEach(() => {
  uncaught.length = 0
  process.on('uncaughtException', recordUncaught)
})

afterEach(() => {
  process.off('uncaughtException', recordUncaught)
})

describe('windowsCmdPath', () => {
  it('operator gets the ComSpec path when the host exports one (issue #1857)', () => {
    // Given a Windows environment that exports ComSpec, as every Windows host does
    const env = { ComSpec: 'D:\\Tools\\cmd.exe', SystemRoot: 'C:\\Windows' }

    // When the command processor is resolved for a .cmd shim spawn
    const resolved = windowsCmdPath(env)

    // Then it is that exact path, never a PATH lookup of the bare name
    expect(resolved).toBe('D:\\Tools\\cmd.exe')
  })

  it('operator gets the ComSpec path whatever spelling the environment uses', () => {
    // Given a launcher that wrote the variable in lower case
    const env = { comspec: 'D:\\Tools\\cmd.exe' }

    // When it is resolved, Then the value still wins over the system root
    // When it is resolved, Then the value still wins over the system root
    expect(windowsCmdPath(env)).toBe('D:\\Tools\\cmd.exe')
  })

  it('operator gets a SystemRoot-derived cmd.exe when ComSpec is blank', () => {
    // Given a PATH-starved host whose ComSpec was cleared but whose system root survived
    const env = { ComSpec: '   ', SystemRoot: 'C:\\Windows' }

    // When the command processor is resolved
    const resolved = windowsCmdPath(env)

    // Then it is the real binary under that root, not a name for PATH to find
    expect(resolved).toBe('C:\\Windows\\System32\\cmd.exe')
  })

  it('operator gets a windir-derived cmd.exe when SystemRoot is missing', () => {
    // Given an environment that spells the system root only as windir
    // When the command processor is resolved
    const resolved = windowsCmdPath({ windir: 'D:\\Windows' })

    // Then the command processor resolves under that root
    expect(resolved).toBe('D:\\Windows\\System32\\cmd.exe')
  })

  it('operator gets the conventional Windows cmd.exe when the environment names no root', () => {
    // Given an environment stripped of every Windows path variable
    // When the command processor is resolved, Then the conventional location is used
    // When the command processor is resolved, Then the conventional location is used
    expect(windowsCmdPath({ PATH: 'D:\\Tools' })).toBe('C:\\Windows\\System32\\cmd.exe')
  })
})

describe('spawn failure settlement', () => {
  it('operator sees a failed exit and a readable reason when the CLI cannot be spawned (issue #1857)', async () => {
    // Given a CLI name that resolves to nothing on this host
    const output = createOutputCapture(4096)

    // When the gateway spawns it and waits for the run to end
    const child = spawnDsh(MISSING_BINARY, ['--version'], {})
    const code = await awaitCliExit(child, output)

    // Then the run settles as a failure carrying the spawn error
    expect(code).toBe(SPAWN_FAILURE_EXIT_CODE)
    expect(output.read()).toContain('ENOENT')
  })

  it('operator keeps the dsh host alive when the CLI cannot be spawned', async () => {
    // Given the same impossible CLI name, spawned through the gateway
    const output = createOutputCapture(4096)

    // When the run settles
    await awaitCliExit(spawnDsh(MISSING_BINARY, ['--version'], {}), output)

    // Then the spawn failure never reached the host as an uncaught exception
    expect(uncaught).toEqual([])
  })

  it('operator waiting only for close is settled instead of hanging forever', async () => {
    // Given a guarded child for a name that cannot be spawned, and the pre-fix
    const child = guardSpawnFailure(spawnDsh(MISSING_BINARY, ['--version'], {}))

    // When that caller waits
    const code = await new Promise<number | null>(resolve => { child.on('close', resolve) })

    // Then it is settled with the guard's own failure exit rather than never
    expect(code).toBe(SPAWN_FAILURE_EXIT_CODE)
    expect(uncaught).toEqual([])
  })

  it('operator still gets a channel verdict when the probe CLI cannot be spawned', async () => {
    // Given a boot-dump probe whose CLI does not exist, run through the real spawn
    // When the official installer channels are detected
    const official = await detectOfficialChannels(MISSING_BINARY, 'web', {}, spawnDsh)

    // Then the probe degrades to 'no official channels' instead of throwing
    expect(official).toBe(false)
    expect(uncaught).toEqual([])
  })
})

describe('CLI timeout and settlement', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function fakeChild() {
    return Object.assign(new EventEmitter() as ChildProcess, { kill: vi.fn(), unref: vi.fn() })
  }

  it('escalates once and releases a stuck child even if close never arrives', async () => {
    const child = fakeChild()
    const destroy = vi.fn()
    Object.assign(child, { stdout: { destroy }, stderr: { destroy } })
    const output = createOutputCapture(4096)
    const settled = vi.fn()
    void awaitCliExit(child, output, 100).then(settled)
    await vi.advanceTimersByTimeAsync(100)
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(settled).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()
    expect(child.kill.mock.calls).toEqual([[], ['SIGKILL']])
    expect(settled).toHaveBeenCalledWith(SPAWN_FAILURE_EXIT_CODE)
    expect(output.read()).toContain('超时')
    expect(child.unref).toHaveBeenCalledOnce()
    expect(destroy).toHaveBeenCalledTimes(2)
    expect(child.listenerCount('close')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not accept exit zero or escalate after a synchronous timeout close', async () => {
    const child = fakeChild()
    child.kill.mockImplementation(() => child.emit('close', 0))
    const result = awaitCliExit(child, createOutputCapture(4096), 100)
    await vi.runAllTimersAsync()
    expect(await result).toBe(SPAWN_FAILURE_EXIT_CODE)
    expect(child.kill).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not signal a CLI that exited while an inherited pipe was still open', async () => {
    const child = Object.assign(fakeChild(), { exitCode: 0 })
    const result = awaitCliExit(child, createOutputCapture(4096), 100)
    await vi.runAllTimersAsync()
    expect(await result).toBe(SPAWN_FAILURE_EXIT_CODE)
    expect(child.kill).not.toHaveBeenCalled()
    expect(child.unref).toHaveBeenCalledOnce()
  })

  it('keeps the first failure and cancels the timer before a late close', async () => {
    const child = fakeChild()
    const output = createOutputCapture(4096)
    const result = awaitCliExit(child, output, 100)
    child.emit('error', new Error('spawn refused'))
    child.emit('close', 0)
    expect(await result).toBe(SPAWN_FAILURE_EXIT_CODE)
    expect(output.read()).toContain('spawn refused')
    expect(child.listenerCount('close')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still escalates if SIGTERM throws, and stops waiting on SIGKILL close', async () => {
    const child = fakeChild()
    child.kill.mockImplementationOnce(() => { throw new Error('EPERM') })
      .mockImplementationOnce(() => child.emit('close', null))
    const output = createOutputCapture(4096)
    const result = awaitCliExit(child, output, 100)
    await vi.runAllTimersAsync()
    expect(await result).toBe(SPAWN_FAILURE_EXIT_CODE)
    expect(child.kill).toHaveBeenLastCalledWith('SIGKILL')
    expect(output.read()).toContain('EPERM')
    expect(child.unref).not.toHaveBeenCalled()
  })

  it('observes a guarded spawn failure even when the caller attaches late', async () => {
    const child = guardSpawnFailure(fakeChild())
    child.emit('error', Object.assign(new Error('ENOENT'), { syscall: 'spawn dsh' }))
    const output = createOutputCapture(4096)
    const result = awaitCliExit(child, output, 100)
    child.emit('close', 0)
    expect(await result).toBe(SPAWN_FAILURE_EXIT_CODE)
    expect(output.read()).toContain('ENOENT')
    expect(vi.getTimerCount()).toBe(0)
  })
})

function makeProfile(): { facts: ProfileFacts; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-manager-spawn-failure-'))
  const profileDir = join(dir, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(
    join(profileDir, 'package.json'),
    JSON.stringify({ name: 'dsh-profile-web', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }),
  )
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '# layer\n[]\n')
  return {
    facts: {
      profileName: 'web',
      profileDir,
      patchPath: join(profileDir, 'cordis.patch.yml'),
      packageJsonPath: join(profileDir, 'package.json'),
    },
    dir,
  }
}

describe('CliGateway install without a spawnable CLI', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('operator reads why the install failed instead of losing the host', async () => {
    // Given a profile whose CLI resolves to a name nothing can spawn
    const { facts, dir } = makeProfile()
    tempDirs.push(dir)
    const gateway = new CliGateway(facts, {} as NodeJS.ProcessEnv, {
      spawnImpl: spawnDsh,
      findBinary: () => MISSING_BINARY,
    })

    // When an install is requested
    const { jobId } = gateway.install('dsh-nonexistent-package-zzz9')

    // Then the job settles as an error naming the spawn failure
    const job = await vi.waitFor(() => {
      const current = gateway.status(jobId)
      if (current === undefined || current.phase === 'running') throw new Error('job is still running')
      return current
    })
    expect(job.phase).toBe('error')
    expect(job.error).toContain('ENOENT')
    expect(uncaught).toEqual([])
  })
})

describe('relaunch helper', () => {
  it('operator sees why the relaunch helper could not start, and the host stays up', async () => {
    // Given a restart command whose interpreter path does not exist
    const dir = mkdtempSync(join(tmpdir(), 'plugin-manager-restart-1857-'))
    const logPath = join(dir, 'plugin-manager-restart.log')

    // When the detached helper is started
    const started = startRelaunchHelper(
      { execPath: join(dir, 'missing-host-interpreter'), argv: [], cwd: dir, env: process.env },
      logPath,
    )

    // Then no helper was created, the journal records the reason, and the host survived
    await vi.waitFor(() => {
      expect(readFileSync(logPath, 'utf8')).toContain('helper spawn error')
    })
    expect(started).toBe(false)
    expect(uncaught).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })
})
