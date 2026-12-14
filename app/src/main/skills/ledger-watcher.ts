import { EventEmitter } from 'node:events'
import { closeSync, openSync, readSync, readdirSync, statSync, watch as fsWatch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import type { InboxItem } from '../../shared/inbox'
import { ownProfiles } from '../../shared/sharing'
import type { InboxStore } from '../inbox/store'

type Store = Pick<InboxStore, 'items' | 'upsertExternal' | 'isDismissed' | 'ledgerCursor' | 'setLedgerCursor'>

export interface LedgerWatcherOpts {
  /** The engine home (`~/.hermes`): the default profile's `skills/` lives here, the others under `profiles/<name>/`. */
  root: string
  store: Store
  /** unix seconds */
  now?: () => number
  /** fs.watch on the skills dirs (default true); the poll runs either way. */
  watch?: boolean
  pollMs?: number
  /** True for a session id the user's own chat produced: that skill already showed up as a card in the chat. */
  isChatSession?: (sessionId: string) => boolean
}

const LEDGER = '.curator_ledger.jsonl'
/** Entries older than this are never reported (a catch-up after the app was closed must not flood inbox). */
const MAX_AGE_S = 24 * 3600
const CREATE = new Set(['create'])
const UPDATE = new Set(['patch', 'edit'])
/** Only a bot run counts as "the bot learned" (the curator's background consolidation is maintenance, not news). */
const ACTORS = new Set(['agent'])
const dayOf = (at: number): string => new Date(at * 1000).toISOString().slice(0, 10)

const skillsDir = (root: string, profile: string): string => (profile === 'default' ? join(root, 'skills') : join(root, 'profiles', profile, 'skills'))

function profilesOf(root: string): string[] {
  let names: string[] = []
  try {
    names = readdirSync(join(root, 'profiles'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    /* no profiles dir */
  }
  return ['default', ...ownProfiles(names.filter((n) => n !== 'default'))]
}

/** The complete lines in `[from, size)` of a file and how many bytes they cover (a half-written tail is left for the next read). */
function readLines(path: string, from: number, size: number): { lines: string[]; used: number } {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(size - from)
    let got = 0
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got)
      if (n <= 0) break
      got += n
    }
    const end = buf.subarray(0, got).lastIndexOf(0x0a)
    if (end < 0) return { lines: [], used: 0 }
    return { lines: buf.subarray(0, end).toString('utf8').split('\n'), used: end + 1 }
  } finally {
    closeSync(fd)
  }
}

/**
 * `skills/.curator_ledger.jsonl` of every profile -> `skill` items in the inbox (info, never a to-do).
 * The byte cursor per profile lives in the inbox store. The first poll of a run starts at the end of every
 * ledger that has no cursor yet, so old entries never show up. Emits 'items' with the newly added items.
 */
export class LedgerWatcher extends EventEmitter {
  private timer: ReturnType<typeof setInterval> | null = null
  private watchers = new Map<string, FSWatcher>()
  private inflight: Promise<InboxItem[]> | null = null
  private baselined = false
  private debounce: ReturnType<typeof setTimeout> | null = null
  private readonly now: () => number

  constructor(private readonly opts: LedgerWatcherOpts) {
    super()
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000))
  }

  start(): void {
    if (this.timer) return
    void this.pollOnce()
    this.timer = setInterval(() => void this.pollOnce(), this.opts.pollMs ?? 60_000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.debounce) clearTimeout(this.debounce)
    this.debounce = null
    for (const w of this.watchers.values()) w.close()
    this.watchers.clear()
  }

  pollOnce(): Promise<InboxItem[]> {
    if (!this.inflight) {
      this.inflight = Promise.resolve()
        .then(() => this.poll())
        .then((items) => {
          if (items.length) {
            try {
              this.emit('items', items)
            } catch (e) {
              console.error('[ledger-watcher] items consumer threw', e)
            }
          }
          return items
        })
        .finally(() => {
          this.inflight = null
        })
    }
    return this.inflight
  }

  private watchDir(profile: string): void {
    if (this.opts.watch === false || this.watchers.has(profile)) return
    try {
      const w = fsWatch(skillsDir(this.opts.root, profile), { persistent: false }, (_e, name) => {
        if (name && name !== LEDGER) return
        if (this.debounce) clearTimeout(this.debounce)
        this.debounce = setTimeout(() => void this.pollOnce(), 300)
      })
      w.on('error', () => {
        w.close()
        this.watchers.delete(profile)
      })
      this.watchers.set(profile, w)
    } catch {
      /* no skills dir yet: the next poll tries again */
    }
  }

  private poll(): InboxItem[] {
    const first = !this.baselined
    this.baselined = true
    const nowS = this.now()
    const added: InboxItem[] = []
    for (const profile of profilesOf(this.opts.root)) {
      this.watchDir(profile)
      const path = join(skillsDir(this.opts.root, profile), LEDGER)
      let size: number
      try {
        size = statSync(path).size
      } catch {
        size = 0
      }
      let cursor = this.opts.store.ledgerCursor(profile)
      if (cursor === undefined) {
        // Existing history is not news; a ledger born after start is, from its first line.
        this.opts.store.setLedgerCursor(profile, first ? size : 0)
        if (first) continue
        cursor = 0
      }
      // Truncated or replaced: start over from the new end rather than replaying it.
      if (size < cursor) {
        this.opts.store.setLedgerCursor(profile, size)
        continue
      }
      if (size === cursor) continue
      let read: { lines: string[]; used: number }
      try {
        read = readLines(path, cursor, size)
      } catch {
        continue
      }
      const seen = new Map<string, { name: string; action: 'created' | 'updated'; at: number }>()
      for (const raw of read.lines) {
        const e = parseLine(raw)
        if (!e) continue
        if (e.session && this.opts.isChatSession?.(e.session)) continue
        const at = Number.isFinite(Date.parse(e.ts)) ? Math.floor(Date.parse(e.ts) / 1000) : nowS
        if (nowS - at > MAX_AGE_S) continue
        const sk = `${e.skill}:${dayOf(at)}`
        const prev = seen.get(sk)
        const action = prev?.action === 'created' || CREATE.has(e.action) ? 'created' : 'updated'
        seen.set(sk, { name: e.skill, action, at: Math.max(at, prev?.at ?? 0) })
      }
      for (const [sk, v] of seen) {
        const name = v.name
        // One item per profile, skill and day: what the user closed or marked read stays gone for that day.
        const key = `skill:${profile}:${sk}`
        if (this.opts.store.isDismissed(key)) continue
        const known = this.opts.store.items().find((i) => i.key === key)
        const item: InboxItem = {
          key,
          kind: 'skill',
          title: name,
          who: profile,
          summary: name,
          at: v.at,
          skill: { name, action: known?.skill?.action === 'created' ? 'created' : v.action }
        }
        if (this.opts.store.upsertExternal(item)) added.push(item)
      }
      if (read.used > 0) this.opts.store.setLedgerCursor(profile, cursor + read.used)
    }
    return added
  }
}

/** A ledger line that creates or modifies a skill; everything else (deletes, junk) is null. */
function parseLine(raw: string): { skill: string; action: string; ts: string; session: string } | null {
  if (!raw.trim()) return null
  try {
    const o = JSON.parse(raw) as Record<string, unknown>
    const skill = typeof o.skill === 'string' ? o.skill.trim() : ''
    const action = typeof o.action === 'string' ? o.action : ''
    const actor = typeof o.actor === 'string' ? o.actor : ''
    if (!ACTORS.has(actor)) return null
    const ev = o.evidence as { session_id?: unknown } | undefined
    if (!skill || (!CREATE.has(action) && !UPDATE.has(action))) return null
    return { skill, action, ts: typeof o.ts === 'string' ? o.ts : '', session: typeof ev?.session_id === 'string' ? ev.session_id : '' }
  } catch {
    return null
  }
}
