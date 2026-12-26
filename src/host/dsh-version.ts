import semver from 'semver'
import { awaitCliExit, findDshBinary, spawnDsh } from './cli.ts'
import { createOutputCapture } from './console-output.ts'
import { readManifestVersion } from './profile.ts'

const VERSION_TIMEOUT_MS = 10_000
const VERSION_MAX_OUTPUT_BYTES = 4_096
const VERSION_PROBE_TTL_MS = 5 * 60_000
const VERSION_PROBE_COOLDOWN_MS = 60_000

// The CLI probe is a fallback because packaged Desktop may expose no reachable dsh binary.
async function probeDshVersion(cliAvailable: () => boolean): Promise<string | undefined> {
  if (!cliAvailable()) return undefined
  const binary = findDshBinary()
  if (binary === null) return undefined
  const output = createOutputCapture(VERSION_MAX_OUTPUT_BYTES)
  const child = spawnDsh(binary, ['--version'], process.env)
  child.stdout?.on('data', (chunk: Buffer) => output.push(chunk))
  child.stderr?.on('data', (chunk: Buffer) => output.push(chunk))
  // Escalate a stuck probe once and settle on spawn failure so endpoints cannot hang forever.
  const code = await awaitCliExit(child, output, VERSION_TIMEOUT_MS)
  if (code !== 0) return undefined
  const version = output.read().trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  return semver.valid(version) === null ? undefined : version
}

export function createDshVersionResolver(cliAvailable: () => boolean, installAnchor?: string) {
  // Cache only CLI probe results; the installation manifest is cheap and authoritative, so read it each time.
  let cached: string | undefined
  let expiresAt = 0
  let pending: Promise<string | undefined> | undefined
  return (): Promise<string | undefined> => {
    const installed = installAnchor === undefined ? undefined : readManifestVersion(installAnchor)
    if (installed !== undefined) return Promise.resolve(installed)
    if (Date.now() < expiresAt) return Promise.resolve(cached)
    pending ??= probeDshVersion(cliAvailable)
      .catch(() => undefined)
      .then(version => {
        cached = version
        expiresAt = Date.now() + (version === undefined ? VERSION_PROBE_COOLDOWN_MS : VERSION_PROBE_TTL_MS)
        pending = undefined
        return version
      })
    return pending
  }
}
