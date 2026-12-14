import fs from 'node:fs'
import { join } from 'node:path'
import type { SharingLogRow } from '../../shared/sharing-host'
import { stateFilesFrozen } from '../state-file'

const DAY_MS = 24 * 60 * 60 * 1000
const KEEP_MS = 90 * DAY_MS
const PAGE = 100
const MAX_BYTES = 5 * 1024 * 1024
/** What is left of one that got too big. */
const SHRUNK_BYTES = 4 * 1024 * 1024
const MAX_DETAIL = 300
/** How many `tool` rows one guest gets a day. */
const MAX_TOOLS = 500

type StoredRow = SharingLogRow & { guest: string }

/** The tools of one guest on one day. */
interface Tools {
  day: string
  rows: number
  /** Not written; `at`: the last of them. */
  dropped: number
  at: number
}

const dayOf = (at: number): string => new Date(at).toDateString()

function parseRow(line: string): StoredRow | null {
  try {
    const r = JSON.parse(line) as StoredRow
    return typeof r?.at === 'number' && typeof r.guest === 'string' ? r : null
  } catch {
    return null // cut off by a crash
  }
}

/**
 * What guests did, in `<userData>/sharing-log.jsonl`, for 90 days. Whoever adds a row keeps the text of messages, and
 * every secret, out of its detail.
 */
export class SharingLog {
  private readonly path: string
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly tools = new Map<string, Tools>()

  constructor(
    userData: string,
    private readonly now: () => number = Date.now
  ) {
    this.path = join(userData, 'sharing-log.jsonl')
  }

  /** Never fails: no log is a reason to do, or not to do, something. */
  add(row: Omit<StoredRow, 'at'>): void {
    this.tried(() => {
      const { guest, share, kind } = row
      if (kind === 'tool' && !this.hasRoom(guest)) return
      this.write({ at: this.now(), guest, share, kind, detail: row.detail.slice(0, MAX_DETAIL) })
    })
  }

  private write(row: StoredRow): void {
    const size = this.append(`${JSON.stringify(row)}\n`)
    if (size > MAX_BYTES) this.prune()
  }

  /** Whether one more `tool` row of this guest may be written today. */
  private hasRoom(guest: string): boolean {
    const at = this.now()
    const day = dayOf(at)
    let t = this.tools.get(guest)
    if (t?.day !== day) {
      this.told(guest)
      const rows = this.lines().flatMap((line) => parseRow(line) ?? [])
      t = { day, rows: rows.filter((r) => r.guest === guest && r.kind === 'tool' && !r.dropped && dayOf(r.at) === day).length, dropped: 0, at }
      this.tools.set(guest, t)
    }
    if (t.rows < MAX_TOOLS) {
      t.rows++
      return true
    }
    t.dropped++
    t.at = at
    return false
  }

  /** Writes how many were left out. */
  private told(guest: string): void {
    const t = this.tools.get(guest)
    if (!t?.dropped) return
    this.write({ at: t.at, guest, share: null, kind: 'tool', detail: '', dropped: t.dropped })
    t.dropped = 0
  }

  /** A page of a guest's rows, newest first; the next one is `read(guest, <at of the last row>)`. */
  read(guest: string, before = Infinity): SharingLogRow[] {
    const oldest = this.now() - KEEP_MS
    const t = this.tools.get(guest)
    const left: StoredRow[] = t?.dropped ? [{ at: t.at, guest, share: null, kind: 'tool', detail: '', dropped: t.dropped }] : []
    const rows = [...this.lines().flatMap((line) => parseRow(line) ?? []), ...left]
      .filter((r) => r.guest === guest && r.at < before && r.at >= oldest)
      .reverse()
      .sort((a, b) => b.at - a.at)
    // All of the last one's moment, or the next page would leave some out.
    let n = PAGE
    while (n < rows.length && rows[n].at === rows[n - 1].at) n++
    return rows.slice(0, n).map(({ guest: _, ...row }) => row)
  }

  /** For while sharing is on: drops what is too old, now and daily. */
  start(): void {
    if (this.timer) return
    this.prune()
    this.timer = setInterval(() => this.prune(), DAY_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.tried(() => { for (const guest of this.tools.keys()) this.told(guest) })
  }

  /** How big the file is then. */
  private append(line: string): number {
    const fd = fs.openSync(this.path, 'a+', 0o600)
    try {
      const { size } = fs.fstatSync(fd)
      const last = Buffer.alloc(1)
      if (size > 0) fs.readSync(fd, last, 0, 1, size - 1)
      // What a crash cut off must not take this row with it.
      fs.writeSync(fd, size > 0 && last[0] !== 0x0a ? `\n${line}` : line)
      return size + Buffer.byteLength(line)
    } finally {
      fs.closeSync(fd)
    }
  }

  private prune(): void {
    this.tried(() => {
      const oldest = this.now() - KEEP_MS
      const all = this.lines()
      let kept = all.filter((line) => (parseRow(line)?.at ?? 0) >= oldest)
      const sizes = kept.map((line) => Buffer.byteLength(line) + 1)
      let total = sizes.reduce((a, b) => a + b, 0)
      if (total > MAX_BYTES) {
        // The oldest of whoever has the most: one guest's rows push out nobody else's.
        const of = new Map<string, { bytes: number; rows: number[]; next: number }>()
        kept.forEach((line, i) => {
          const { guest } = parseRow(line)!
          const theirs = of.get(guest) ?? { bytes: 0, rows: [], next: 0 }
          theirs.bytes += sizes[i]
          theirs.rows.push(i)
          of.set(guest, theirs)
        })
        const gone = new Set<number>()
        while (total > SHRUNK_BYTES) {
          const most = [...of.values()].reduce((a, b) => (b.bytes > a.bytes ? b : a))
          const i = most.rows[most.next++]
          most.bytes -= sizes[i]
          total -= sizes[i]
          gone.add(i)
        }
        kept = kept.filter((_, i) => !gone.has(i))
      }
      if (kept.length === all.length) return
      const tmp = `${this.path}.${process.pid}.tmp`
      try {
        fs.writeFileSync(tmp, kept.map((l) => `${l}\n`).join(''), { mode: 0o600 })
        fs.renameSync(tmp, this.path)
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    })
  }

  /** Nothing changes during a move. */
  private tried(write: () => void): void {
    if (stateFilesFrozen()) return
    try {
      write()
    } catch (e) {
      console.error('Sharing log:', e instanceof Error ? e.message : e)
    }
  }

  private lines(): string[] {
    try {
      return fs.readFileSync(this.path, 'utf8').split('\n').filter(Boolean)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw e
    }
  }
}
