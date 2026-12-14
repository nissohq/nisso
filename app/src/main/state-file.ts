import fs from 'node:fs'
import path from 'node:path'

/** Frozen paths (files, or dirs ending in `/`): writes to them are dropped while a move needs them stable. */
const frozen = new Set<string>()

/**
 * A move's read-only mode (spec 30 §4.2, I5): until the returned thaw, no StateFile writes any of `paths` (a path
 * ending in `/` covers everything under it). The source's stores cannot change after the backup; a target's running
 * app cannot overwrite what the restore brought in.
 */
export function freezeStateFiles(paths: string[]): () => void {
  const mine = paths.map((p) => (p.endsWith('/') ? path.resolve(p) + path.sep : path.resolve(p)))
  for (const p of mine) frozen.add(p)
  return () => {
    for (const p of mine) frozen.delete(p)
  }
}

/** Whether a move keeps any file from changing now. */
export const stateFilesFrozen = (): boolean => frozen.size > 0

function isFrozen(file: string): boolean {
  if (!frozen.size) return false
  const f = path.resolve(file)
  for (const p of frozen) if (f === p || (p.endsWith(path.sep) && f.startsWith(p))) return true
  return false
}

/** JSON state persisted atomically (tmp file in the same dir + rename). */
export class StateFile {
  constructor(private readonly filePath: string) {}

  /** The file's path (read-only). */
  get path(): string {
    return this.filePath
  }

  /** True when the file is on disk (readable or not). */
  exists(): boolean {
    return fs.existsSync(this.filePath)
  }

  /** Whether a move keeps this very file from changing now: `write` would do nothing. */
  isHeldBack(): boolean {
    return isFrozen(this.filePath)
  }

  /** Deletes the file; a missing file is fine. */
  remove(): void {
    fs.rmSync(this.filePath, { force: true })
  }

  read<T>(fallback: T): T {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as T
    } catch {
      return fallback
    }
  }

  write(v: unknown, mode?: number): void {
    if (isFrozen(this.filePath)) {
      console.warn(`State write held back during a move: ${path.basename(this.filePath)}`)
      return
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.${process.pid}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(v), mode === undefined ? undefined : { mode })
      fs.renameSync(tmp, this.filePath)
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
      throw err
    }
  }
}
