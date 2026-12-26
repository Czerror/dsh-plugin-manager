// Host-only: evaluate the full semver range as the boot gate does, keeping semver out of the browser.

import semver from 'semver'

// Only host-too-low was compared; unverifiable must not be described as an outdated host.
export type DshCompatibility =
  | { verdict: 'satisfied' }
  | { verdict: 'host-too-low' }
  | { verdict: 'unverifiable' }

export function evaluateDshCompatibility(host: string, range: string): DshCompatibility {
  // semver treats an empty range as '*', but an absent declaration is unverifiable.
  if (range.trim() === '') return { verdict: 'unverifiable' }
  if (semver.validRange(range) === null) return { verdict: 'unverifiable' }
  // semver.satisfies returns false for an invalid host, so reject it before comparing.
  if (semver.valid(host) === null) return { verdict: 'unverifiable' }
  return semver.satisfies(host, range, { includePrerelease: true })
    ? { verdict: 'satisfied' }
    : { verdict: 'host-too-low' }
}

// Fail closed on unverifiable compatibility, but report hostVersion only after a real failed comparison.
export function compatibilityOf(hostVersion: string | undefined, requiresDsh: string) {
  if (hostVersion === undefined) return { requiresDsh, compatible: false }
  const compatibility = evaluateDshCompatibility(hostVersion, requiresDsh)
  // An unverifiable requirement is blocked but must not be described as below the minimum.
  if (compatibility.verdict === 'unverifiable') return { requiresDsh, compatible: false }
  return { requiresDsh, hostVersion, compatible: compatibility.verdict === 'satisfied' }
}
