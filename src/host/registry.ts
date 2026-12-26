import semver from 'semver'
import { asJsonObject, withIdentityEncoding } from './http.ts'

const REGISTRY_TIMEOUT_MS = 30_000
const REGISTRY_FETCH_CONCURRENCY = 6

export interface RegistryVersionManifest {
  version: string
  // Registry manifest fields are untrusted until parsed.
  dsh?: unknown
  engines?: unknown
  peerDependencies?: unknown
}

export type FetchManifest = (name: string) => Promise<RegistryVersionManifest | undefined>

export function isValidNpmPackageName(name: string): boolean {
  if (name.length === 0 || name.length > 214) return false
  if (name.startsWith('.') || name.startsWith('_') || name.startsWith('-')) return false
  if (name.includes('..') || name.includes('\\')) return false
  return /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i.test(name)
}

export function isDirectRegistrySpec(spec: string): boolean {
  return spec.trim() !== '' && (semver.validRange(spec) !== null || /^[a-z0-9_~][a-z0-9._~-]*$/i.test(spec))
}

// A missing release (undefined) can be skipped; an unreachable registry (null) cannot confirm freshness.
type LookupResult = RegistryVersionManifest | undefined | null

export async function lookupManifest(name: string, fetchManifest: FetchManifest): Promise<LookupResult> {
  if (!isValidNpmPackageName(name)) return undefined
  try {
    return await fetchManifest(name)
  } catch {
    return null
  }
}

export async function prefetchManifests(
  names: readonly string[],
  fetchManifest: FetchManifest,
): Promise<Map<string, LookupResult>> {
  const unique = [...new Set(names)]
  const results = new Map<string, LookupResult>()
  let cursor = 0
  const workers = Array.from({ length: Math.min(REGISTRY_FETCH_CONCURRENCY, unique.length) }, async () => {
    while (cursor < unique.length) {
      const current = unique[cursor]
      cursor += 1
      if (current === undefined) break
      results.set(current, await lookupManifest(current, fetchManifest))
    }
  })
  await Promise.all(workers)
  return results
}

// /<name>/latest carries version and compatibility metadata in one request.
export async function fetchRegistryManifest(name: string): Promise<RegistryVersionManifest | undefined> {
  if (!isValidNpmPackageName(name)) return undefined
  const slash = name.indexOf('/')
  const encoded = name.startsWith('@') && slash > 1
    ? `@${encodeURIComponent(name.slice(1, slash))}%2F${encodeURIComponent(name.slice(slash + 1))}`
    : encodeURIComponent(name)
  const response = await fetch(`https://registry.npmjs.org/${encoded}/latest`, withIdentityEncoding({
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  }))
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`registry HTTP ${response.status}`)
  const body = asJsonObject(await response.json())
  if (typeof body?.version !== 'string') throw new Error('invalid registry manifest')
  const { version, dsh, engines, peerDependencies } = body
  return { version, dsh, engines, peerDependencies }
}
