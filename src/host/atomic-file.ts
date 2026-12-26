import { randomUUID } from 'node:crypto'
import { link, lstat, open, readFile, rename, unlink } from 'node:fs/promises'

async function replace(path: string, data: string | Buffer, mode: number, create = false): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`
  const file = await open(tmp, 'wx', 0o600)
  try {
    try {
      await file.writeFile(data)
      if (process.platform !== 'win32') await file.chmod(mode & 0o777)
    } finally {
      await file.close()
    }
    // A concurrent first writer must not be overwritten without a backup.
    if (create) await link(tmp, path)
    else await rename(tmp, path)
  } finally {
    await unlink(tmp).catch(() => {})
  }
}

// Back up once, then write a unique temporary file and rename it over the target.
export async function writeConfigAtomic(path: string, text: string, expected?: string, initial?: string): Promise<void> {
  let stat
  try {
    stat = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || (expected !== undefined && expected !== initial)) throw error
    return replace(path, text, 0o600, true)
  }
  if (!stat.isFile()) throw new Error(`plugin-manager: not a regular file: ${path}`)
  const bytes = await readFile(path)
  const original = bytes.toString('utf8')
  const bom = original.startsWith('\uFEFF')
  if (!bytes.equals(Buffer.from(original)) || (expected !== undefined && original !== expected && !(bom && original.slice(1) === expected))) {
    throw new Error(`plugin-manager: invalid or changed file: ${path}`)
  }
  const next = bom && !text.startsWith('\uFEFF') ? `\uFEFF${text}` : text
  if (next === original) return
  await replace(`${path}.bak-plugin-manager`, bytes, 0o600)
  await replace(path, next, stat.mode)
}
