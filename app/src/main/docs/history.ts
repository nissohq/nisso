import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { DocAuthor, DocVersion } from '../../shared/docs'

export const hashText = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex')

/** Versions kept per document. */
export const KEEP_VERSIONS = 40
/** Saves by the same author within this window replace the previous version (autosave would flood the list). */
export const COALESCE_MS = 10 * 60 * 1000

interface Index {
  path: string
  versions: (DocVersion & { hash: string })[]
}

/**
 * Per-document history in userData/doc-history/<sha1 of path>/: index.json + one file per version.
 * Last KEEP_VERSIONS versions; a restore or a merge is a new version like any other.
 */
export class DocHistory {
  /** Indexes read or written by this process (the history dir is ours alone), so listings do not re-read them. */
  private readonly cache = new Map<string, Index>()

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now
  ) {}

  private key(p: string): string {
    return createHash('sha1').update(p.normalize('NFC'), 'utf8').digest('hex')
  }
  private docDir(p: string): string {
    return path.join(this.dir, this.key(p))
  }
  private parse(raw: string, p: string): Index {
    try {
      const v = JSON.parse(raw) as Index
      if (v && Array.isArray(v.versions)) return v
    } catch {
      /* broken */
    }
    return { path: p, versions: [] }
  }
  private readIndex(p: string): Index {
    const k = this.key(p)
    const hit = this.cache.get(k)
    if (hit) return hit
    let idx: Index
    try {
      idx = this.parse(fs.readFileSync(path.join(this.docDir(p), 'index.json'), 'utf8'), p)
    } catch {
      idx = { path: p, versions: [] }
    }
    this.cache.set(k, idx)
    return idx
  }
  private writeIndex(p: string, idx: Index): void {
    const d = this.docDir(p)
    fs.mkdirSync(d, { recursive: true })
    const file = path.join(d, 'index.json')
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(idx))
    fs.renameSync(tmp, file)
    this.cache.set(this.key(p), idx)
  }

  /** The newest version without blocking the main process (listing many documents). */
  async lastAsync(p: string): Promise<(DocVersion & { hash: string }) | undefined> {
    const k = this.key(p)
    let idx = this.cache.get(k)
    if (!idx) {
      try {
        idx = this.parse(await fs.promises.readFile(path.join(this.docDir(p), 'index.json'), 'utf8'), p)
      } catch {
        idx = { path: p, versions: [] }
      }
      if (!this.cache.has(k)) this.cache.set(k, idx)
      else idx = this.cache.get(k)!
    }
    return idx.versions.at(-1)
  }

  list(p: string): DocVersion[] {
    return this.readIndex(p)
      .versions.map(({ hash: _h, ...v }) => v)
      .reverse()
  }

  last(p: string): (DocVersion & { hash: string }) | undefined {
    return this.readIndex(p).versions.at(-1)
  }

  /** The newest version that was the file's content (a stash never was). */
  lastSaved(p: string): (DocVersion & { hash: string }) | undefined {
    return this.readIndex(p).versions.findLast((v) => v.kind !== 'stash')
  }

  read(p: string, id: string): string | null {
    if (!/^[a-z0-9-]+$/.test(id)) return null
    if (!this.readIndex(p).versions.some((v) => v.id === id)) return null
    try {
      return fs.readFileSync(path.join(this.docDir(p), `${id}.md`), 'utf8')
    } catch {
      return null
    }
  }

  /** Stores `text` as the newest version (skipped when identical to it). Returns the version, or null when skipped. */
  record(p: string, text: string, author: DocAuthor, kind: DocVersion['kind'], summary: string): DocVersion | null {
    const idx = this.readIndex(p)
    const hash = hashText(text)
    const prev = idx.versions.at(-1)
    if (prev && prev.hash === hash && (kind === 'edit' || kind === 'stash')) return null
    const at = this.now()
    const d = this.docDir(p)
    fs.mkdirSync(d, { recursive: true })
    const coalesce = (kind === 'edit' || kind === 'stash') && prev?.kind === kind
    if (prev && coalesce && prev.author === author && at - prev.at < COALESCE_MS && (idx.versions.length > 1 || kind === 'stash')) {
      // Same author still typing (or the unsaved text set aside again): the newest version moves forward, keeping a restore point before this session.
      fs.writeFileSync(path.join(d, `${prev.id}.md`), text)
      Object.assign(prev, { at, hash, summary: summary || prev.summary })
      this.writeIndex(p, idx)
      return { id: prev.id, at, author, kind, summary: prev.summary }
    }
    const id = `${at.toString(36)}-${randomBytes(3).toString('hex')}`
    fs.writeFileSync(path.join(d, `${id}.md`), text)
    const v = { id, at, author, kind, summary, hash }
    idx.versions.push(v)
    idx.path = p
    for (const old of idx.versions.splice(0, Math.max(0, idx.versions.length - KEEP_VERSIONS))) {
      try {
        fs.rmSync(path.join(d, `${old.id}.md`), { force: true })
      } catch {
        /* best effort */
      }
    }
    this.writeIndex(p, idx)
    const { hash: _h, ...out } = v
    return out
  }

  /** A renamed or moved document keeps its history. */
  move(from: string, to: string): void {
    const a = this.docDir(from)
    const b = this.docDir(to)
    if (!fs.existsSync(a) || a === b) return
    fs.rmSync(b, { recursive: true, force: true })
    fs.renameSync(a, b)
    this.cache.delete(this.key(from))
    this.cache.delete(this.key(to))
    const idx = this.readIndex(to)
    idx.path = to
    this.writeIndex(to, idx)
  }

  /** A moved folder: every document with history under `from/` moves along (however deep or many). Returns [old, new] pairs. */
  moveTree(from: string, to: string, inside: (p: string, dir: string) => boolean): [string, string][] {
    let names: string[]
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return []
    }
    const moved: [string, string][] = []
    for (const n of names) {
      let idx: Index
      try {
        idx = this.parse(fs.readFileSync(path.join(this.dir, n, 'index.json'), 'utf8'), '')
      } catch {
        continue
      }
      if (!idx.path || idx.path === from || !inside(idx.path, from)) continue
      const np = path.join(to, path.relative(from, idx.path))
      this.move(idx.path, np)
      moved.push([idx.path, np])
    }
    return moved
  }
}
