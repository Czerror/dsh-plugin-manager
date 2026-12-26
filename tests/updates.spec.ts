import { describe, expect, it } from 'vitest'
import { ignoredUpdates, partitionUpdates, unignoredUpdates } from '../src/core/updates.ts'

describe('update partitioning', () => {
  const offer = { id: 'a', current: '1', latest: '2' }

  it('lets one eligible migration cover its exact direct target without hiding an ignored migration', () => {
    const upgrade = { id: 'current', current: '1', latest: '2' }
    const migration = { ...offer, kind: 'migrate' as const, target: 'current', targetVersion: '2' }
    for (const rows of [[upgrade, migration], [migration, upgrade]]) {
      expect(partitionUpdates(rows, []).pending).toEqual([migration])
      expect(partitionUpdates(rows, [{ id: 'a', version: '2' }]).pending).toEqual([upgrade])
    }
    expect(partitionUpdates([{ ...migration, compatible: false }, upgrade], []).pending).toEqual([upgrade])
    expect(partitionUpdates([migration, { ...upgrade, latest: '3' }], []).pending).toHaveLength(2)
  })

  it('never queues case variants of the official scope or excludes lookalike scopes', () => {
    const official = { ...offer, id: '@DeepSeek-AI/example' }
    const other = { ...offer, id: '@deepseek-ai-extra/example' }
    expect(partitionUpdates([official, other], []).pending).toEqual([other])
  })

  it('does not rescan ignored versions for every offer in either public filter', () => {
    let reads = 0
    const ignored = [{ get id() { reads += 1; return 'a' }, version: '1' }]
    const rows = Array.from({ length: 32 }, () => offer)
    expect(unignoredUpdates(rows, ignored)).toEqual(rows)
    expect(ignoredUpdates(rows, ignored)).toEqual([])
    expect(reads).toBeLessThanOrEqual(2)
  })

  it('keeps order and exact version pairs but queues only eligible third-party rows', () => {
    const newer = { ...offer, latest: '3' }
    const blocked = { ...offer, id: 'blocked', compatible: false }
    const official = { ...offer, id: '@deepseek-ai/example' }
    const scoped = { ...offer, id: 'a@b' }
    const rows = [blocked, offer, scoped, official, newer]
    const ignored = [{ id: 'a', version: '2' }, { id: 'a', version: 'b@2' }]
    expect(partitionUpdates(rows, ignored)).toEqual({
      visibleRows: [blocked, scoped, official, newer],
      ignoredRows: [offer],
      pending: [scoped, newer],
    })
  })
})
