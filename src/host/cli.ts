import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, realpathSync } from 'node:fs'
import { dirname, join, posix, win32 } from 'node:path'
import { isSeq, parseAllDocuments } from 'yaml'
import { collectGroupEntryIds, JS_EXPRESSION_TAG } from './rows.ts'
import { createOutputCapture, type OutputCapture } from './console-output.ts'

const DETECT_CHANNELS_TIMEOUT_MS = 30_000
export const MAX_DUMP_CONFIG_BYTES = 512_000

// Resource roots come from Electron or the host entry path; candidates must still exist before use.
function desktopResourceRoots(
  hostEntryPath: string | undefined,
  resourcesPath: string | undefined,
  pathApi: typeof win32,
): string[] {
  const roots: string[] = []
  if (resourcesPath !== undefined && resourcesPath !== '') roots.push(resourcesPath)
  if (hostEntryPath !== undefined && hostEntryPath !== '') {
    let current = pathApi.dirname(hostEntryPath)
    for (let depth = 0; depth < 12; depth += 1) {
      const parent = pathApi.dirname(current)
      if (parent === current) break
      current = parent
      // macOS spells the directory Resources; a false positive only adds a candidate that must exist.
      if (pathApi.basename(current).toLowerCase() === 'resources') {
        roots.push(current)
        break
      }
    }
  }
  return roots
}

function processResourcesPath(): string | undefined {
  const value = (process as unknown as { resourcesPath?: unknown }).resourcesPath
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function findDshBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  exists: (path: string) => boolean = existsSync,
  hostEntryPath: string | undefined = process.argv[1],
  resourcesPath: string | undefined = processResourcesPath(),
): string | null {
  const candidates: string[] = []
  const separator = platform === 'win32' ? ';' : ':'
  const pathApi = platform === 'win32' ? win32 : posix
  for (const dir of (env.PATH ?? '').split(separator)) {
    if (dir === '') continue
    if (platform === 'win32') {
      candidates.push(`${dir}\\dsh.cmd`, `${dir}\\dsh.exe`)
    } else {
      candidates.push(`${dir}/dsh`)
    }
  }
  // A wrapper or npx launch may omit node_modules/.bin from PATH, so probe ancestors of the host entry.
  if (hostEntryPath !== undefined && hostEntryPath !== '') {
    let current = pathApi.dirname(hostEntryPath)
    for (let depth = 0; depth < 10; depth += 1) {
      const binDir = pathApi.join(current, 'node_modules', '.bin')
      if (platform === 'win32') candidates.push(pathApi.join(binDir, 'dsh.cmd'), pathApi.join(binDir, 'dsh.exe'))
      else candidates.push(pathApi.join(binDir, 'dsh'))
      const parent = pathApi.dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  if (platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/dsh', '/usr/local/bin/dsh')
  }
  // Desktop and package layouts keep the CLI beside their own files; stripped .bin shims leave lib/bin.js launchable.
  if (hostEntryPath !== undefined && hostEntryPath !== '') {
    const entryDir = pathApi.dirname(hostEntryPath)
    const packageRoot = pathApi.dirname(entryDir)
    candidates.push(pathApi.join(packageRoot, 'lib', 'bin.js'))
  }
  // Packaged Desktop keeps its CLI in a sibling resource tree that is absent from the host PATH.
  for (const root of desktopResourceRoots(hostEntryPath, resourcesPath, pathApi)) {
    const cliBin = pathApi.join(root, 'runtime', 'cli', 'bin')
    if (platform === 'win32') {
      candidates.push(pathApi.join(cliBin, 'dsh.cmd'), pathApi.join(cliBin, 'dsh.exe'))
    } else {
      candidates.push(pathApi.join(cliBin, 'dsh'))
    }
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return null
}

const HOST_PROBE_DEPTH = 16

function realpathOf(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

// Official bundles may be mounted from the DSH installation rather than a profile copy, so resolve through the CLI entry.
export function hostBundleDir(
  binary: string | null,
  name: string,
  exists: (path: string) => boolean = existsSync,
  resolveReal: (path: string) => string | undefined = realpathOf,
): string | undefined {
  if (binary === null || binary === '') return undefined
  const segments = name.split('/')
  let current = dirname(resolveReal(binary) ?? binary)
  for (let depth = 0; depth < HOST_PROBE_DEPTH; depth += 1) {
    for (const modules of [join(current, 'node_modules'), join(current, 'lib', 'node_modules')]) {
      const dir = join(modules, ...segments)
      if (exists(join(dir, 'package.json'))) return dir
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

// Decode once because Windows console bytes may straddle reads and use an OEM code page.
export function capture(chunk: Buffer, buffer: OutputCapture): void {
  buffer.push(chunk)
}

const SHEBANG_PROBE_BYTES = 256

export function readFileHead(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(SHEBANG_PROBE_BYTES)
    const read = readSync(fd, buffer, 0, SHEBANG_PROBE_BYTES, 0)
    return buffer.subarray(0, read).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
      }
    }
  }
}

// A Node shebang resolves node through PATH, which a GUI-launched host may not provide.
export function isNodeScript(path: string, readHead: (path: string) => string | undefined = readFileHead): boolean {
  if (/\.(?:c|m)?js$/i.test(path)) return true
  const head = readHead(path)
  if (head === undefined) return false
  const firstLine = head.split('\n', 1)[0] ?? ''
  return /^#!.*\bnode\b/.test(firstLine)
}

// Run Node scripts through a concrete interpreter and avoid cmd.exe parsing for paths with spaces.
export function dshSpawnCommand(
  binary: string,
  platform: string = process.platform,
  localNodeExists: (path: string) => boolean = existsSync,
  binJsExists: (path: string) => boolean = existsSync,
  readHead: (path: string) => string | undefined = readFileHead,
): { command: string; argsPrefix: string[] } {
  if (platform !== 'win32') {
    if (!isNodeScript(binary, readHead)) return { command: binary, argsPrefix: [] }
    const sibling = posix.join(posix.dirname(binary), 'node')
    return { command: localNodeExists(sibling) ? sibling : process.execPath, argsPrefix: [binary] }
  }
  // Parse Windows candidates with win32 semantics even when the probing host is POSIX.
  const dir = win32.dirname(binary)
  const localNode = win32.join(dir, 'node.exe')
  // The packaged host runs under its bundled Node, so process.execPath can execute bin.js.
  if (win32.basename(binary).toLowerCase() === 'bin.js') {
    return { command: process.execPath, argsPrefix: [binary] }
  }
  // Probe both npm-global and npx layouts for the package behind a Windows shim.
  const binJsCandidates = [
    win32.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    win32.join(dir, '..', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  ]
  const binJs = binJsCandidates.find((candidate) => binJsExists(candidate))
  if (binJs === undefined) return { command: binary, argsPrefix: [] }
  return { command: localNodeExists(localNode) ? localNode : process.execPath, argsPrefix: [binJs] }
}

const WINDOWS_ROOT_FALLBACK = 'C:\\Windows'

// Windows environment variable names are case-insensitive, and launchers may use different spellings.
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const wanted = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.trim() === '') continue
    if (key.toUpperCase() === wanted) return value
  }
  return undefined
}

// Resolve cmd.exe from the environment because a GUI host PATH may omit system directories.
export function windowsCmdPath(env: NodeJS.ProcessEnv = process.env): string {
  const comSpec = envValue(env, 'ComSpec')
  if (comSpec !== undefined) return comSpec
  const root = envValue(env, 'SystemRoot') ?? envValue(env, 'windir') ?? WINDOWS_ROOT_FALLBACK
  return win32.join(root, 'System32', 'cmd.exe')
}

// Reject shell metacharacters before building the trusted .cmd shim command line.
export function windowsCmdShimArgs(binary: string, args: readonly string[]): string[] {
  const unsafe = /[&|<>"'`%!\n\r\0]/
  if (/["%\n\r\0]/.test(binary) || args.some(arg => unsafe.test(arg))) {
    throw new Error('plugin-manager: unsafe Windows command argument')
  }
  const commandLine = `""${binary}" ${args.map(arg => `"${arg}"`).join(' ')}"`
  return ['/d', '/s', '/c', commandLine]
}

// Collapse PATH case variants so the child keeps the system directories.
export function withPrependedPath(
  env: NodeJS.ProcessEnv,
  dir: string,
  platform: string = process.platform,
): NodeJS.ProcessEnv {
  const separator = platform === 'win32' ? ';' : ':'
  const pathKeys = Object.keys(env).filter(key => key.toUpperCase() === 'PATH')
  const current = pathKeys.map(key => env[key]).find(value => value !== undefined && value !== '') ?? ''
  const next: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== 'PATH') next[key] = value
  }
  next.PATH = current === '' ? dir : `${dir}${separator}${current}`
  return next
}

// A failed spawn may emit error without close, so callers need a synthetic exit code.
export const SPAWN_FAILURE_EXIT_CODE = -1

const KILL_GRACE_MS = 5_000
const GUARDED_EXITS = new WeakMap<ChildProcess, ChildExit | undefined>()

function isSpawnFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const syscall = (error as { syscall?: unknown }).syscall
  return typeof syscall === 'string' && syscall.startsWith('spawn')
}

function spawnFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return 'plugin-manager: 无法启动子进程（' + message + '）'
}

// An unhandled ChildProcess error crashes the host; record it and synthesize close when no process started.
export function guardSpawnFailure(child: ChildProcess): ChildProcess {
  if (GUARDED_EXITS.has(child)) return child
  GUARDED_EXITS.set(child, undefined)
  child.once('close', code => {
    if (!GUARDED_EXITS.get(child)) GUARDED_EXITS.set(child, { code })
  })
  child.on('error', (error: unknown) => {
    if (GUARDED_EXITS.get(child) || !isSpawnFailure(error)) return
    GUARDED_EXITS.set(child, { code: SPAWN_FAILURE_EXIT_CODE, spawnError: spawnFailureText(error) })
    child.emit('close', SPAWN_FAILURE_EXIT_CODE, null)
  })
  return child
}

export interface ChildExit {
  code: number | null
  spawnError?: string
}

export async function awaitChildExit(child: ChildProcess, timeoutMs?: number): Promise<ChildExit> {
  const closed = GUARDED_EXITS.get(child)
  if (closed) return closed
  return new Promise<ChildExit>(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let failure: string | undefined
    let settled = false
    function finish(code: number | null): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off?.('close', finish)
      child.off?.('error', onError)
      const spawnError = failure ?? GUARDED_EXITS.get(child)?.spawnError
      const exit = spawnError === undefined ? { code } : { code: SPAWN_FAILURE_EXIT_CODE, spawnError }
      if (GUARDED_EXITS.has(child)) GUARDED_EXITS.set(child, exit)
      resolve(exit)
    }
    function onError(error: unknown): void {
      // A failed signal does not mean the process exited. Keep the escalation timer armed.
      if (failure !== undefined) {
        failure += `（${error instanceof Error ? error.message : String(error)}）`
        return
      }
      failure = spawnFailureText(error)
      finish(SPAWN_FAILURE_EXIT_CODE)
    }
    function release(): void {
      // An inherited pipe can outlive the CLI and prevent close even after SIGKILL.
      child.stdout?.destroy?.()
      child.stderr?.destroy?.()
      child.unref?.()
      finish(SPAWN_FAILURE_EXIT_CODE)
    }
    function stop(force: boolean): void {
      failure ??= 'plugin-manager: 子进程执行超时'
      if (child.exitCode != null || child.signalCode != null) return release()
      timer = setTimeout(force ? release : () => stop(true), KILL_GRACE_MS)
      try {
        if (force) child.kill('SIGKILL')
        else child.kill()
      } catch (error) {
        onError(error)
      }
    }
    if (timeoutMs !== undefined) timer = setTimeout(() => stop(false), timeoutMs)
    child.on('error', onError)
    child.on('close', finish)
  })
}

export async function awaitCliExit(
  child: ChildProcess,
  output: OutputCapture,
  timeoutMs?: number,
): Promise<number | null> {
  const exit = await awaitChildExit(child, timeoutMs)
  if (exit.spawnError !== undefined) capture(Buffer.from(exit.spawnError + '\n'), output)
  return exit.code
}

// Put the CLI directory first on the child PATH so its node, pnpm and npx resolve beside it.
export function spawnDsh(binary: string, args: string[], env: NodeJS.ProcessEnv) {
  const { command, argsPrefix } = dshSpawnCommand(binary)
  const pathApi = process.platform === 'win32' ? win32 : posix
  const childEnv = withPrependedPath(env, pathApi.dirname(binary))
  if (process.platform === 'win32' && command.toLowerCase().endsWith('.cmd')) {
    return guardSpawnFailure(spawn(windowsCmdPath(env), windowsCmdShimArgs(command, args), {
      env: childEnv,
      windowsVerbatimArguments: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }))
  }
  return guardSpawnFailure(spawn(command, [...argsPrefix, ...args], {
    env: command === process.execPath ? { ...childEnv, ELECTRON_RUN_AS_NODE: '1' } : childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  }))
}

// Require a real id row; a substring probe false-positives on unrelated entries.
const OFFICIAL_INSTALLER_PATTERN = /^\s*-?\s*id:\s*['"]?plugin-(?:installer|control)['"]?\s*$/m

export function composedEntryIdsOf(dump: string): Set<string> | undefined {
  if (dump.includes('\uFFFD')) return undefined
  const ids = new Set<string>()
  try {
    // Pruning needs all layers: a partial set could erase a live override.
    for (const document of parseAllDocuments(dump, { customTags: [JS_EXPRESSION_TAG], prettyErrors: false })) {
      if (document.errors.length || document.warnings.length || !isSeq(document.contents)) return undefined
      collectGroupEntryIds(document.contents, ids)
    }
  } catch {
    return undefined
  }
  return ids.size === 0 ? undefined : ids
}

// Detect official channels from the composed boot dump because runtime registration is not visible to the browser.
export async function detectOfficialChannels(
  binary: string,
  profileName: string,
  env: NodeJS.ProcessEnv = process.env,
  spawnImpl: typeof spawnDsh = spawnDsh,
): Promise<boolean> {
  const output = createOutputCapture(MAX_DUMP_CONFIG_BYTES)
  const child = spawnImpl(binary, ['--profile', profileName, '--dump-config'], env)
  child.stdout?.on('data', (chunk: Buffer) => { capture(chunk, output) })
  child.stderr?.on('data', (chunk: Buffer) => { capture(chunk, output) })
  const code = await awaitCliExit(child, output, DETECT_CHANNELS_TIMEOUT_MS)
  if (code !== 0) return false
  return OFFICIAL_INSTALLER_PATTERN.test(output.read())
}
