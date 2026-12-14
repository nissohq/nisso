import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import type { MemoryBackend } from '../../shared/engine'
import type { RunCli } from '../../main/memory/sink'
import { nissoDb, nissoProfileHome } from '../move/nisso'
import { HubSkew, HubUnreachable } from './client'
import { BOT_NAME } from './docs'
import { ENTRY_DELIMITER, MEM_FILES, memEntries, mergeMemFile, shiftTimes, type MemFileName, type MemItem } from './memory-items'
import type { FilePush, MemChanges } from './memory-store'

/**
 * Shared memory, the client side (spec 2026-12-12 §7). Both machines run it; the VPS's against its hub in process.
 * Each machine keeps a full local copy of every bot's memory: the plugin's provider reads and writes only local
 * SQLite, so an offline Mac keeps remembering. The hub (on the VPS) holds the reference copy. One pass:
 *
 * 1. pull every change after this machine's `seq` and hand the other machine's rows to the plugin's `apply` (its
 *    merge rules and dedup guard); MEMORY.md / USER.md are merged entry by entry (§7.3);
 * 2. push each bot's rows changed here since the last push (`changes --since`): the local database itself is the
 *    outbox, so nothing is queued twice and nothing is lost while the hub is away;
 * 3. on the Mac, while the hub answers: the daily digest and cooling stay off here for 24 hours (the VPS runs them).
 *
 * Rows travel only when both machines use Nisso memory (§7.5); the memory files travel with any backend.
 */

export interface MemoryHub {
  memChanges(since: number, backend: MemoryBackend): Promise<MemChanges>
  memPush(bot: string, items: MemItem[], backend: MemoryBackend): Promise<{ seq: number }>
  memFile(bot: string, name: MemFileName, text: string, baseRev: number): Promise<FilePush>
  /** The hub's clock (ms): this machine's clock plus the measured offset. */
  now(): number
}

export interface MemoryLocal {
  home(): string
  /** Every bot, `default` included. */
  profiles(): string[]
  /** nisso_memory's CLI (the core pack's). */
  run: RunCli
  backend(): MemoryBackend
}

/** What the screens say about the memory sync. */
export type MemorySyncState = 'on' | 'differs' | 'off' | 'waiting'

export interface MemorySyncEvents {
  /** §7.5: the two machines use a different memory; rows do not travel until they match. */
  differs?(on: boolean): void
}

interface BotState {
  /** The plugin's sync_seq this machine pushed up to. */
  sent: number
  /** The database files' size and time at the last push: unchanged files need no CLI call. */
  fp: string
}

export interface MemoryState {
  instance: string | null
  seq: number
  bots: Record<string, BotState>
  /** Per `<bot>/<file>`: the hub rev of the last synced text (the text itself is in `mem-files/`). */
  files: Record<string, number>
  /** Rows were not replicated (another backend): when they are again, everything is exchanged once more. */
  itemsOff: boolean
  /** When the daily jobs were last switched off here (ms). */
  jobsOff: Record<string, number>
}

const STATE_FILE = 'memory-state.json'
const PENDING = 'mem-pending'
const FILES = 'mem-files'
const TMP = 'mem-tmp'
export const PUSH_BATCH = 500
/** §7.2: the Mac runs the daily jobs again once the VPS has not answered for this long. */
export const JOBS_OFF_MS = 24 * 3600_000
const JOBS_REFRESH_MS = 3600_000
const PENDING_DAYS = 30

const EMPTY = (): MemoryState => ({ instance: null, seq: 0, bots: {}, files: {}, itemsOff: false, jobsOff: {} })

export function readMemoryState(syncDir: string): MemoryState {
  try {
    return { ...EMPTY(), ...(JSON.parse(fs.readFileSync(join(syncDir, STATE_FILE), 'utf8')) as Partial<MemoryState>) }
  } catch {
    return EMPTY()
  }
}

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')
const norm = (t: string): string => memEntries(t).join(ENTRY_DELIMITER)

function writeJson(file: string, v: unknown): void {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(v), { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
}

function fingerprint(db: string): string {
  const part = (f: string): string => {
    try {
      const s = fs.statSync(f)
      return `${s.size}:${s.mtimeMs}`
    } catch {
      return '-'
    }
  }
  return `${part(db)}|${part(`${db}-wal`)}`
}

function answer(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split('\n').pop() ?? ''
  try {
    return JSON.parse(line) as Record<string, unknown>
  } catch {
    return {}
  }
}

export interface MemorySync {
  pass(): Promise<{ pushed: number; pulled: number; queued: boolean }>
  status(): MemorySyncState
  state(): MemoryState
}

export function memorySync(o: { syncDir: string; self: string; isVps: boolean; hub: MemoryHub; local: MemoryLocal; events?: MemorySyncEvents; now?: () => number }): MemorySync {
  const now = o.now ?? Date.now
  let st = readMemoryState(o.syncDir)
  let status: MemorySyncState = 'waiting'
  let differs = false
  const save = (): void => writeJson(join(o.syncDir, STATE_FILE), st)
  const bots = (): string[] => o.local.profiles().filter((b) => BOT_NAME.test(b) && !b.startsWith('share-'))
  const homeOf = (bot: string): string | null => {
    try {
      const h = nissoProfileHome(o.local.home(), bot)
      return fs.existsSync(h) ? h : null
    } catch {
      return null
    }
  }
  /** Whole seconds from this machine's clock to the hub's. */
  const delta = (): number => Math.round((o.hub.now() - now()) / 1000)

  async function cli(args: string[]): Promise<Record<string, unknown>> {
    const r = await o.local.run(args, '')
    const a = answer(r.stdout)
    if (a.ok !== true) throw new Error(`memory ${args[0]} failed: ${typeof a.error === 'string' ? a.error : `exit ${r.code}`}`)
    return a
  }

  function tmpFile(name: string): string {
    const dir = join(o.syncDir, TMP)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    return join(dir, name)
  }

  // ---- rows ----

  async function applyRows(bot: string, items: MemItem[]): Promise<void> {
    const home = homeOf(bot)
    if (!home) {
      // The bot is not here yet (the config sync creates it): kept until it is.
      const f = join(o.syncDir, PENDING, `${bot}.jsonl`)
      fs.mkdirSync(dirname(f), { recursive: true, mode: 0o700 })
      fs.appendFileSync(f, items.map((i) => JSON.stringify(i) + '\n').join(''), { mode: 0o600 })
      return
    }
    const f = tmpFile(`apply-${bot}.jsonl`)
    fs.writeFileSync(f, items.map((i) => JSON.stringify(i) + '\n').join(''), { mode: 0o600 })
    try {
      await cli(['apply', '--home', home, '--jsonl', f, '--self', o.self])
    } finally {
      fs.rmSync(f, { force: true })
    }
  }

  async function drainPending(): Promise<void> {
    let names: string[] = []
    try {
      names = fs.readdirSync(join(o.syncDir, PENDING)).filter((n) => n.endsWith('.jsonl'))
    } catch {
      return
    }
    for (const n of names) {
      const f = join(o.syncDir, PENDING, n)
      const bot = n.slice(0, -'.jsonl'.length)
      if (!homeOf(bot)) {
        if (now() - fs.statSync(f).mtimeMs > PENDING_DAYS * 86_400_000) fs.rmSync(f, { force: true })
        continue
      }
      const items = fs
        .readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as MemItem)
      await applyRows(bot, items)
      fs.rmSync(f, { force: true })
    }
  }

  async function pushRows(backend: MemoryBackend): Promise<number> {
    let pushed = 0
    for (const bot of bots()) {
      const home = homeOf(bot)
      if (!home || !fs.existsSync(nissoDb(home))) continue
      const b = st.bots[bot] ?? { sent: 0, fp: '' }
      const fp = fingerprint(nissoDb(home))
      if (b.fp === fp) continue
      for (;;) {
        const out = tmpFile(`changes-${bot}.jsonl`)
        const a = await cli(['changes', '--home', home, '--since', String(b.sent), '--origin', o.self, '--out', out, '--limit', String(PUSH_BATCH)])
        const items = fs
          .readFileSync(out, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => shiftTimes(JSON.parse(l) as MemItem, delta()))
        fs.rmSync(out, { force: true })
        if (items.length) {
          await o.hub.memPush(bot, items, backend)
          pushed += items.length
        }
        b.sent = Number(a.seq ?? b.sent)
        st.bots[bot] = b
        save()
        if (a.more !== true) break
      }
      // The print taken before `changes`: its own stamping of origins makes the next pass look once more.
      st.bots[bot] = { ...b, fp }
      save()
    }
    return pushed
  }

  async function jobsOff(): Promise<void> {
    if (o.isVps) return
    for (const bot of bots()) {
      const home = homeOf(bot)
      if (!home || !fs.existsSync(nissoDb(home))) continue
      if (now() - (st.jobsOff[bot] ?? 0) < JOBS_REFRESH_MS) continue
      await cli(['jobs', '--home', home, '--off-until', String(Math.floor((now() + JOBS_OFF_MS) / 1000))])
      st.jobsOff[bot] = now()
    }
    save()
  }

  // ---- MEMORY.md / USER.md (§7.3) ----

  const baseFile = (bot: string, name: string): string => join(o.syncDir, FILES, bot, name)
  const readBase = (bot: string, name: string): string => {
    try {
      return fs.readFileSync(baseFile(bot, name), 'utf8')
    } catch {
      return ''
    }
  }
  const setBase = (bot: string, name: string, rev: number, text: string): void => {
    const f = baseFile(bot, name)
    fs.mkdirSync(dirname(f), { recursive: true, mode: 0o700 })
    fs.writeFileSync(f, text, { mode: 0o600 })
    st.files[`${bot}/${name}`] = rev
  }
  const readLocal = (home: string, name: string): Buffer | null => {
    try {
      return fs.readFileSync(join(home, 'memories', name))
    } catch {
      return null
    }
  }

  /** Writes the file under the engine's lock, only if it still holds `raw`; false when it changed meanwhile. */
  async function writeMemFile(home: string, name: string, raw: Buffer | null, text: string): Promise<boolean> {
    const f = tmpFile(`memfile-${process.pid}-${name}`)
    fs.writeFileSync(f, text, { mode: 0o600 })
    try {
      const r = await o.local.run(['memfile', '--home', home, '--name', name, '--text-file', f, '--expect-sha256', sha(raw ?? Buffer.alloc(0))], '')
      const a = answer(r.stdout)
      if (a.ok === true) return true
      if (a.error === 'changed') return false
      throw new Error(`memory file write failed: ${typeof a.error === 'string' ? a.error : `exit ${r.code}`}`)
    } finally {
      fs.rmSync(f, { force: true })
    }
  }

  /** The other machine's version of one file arrived. */
  async function pulledFile(bot: string, name: MemFileName, rev: number, text: string): Promise<void> {
    const home = homeOf(bot)
    if (!home || rev <= (st.files[`${bot}/${name}`] ?? 0)) return
    const raw = readLocal(home, name)
    const mine = norm(raw?.toString('utf8') ?? '')
    const base = readBase(bot, name)
    const next = mine === base ? text : mergeMemFile(base, mine, text)
    if (next !== mine && !(await writeMemFile(home, name, raw, next))) return // changed meanwhile: the next pass
    setBase(bot, name, rev, text)
  }

  async function pushFiles(): Promise<number> {
    let pushed = 0
    for (const bot of bots()) {
      const home = homeOf(bot)
      if (!home) continue
      for (const name of MEM_FILES) {
        const raw = readLocal(home, name)
        const mine = norm(raw?.toString('utf8') ?? '')
        const base = readBase(bot, name)
        if (mine === base) continue
        const key = `${bot}/${name}`
        const r = await o.hub.memFile(bot, name, mine, st.files[key] ?? 0)
        if (r.ok) {
          setBase(bot, name, r.rev, mine)
          pushed += 1
          continue
        }
        // The other machine saved it since: merged here, then pushed against its rev.
        const merged = mergeMemFile(base, mine, r.text)
        if (merged !== mine && !(await writeMemFile(home, name, raw, merged))) continue
        setBase(bot, name, r.rev, r.text)
        const again = await o.hub.memFile(bot, name, merged, r.rev)
        if (again.ok) setBase(bot, name, again.rev, merged)
        pushed += 1
      }
    }
    save()
    return pushed
  }

  // ---- the pass ----

  function itemsOn(backend: MemoryBackend, backends: Record<string, MemoryBackend>): boolean {
    const other = Object.entries(backends).find(([m]) => m !== o.self)?.[1]
    const d = other !== undefined && other !== backend
    if (d !== differs) {
      differs = d
      o.events?.differs?.(d)
    }
    status = d ? 'differs' : backend === 'nisso' ? 'on' : 'off'
    return !d && backend === 'nisso'
  }

  async function pull(backend: MemoryBackend): Promise<number> {
    let pulled = 0
    for (;;) {
      const since = st.seq
      const r = await o.hub.memChanges(since, backend)
      if (st.instance !== r.instance) {
        // A new hub (the VPS was rebuilt): everything is exchanged again; rows and file merges are idempotent.
        st = { ...EMPTY(), instance: r.instance, jobsOff: st.jobsOff }
        fs.rmSync(join(o.syncDir, FILES), { recursive: true, force: true })
        save()
        if (since !== 0) continue
      }
      const on = itemsOn(backend, r.backends)
      if (!on) st.itemsOff = true
      else if (st.itemsOff) {
        st = { ...st, seq: 0, bots: {}, itemsOff: false }
        save()
        continue
      }
      const rows = new Map<string, MemItem[]>()
      const d = delta()
      for (const e of r.entries) {
        if (e.by === o.self) continue
        if (e.item && on) {
          if (!rows.has(e.bot)) rows.set(e.bot, [])
          rows.get(e.bot)!.push(shiftTimes(e.item, -d))
        }
        if (e.file && (MEM_FILES as readonly string[]).includes(e.file.name)) await pulledFile(e.bot, e.file.name as MemFileName, e.file.rev, e.file.text)
      }
      for (const [bot, items] of rows) await applyRows(bot, items)
      pulled += r.entries.length
      st.seq = r.seq
      save()
      if (!r.more) return pulled
    }
  }

  return {
    status: () => status,
    state: () => st,
    async pass() {
      st = readMemoryState(o.syncDir)
      const backend = o.local.backend()
      let pushed = 0
      let pulled = 0
      try {
        pulled = await pull(backend)
        if (status === 'on') {
          await drainPending()
          pushed += await pushRows(backend)
          await jobsOff()
        }
        pushed += await pushFiles()
      } catch (e) {
        save()
        if (e instanceof HubUnreachable || e instanceof HubSkew) {
          if (status === 'on' || status === 'off') status = 'waiting'
          return { pushed, pulled, queued: true }
        }
        throw e
      }
      return { pushed, pulled, queued: false }
    }
  }
}
