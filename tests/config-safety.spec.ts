import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readPatchText, readProfileManifest, reorderProfileBundle, resolveProfile, stripProfileBundles, type ProfileFacts } from '../src/host/profile.ts'
import { writePatchAtomic } from '../src/host/rows.ts'
import { claimedEntryRowsOf, findRowOwner, snapshotGateway } from '../src/host/state.ts'

let home: string
let facts: ProfileFacts

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-config-'))
  facts = resolveProfile(['--profile', 'web'], { DSH_HOME: home })
  mkdirSync(facts.profileDir, { recursive: true })
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

const manifest = JSON.stringify({ dsh: { profile: { bundles: ['a', 'b'] } }, dependencies: { a: '*', b: '*' }, custom: { x: 1 } })

describe('profile writes', () => {
  it.each(['patch', 'strip', 'reorder'])('keeps the original when the %s backup fails', async kind => {
    const file = kind === 'patch' ? facts.patchPath : facts.packageJsonPath
    const original = kind === 'patch' ? '[]\n' : manifest
    writeFileSync(file, original)
    mkdirSync(`${file}.bak-plugin-manager`)
    const write = kind === 'patch' ? writePatchAtomic(file, '- id: x\n')
      : kind === 'strip' ? stripProfileBundles(file, ['a']) : reorderProfileBundle(file, 'b', 0)
    await expect(write).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe(original)
    expect(readdirSync(facts.profileDir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('creates a missing patch once and rejects a stale source without touching its backup', async () => {
    const file = facts.patchPath
    const original = await readPatchText(file)
    await writePatchAtomic(file, '- id: x\n', original)
    expect(existsSync(`${file}.bak-plugin-manager`)).toBe(false)
    await expect(writePatchAtomic(file, '[]\n', original)).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe('- id: x\n')
    expect(existsSync(`${file}.bak-plugin-manager`)).toBe(false)
  })

  it('preserves file permissions and the previous bytes on replacement', async () => {
    const file = facts.patchPath
    const original = '\uFEFF- id: original\n'
    writeFileSync(file, original, { mode: 0o640 })
    const mode = statSync(file).mode & 0o777
    await writePatchAtomic(file, '- id: changed\n', await readPatchText(file))
    expect(readFileSync(file, 'utf8')).toBe('\uFEFF- id: changed\n')
    expect(statSync(file).mode & 0o777).toBe(mode)
    expect(readFileSync(`${file}.bak-plugin-manager`, 'utf8')).toBe(original)
  })

  it('does not reformat a manifest or replace a backup if the bundle order is unchanged', async () => {
    const file = facts.packageJsonPath
    writeFileSync(file, manifest)
    writeFileSync(`${file}.bak-plugin-manager`, 'previous')
    await reorderProfileBundle(file, 'a', 0)
    await stripProfileBundles(file, ['absent'])
    expect(readFileSync(file, 'utf8')).toBe(manifest)
    expect(readFileSync(`${file}.bak-plugin-manager`, 'utf8')).toBe('previous')
  })

  it('retains the BOM, custom fields and unrelated temporary file when moving a bundle', async () => {
    const file = facts.packageJsonPath
    const original = '\uFEFF' + manifest
    writeFileSync(file, original)
    writeFileSync(`${file}.tmp`, 'unrelated')
    await reorderProfileBundle(file, 'b', 0)
    expect(readFileSync(`${file}.bak-plugin-manager`, 'utf8')).toBe(original)
    expect(readFileSync(`${file}.tmp`, 'utf8')).toBe('unrelated')
    const next = readFileSync(file, 'utf8')
    expect(next[0]).toBe('\uFEFF')
    expect(JSON.parse(next.slice(1))).toMatchObject({ dsh: { profile: { bundles: ['b', 'a'] } }, custom: { x: 1 } })
  })

  it.each([
    '[]', '{"dependencies":null}', '{"dependencies":[]}', '{"dependencies":{"a":3}}',
    '{"dependencies":{"../outside":"*"}}', '{"dsh":false}', '{"dsh":{"profile":null}}',
    '{"dsh":{"profile":{"bundles":{}}}}', '{"dsh":{"profile":{"bundles":["a",null]}}}',
  ])('refuses to read or rewrite an invalid manifest: %s', async original => {
    const file = facts.packageJsonPath
    writeFileSync(file, original)
    await expect(readProfileManifest(file)).rejects.toThrow()
    await expect(reorderProfileBundle(file, 'a', 0)).rejects.toThrow()
    await expect(stripProfileBundles(file, ['a'])).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe(original)
    expect(existsSync(`${file}.bak-plugin-manager`)).toBe(false)
  })

  it('accepts an empty initial manifest without inheriting synthetic dependencies', async () => {
    writeFileSync(facts.packageJsonPath, '{}')
    const actual = await readProfileManifest(facts.packageJsonPath)
    expect(actual).toEqual({ bundles: [], dependencies: {} })
    expect(actual.dependencies['constructor']).toBeUndefined()
  })
})

describe('entry ownership', () => {
  function bundle(name: string, text: string): void {
    const dir = join(facts.profileDir, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'cordis.patch.yml'), text)
  }

  it('rejects a package path outside node_modules and duplicate insert IDs', async () => {
    await expect(claimedEntryRowsOf(facts, '../outside')).rejects.toThrow()
    bundle('a', '- insert: [{ id: x, name: a }, { id: x, name: b }]')
    await expect(claimedEntryRowsOf(facts, 'a')).rejects.toThrow(/x/)
  })

  it('rejects conflicting entry claims before either a row or package toggle', async () => {
    bundle('a', '- insert: [{ id: x, name: a }]')
    bundle('b', '- insert: [{ id: x, name: b }]')
    await expect(findRowOwner(facts, ['a', 'b'], 'x')).rejects.toThrow(/x/)
    await expect(claimedEntryRowsOf(facts, 'a', ['a', 'b'])).rejects.toThrow(/x/)
  })

  it('uses the package name only for missing patches, not unreadable or invalid patches', async () => {
    expect(await claimedEntryRowsOf(facts, 'a')).toEqual([{ id: 'a', name: 'a', baseEnabled: true }])
    bundle('a', '[unclosed')
    await expect(claimedEntryRowsOf(facts, 'a')).rejects.toThrow()
    mkdirSync(join(facts.profileDir, 'node_modules', 'b', 'cordis.patch.yml'), { recursive: true })
    await expect(claimedEntryRowsOf(facts, 'b')).rejects.toThrow()
  })

  it('still lists known versions if one bundle is broken but rejects writes with uncertain ownership', async () => {
    writeFileSync(facts.packageJsonPath, manifest)
    bundle('a', '[unclosed')
    writeFileSync(join(facts.profileDir, 'node_modules', 'a', 'package.json'), '{"version":"1.2.3"}')
    const { plugins } = await snapshotGateway(facts, '[]')
    expect(plugins).toMatchObject([{ id: 'a', version: '1.2.3', enabled: false }, { id: 'b', enabled: true }])
    await expect(findRowOwner(facts, ['a', 'b'], 'b')).rejects.toThrow()
  })

  it('reports the effective insert flag and does not treat config-only rows as an explicit enable', async () => {
    writeFileSync(facts.packageJsonPath, manifest)
    bundle('b', '- insert: [{ id: b, disabled: true }]')
    const { plugins } = await snapshotGateway(facts, '- insert: [{ id: a, disabled: true }]\n- id: b\n  config: { x: 1 }\n')
    expect(plugins.map(row => row.enabled)).toEqual([false, false])
  })
})
