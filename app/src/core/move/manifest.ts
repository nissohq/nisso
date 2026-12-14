import fs from 'node:fs'
import { isAbsolute, join, normalize, sep } from 'node:path'
import { sha256File } from '../../main/engine/verify'

export type CounterName = 'profiles' | 'skills' | 'sessions' | 'cronJobs' | 'kanbanCards' | 'inboxItems' | `memories:${string}`

export interface ManifestFile {
  name: string
  sha256: string
  bytes: number
}

/** What a move backup holds: every file's sha256 and the counters measured on the source. */
export interface Manifest {
  version: 1
  homeId: string
  packId: string
  createdAt: number
  files: ManifestFile[]
  counts: Partial<Record<CounterName, number>>
}

export const MANIFEST_FILE = 'manifest.json'

function walk(dir: string, rel = '', out: string[] = []): string[] {
  for (const e of fs.readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) walk(dir, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

/** Lists every regular file under `dir` (except manifest.json) with its sha256 and size, sorted by name. */
export async function buildManifest(dir: string, meta: Omit<Manifest, 'files' | 'version'>): Promise<Manifest> {
  const names = walk(dir).filter((n) => n !== MANIFEST_FILE).sort()
  const files: ManifestFile[] = []
  for (const name of names) {
    const p = join(dir, name)
    files.push({ name, sha256: await sha256File(p), bytes: fs.statSync(p).size })
  }
  return { version: 1, ...meta, files }
}

export function writeManifest(dir: string, m: Manifest): void {
  fs.writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify(m, null, 2))
}

export function readManifest(dir: string): Manifest {
  const m = JSON.parse(fs.readFileSync(join(dir, MANIFEST_FILE), 'utf8')) as Manifest
  if (m?.version !== 1 || !Array.isArray(m.files)) throw new Error('move: not a manifest')
  return m
}

/** A manifest name that stays inside the dir (no absolute path, no `..`). */
function safeName(name: string): boolean {
  if (typeof name !== 'string' || !name || isAbsolute(name)) return false
  return !normalize(name).split(sep).includes('..') && !name.split('/').includes('..')
}

/** Names whose file is missing, has another size or another sha256 (an unsafe name always counts as differing). */
export async function checkFiles(dir: string, m: Manifest): Promise<string[]> {
  const bad: string[] = []
  for (const f of m.files) {
    const p = join(dir, f.name)
    if (!safeName(f.name) || !fs.existsSync(p) || !fs.statSync(p).isFile() || fs.statSync(p).size !== f.bytes || (await sha256File(p)) !== f.sha256) {
      bad.push(f.name)
    }
  }
  return bad
}

/** Counters of removed features: an older app still writes them, and nothing here can match them. */
const RETIRED_COUNTERS = new Set(['goals'])

/** Each counter whose value differs (a missing counter is 0), sorted by name. */
export function compareCounts(expected: Manifest['counts'], actual: Manifest['counts']): { name: string; expected: number; actual: number }[] {
  const names = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter((n) => !RETIRED_COUNTERS.has(n)).sort()
  const e = expected as Record<string, number | undefined>
  const a = actual as Record<string, number | undefined>
  return names.filter((n) => (e[n] ?? 0) !== (a[n] ?? 0)).map((name) => ({ name, expected: e[name] ?? 0, actual: a[name] ?? 0 }))
}
