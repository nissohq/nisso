import type { DirEntry, Place } from '../../shared/files'
import { fold } from '../../shared/fold'
import { listDir as defaultListDir, places as defaultPlaces } from './fs-service'

export const MAX_DEPTH = 3
export const MAX_ENTRIES = 2000
export const CACHE_MS = 60_000
export const MAX_RESULTS = 50

export interface FileHit {
  path: string
  name: string
}

export interface FileSearchDeps {
  listDir(path: string, showHidden: boolean): Promise<{ entries: DirEntry[]; error?: string }>
  places(): Promise<Place[]>
  now(): number
}

/**
 * Filename search over the Files root (its first place): a breadth-first walk of at most MAX_DEPTH levels and
 * MAX_ENTRIES entries, cached for CACHE_MS. Hidden and noise folders are skipped like in the Files tree.
 */
export function createFileSearch(deps: Partial<FileSearchDeps> = {}) {
  const listDir = deps.listDir ?? defaultListDir
  const places = deps.places ?? defaultPlaces
  const now = deps.now ?? Date.now
  let cache: { at: number; root: string; entries: FileHit[] } | null = null
  let inflight: Promise<FileHit[]> | null = null

  async function walk(root: string): Promise<FileHit[]> {
    const out: FileHit[] = []
    let level = [root]
    for (let depth = 1; depth <= MAX_DEPTH && level.length && out.length < MAX_ENTRIES; depth++) {
      const next: string[] = []
      for (const dir of level) {
        const r = await listDir(dir, false)
        for (const e of r.entries) {
          if (out.length >= MAX_ENTRIES) break
          if (e.error) continue
          out.push({ path: e.path, name: e.name })
          if (e.isDir) next.push(e.path)
        }
        if (out.length >= MAX_ENTRIES) break
      }
      level = next
    }
    return out
  }

  async function index(): Promise<FileHit[]> {
    const root = (await places())[0]?.path
    if (!root) return []
    if (cache && cache.root === root && now() - cache.at < CACHE_MS) return cache.entries
    if (!inflight) {
      inflight = walk(root)
        .then((entries) => {
          cache = { at: now(), root, entries }
          return entries
        })
        .finally(() => {
          inflight = null
        })
    }
    return inflight
  }

  return async function searchFiles(query: string): Promise<FileHit[]> {
    const q = fold(String(query ?? '').trim())
    if (!q) return []
    const all = await index()
    return all.filter((f) => fold(f.name).includes(q)).slice(0, MAX_RESULTS)
  }
}

export const searchFiles = createFileSearch()
