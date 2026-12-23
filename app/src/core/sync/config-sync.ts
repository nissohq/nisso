import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { CHANNEL_ENV } from '../../main/sharing/profile-files'
import { nissoProfileHome } from '../move/nisso'
import type { Change, PushFile, PushOp, PushResult, WireDoc } from './doc-store'
import {
  BOT_NAME,
  docPath,
  isVirtualRel,
  ENV_DOC,
  envDelta,
  envKeys,
  HELD_AT,
  openWith,
  parseDocPath,
  readBotDocs,
  sealWith,
  sha256,
  switchedOff,
  valueMac,
  writtenConfig,
  writtenEnv,
  type EnvDoc
} from './docs'
import { HubSkew, HubUnreachable } from './client'

/**
 * Config and secrets sync, the client side (spec 2026-12-12 §5, §6). Runs on both machines; the VPS's client talks
 * to its hub in process. One pass:
 *
 * 1. finish a half-applied set (the journal, §5.5) and drain the outbox (pushes made while the hub was away);
 * 2. scan the bots' files (hash scan; no hooks on writers, §5.2) and push what changed since the last sync;
 * 3. pull every change after this machine's `seq` and apply it (staging + rename; idempotent by rev).
 *
 * Bot lifecycle (§5.4): a bot dir that appears is pushed as files (the other side creates the profile); a bot that
 * disappears goes as `delbot` (the other side moves it to the sync trash); a rename is told explicitly (`renamed`)
 * so it is never seen as delete + create.
 */

export interface ConfigHub {
  push(at: number, files: PushFile[], ops: PushOp[]): Promise<PushResult>
  changes(since: number): Promise<{ changes: Change[]; seq: number }>
  /** One document as it is now; null: none, or deleted. */
  doc(path: string): Promise<WireDoc | null>
  mcpPlaces(): Promise<{ profile: string; server: string; place: string }[]>
  /** The hub's clock (this machine's clock plus the measured offset, §12). */
  now(): number
}

export interface ConfigLocal {
  home(): string
  profiles(): string[]
  createProfile(name: string): Promise<void>
  renameProfile(from: string, to: string): Promise<void>
  /** Docs with no file of their own (the cron job definitions, the projects), read at every scan. Null: unreadable. */
  virtualDocs?(profile: string): { rel: string; content: Buffer }[] | null
  /**
   * Applies one of them from the other machine (null: deleted there). Not taken, so not agreed on: `skipped` (no valid
   * document) or `changed` (it was changed here since the scan).
   */
  writeVirtual?(profile: string, rel: string, content: Buffer | null): Promise<'skipped' | 'changed' | void>
  /** One that was agreed on is not here: false when nobody deleted it, so that it is fetched again. Absent: deleted. */
  virtualDeleted?(profile: string, rel: string): boolean
}

export interface ConfigSyncEvents {
  /** §5.6: a save of this machine or the other was replaced; once per bot per hour is the caller's to decide. */
  conflict?(c: { profile: string; path: string; kept: string; lost: string }): void
  /** §12 sync loop: a doc changed too often and is paused. */
  loop?(path: string): void
  /** §5.4: the other machine deleted a bot; it was moved to the sync trash here. */
  botDeleted?(profile: string, trash: string): void
  /** Files over the §12 limits that stay local. */
  tooBig?(profile: string, rels: string[]): void
}

interface DocState {
  rev: number
  sha256: string
}

export interface ConfigState {
  seq: number
  docs: Record<string, DocState>
  /** Per bot: the env doc's rev and the keyed hash of every shared key's value (never the values). */
  env: Record<string, { rev: number; keys: Record<string, string> }>
  bots: string[]
  /** Renames told by this machine's screens, pushed with the next pass. */
  renames: { from: string; to: string }[]
  /**
   * Per bot: the keys that wait here (`heldBack`), with the keyed hash of the value and when it was changed while it
   * waited (0: it has been as it is now from the start). `mac`: which sync key the hash was made with. Absent in a
   * state from before this was kept.
   */
  held?: Record<string, Record<string, { h: string; at: number; mac?: string }>>
  /** Push times per path for the loop guard; paths paused until a time. */
  pushes: Record<string, number[]>
  paused: Record<string, number>
}

const STATE_FILE = 'config-state.json'
const JOURNAL = 'apply.json'
const OUTBOX = 'outbox'
const TRASH = 'trash'
/** One push stays small enough to arrive before its time is up on a slow line too: base64 characters and files. */
export const PUSH_CHARS = 8 * 1024 * 1024
const PUSH_FILES = 2000
export const LOOP_LIMIT = 30
export const LOOP_WINDOW_MS = 10 * 60_000
export const TRASH_DAYS = 30

/** In place of the hash of a doc that must go out with the next scan, also when it is as it was agreed on. */
const UNSENT = 'unsent'

const EMPTY: ConfigState = { seq: 0, docs: {}, env: {}, bots: [], renames: [], pushes: {}, paused: {} }

export function readConfigState(syncDir: string): ConfigState {
  try {
    return { ...EMPTY, ...(JSON.parse(fs.readFileSync(join(syncDir, STATE_FILE), 'utf8')) as Partial<ConfigState>) }
  } catch {
    return { ...EMPTY, docs: {}, env: {}, bots: [], renames: [], pushes: {}, paused: {} }
  }
}

function writeJson(file: string, v: unknown): void {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(v), { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
}

interface Queued {
  at: number
  files: PushFile[]
  ops: PushOp[]
  envBase: Record<string, Record<string, string>>
}

/** A push in parts, in order; the operations go with the first. A file larger than a part goes alone. */
export function pushParts(q: Queued): Queued[] {
  const parts: PushFile[][] = [[]]
  let chars = 0
  for (const f of q.files) {
    const size = f.content?.length ?? 0
    const part = parts[parts.length - 1]
    if (part.length && (chars + size > PUSH_CHARS || part.length >= PUSH_FILES)) {
      parts.push([f])
      chars = size
    } else {
      part.push(f)
      chars += size
    }
  }
  return parts.map((files, i) => ({ ...q, files, ops: i ? [] : q.ops }))
}

function writeAtomic(file: string, data: Buffer | string, mode: number): void {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.sync-tmp`
  fs.writeFileSync(tmp, data, { mode })
  fs.renameSync(tmp, file)
}

const readText = (f: string): string | null => {
  try {
    return fs.readFileSync(f, 'utf8')
  } catch {
    return null
  }
}

export interface ConfigSync {
  pass(): Promise<{ pushed: number; pulled: number; queued: boolean }>
  /** A rename made on this machine (Nisso's rename screen): travels as one operation. */
  renamed(from: string, to: string): void
  state(): ConfigState
}

export function configSync(o: {
  syncDir: string
  self: string
  /** This machine is the VPS (Mac-only MCP servers are written `enabled: false` here, §9). */
  isVps: boolean
  /** The sync key (§6.2): seals .env values before they leave the machine. */
  key: Buffer
  hub: ConfigHub
  local: ConfigLocal
  events?: ConfigSyncEvents
  now?: () => number
}): ConfigSync {
  const now = o.now ?? Date.now
  const ev = o.events ?? {}
  let st = readConfigState(o.syncDir)
  let macOnly = new Map<string, Set<string>>()
  const save = (): void => writeJson(join(o.syncDir, STATE_FILE), st)
  const placesOf = (profile: string): Set<string> => macOnly.get(profile) ?? new Set()
  const ph = (profile: string): string => nissoProfileHome(o.local.home(), profile)

  async function loadPlaces(): Promise<void> {
    const m = new Map<string, Set<string>>()
    let rows: { profile: string; server: string; place: string }[]
    try {
      rows = await o.hub.mcpPlaces()
    } catch (e) {
      // Offline: the last known placements stay; local edits still queue.
      if (e instanceof HubUnreachable) return
      throw e
    }
    for (const r of rows) {
      if (r.place === 'everywhere') continue
      if (!m.has(r.profile)) m.set(r.profile, new Set())
      m.get(r.profile)!.add(r.server)
    }
    macOnly = m
  }

  /**
   * The keys of messaging platforms that are switched off here. They stay here: a token arrives without the switch (§5.3), which means on, so the other machine would start it.
   */
  function heldBack(bot: string, keys: Iterable<string>): string[] {
    const off = switchedOff(readText(join(ph(bot), 'config.yaml')) ?? '')
    const sent = st.env[bot]?.keys ?? {}
    return [...keys].filter((k) => !Object.hasOwn(sent, k) && off.some((p) => k.startsWith(`${p.toUpperCase()}_`)))
  }

  /** When a key that this machine has not sent yet got its value, as far as that is known. */
  function editTimes(bot: string, hashed: Map<string, string>, back: string[], held: ConfigState['held']): Map<string, number> {
    const sent = st.env[bot]?.keys ?? {}
    const was = held?.[bot] ?? held?.[st.renames.find((r) => r.to === bot)?.from ?? bot] ?? {}
    const next: NonNullable<ConfigState['held']>[string] = {}
    const out = new Map<string, number>()
    const mac = valueMac(o.key, null)
    for (const [k, h] of hashed) {
      if (Object.hasOwn(sent, k)) continue
      const w = was[k]
      // Hashes of two sync keys cannot be compared: then it keeps its time.
      if (w) next[k] = { h, at: w.h === h || (w.mac ?? mac) !== mac ? w.at : o.hub.now(), mac }
      // Without the memory a key may have waited for months: it is taken for old. With it, it came after the last look.
      else if (back.includes(k) || (!held && CHANNEL_ENV.test(k))) next[k] = { h, at: held ? o.hub.now() : HELD_AT, mac }
      if (next[k]) out.set(k, next[k].at || HELD_AT)
    }
    // A key stays in here until it was sent: a push that fails must not make it new.
    ;(st.held ??= {})[bot] = next
    return out
  }

  // ---- push ----

  function looping(path: string): boolean {
    const t = now()
    if ((st.paused[path] ?? 0) > t) return true
    const list = (st.pushes[path] ?? []).filter((x) => t - x < LOOP_WINDOW_MS)
    list.push(t)
    st.pushes[path] = list
    if (list.length > LOOP_LIMIT) {
      st.paused[path] = t + LOOP_WINDOW_MS
      ev.loop?.(path)
      return true
    }
    return false
  }

  /** `lost`: docs that are missing here though nobody deleted them. */
  function collect(): { files: PushFile[]; ops: PushOp[]; envBase: Record<string, Record<string, string>>; lost: string[] } {
    const files: PushFile[] = []
    const lost: string[] = []
    const ops: PushOp[] = st.renames.map((r) => ({ kind: 'rename' as const, profile: r.from, to: r.to }))
    const envBase: Record<string, Record<string, string>> = {}
    const bots = o.local.profiles().filter((b) => BOT_NAME.test(b))
    const renamedFrom = new Set(st.renames.map((r) => r.from))
    // A missing profiles dir (an unreadable home) never reads as "every bot deleted".
    const readable = fs.existsSync(join(o.local.home(), 'profiles'))
    for (const gone of st.bots) if (readable && !bots.includes(gone) && !renamedFrom.has(gone) && gone !== 'default') ops.push({ kind: 'delbot', profile: gone })
    const held = st.held && { ...st.held }
    for (const bot of bots) {
      const { docs, tooBig, own } = readBotDocs(o.local.home(), bot, placesOf(bot))
      const virtual = o.local.virtualDocs ? o.local.virtualDocs(bot) : []
      for (const v of virtual ?? []) docs.push({ path: docPath(bot, v.rel), content: v.content, sha256: sha256(v.content) })
      if (tooBig.length) ev.tooBig?.(bot, tooBig)
      const seen = new Set<string>()
      // Unreadable (no jobs file): never read as "every job deleted".
      if (virtual === null) for (const path of Object.keys(st.docs)) if (path.startsWith(`bot/${bot}/`) && isVirtualRel(path.slice(`bot/${bot}/`.length))) seen.add(path)
      for (const d of docs) {
        seen.add(d.path)
        const base = st.docs[d.path]
        if (base?.sha256 === d.sha256) continue
        if (looping(d.path)) continue
        files.push({ path: d.path, baseRev: base?.rev ?? 0, sha256: d.sha256, content: (d.content as Buffer).toString('base64') })
      }
      const prefix = `bot/${bot}/`
      for (const [path, base] of Object.entries(st.docs)) {
        if (!path.startsWith(prefix) || seen.has(path) || base.sha256 === '' || tooBig.some((r) => path === prefix + r) || own.some((d) => path.startsWith(prefix + d))) continue
        const rel = path.slice(prefix.length)
        if (isVirtualRel(rel) && o.local.virtualDeleted?.(bot, rel) === false) {
          lost.push(path)
          continue
        }
        files.push({ path, baseRev: base.rev, sha256: '', content: null })
      }
      // .env, per key (§6.1)
      const keys = envKeys(readText(join(ph(bot), '.env')) ?? '')
      const baseKeys = st.env[bot]?.keys ?? {}
      const hashed = new Map([...keys].map(([k, v]) => [k, valueMac(o.key, v)]))
      const back = heldBack(bot, keys.keys())
      const times = editTimes(bot, hashed, back, held)
      for (const k of back) hashed.delete(k)
      const delta = envDelta(hashed, new Map(Object.entries(baseKeys)))
      if (delta.size) {
        const at = o.hub.now()
        const entries: EnvDoc = {}
        for (const [k, h] of delta) {
          const plain = h === null ? null : (keys.get(k) as string)
          entries[k] = { v: plain === null ? null : sealWith(o.key, plain), h: valueMac(o.key, plain), at: times.get(k) ?? at, by: o.self }
        }
        files.push({ path: `${prefix}${ENV_DOC}`, baseRev: st.env[bot]?.rev ?? 0, sha256: '', content: Buffer.from(JSON.stringify(entries)).toString('base64') })
        envBase[bot] = Object.fromEntries(hashed)
      }
    }
    return { files, ops, envBase, lost }
  }

  function recordPushed(files: PushFile[], revs: Record<string, number>, envBase: Record<string, Record<string, string>>): void {
    for (const f of files) {
      const rev = revs[f.path] ?? st.docs[f.path]?.rev ?? 0
      const p = parseDocPath(f.path)
      if (p?.rel === ENV_DOC) st.env[p.profile] = { rev, keys: envBase[p.profile] ?? st.env[p.profile]?.keys ?? {} }
      else st.docs[f.path] = { rev, sha256: f.content === null ? '' : f.sha256 }
    }
  }

  function afterOps(ops: PushOp[]): void {
    for (const op of ops) {
      const prefix = `bot/${op.profile}/`
      for (const path of Object.keys(st.docs)) {
        if (!path.startsWith(prefix)) continue
        if (op.kind === 'rename' && op.to) st.docs[`bot/${op.to}/${path.slice(prefix.length)}`] = st.docs[path]
        delete st.docs[path]
      }
      if (op.kind === 'rename' && op.to && st.env[op.profile]) st.env[op.to] = st.env[op.profile]
      delete st.env[op.profile]
      if (op.kind === 'rename' && op.to && st.held?.[op.profile]) st.held[op.to] ??= st.held[op.profile]
      delete st.held?.[op.profile]
    }
    st.renames = []
  }

  /** Puts a push in the outbox, in parts. The part names sort in order, and before a whole entry of the same name. */
  function enqueue(name: string, parts: Queued[]): void {
    parts.forEach((p, i) => writeJson(join(o.syncDir, OUTBOX, parts.length > 1 ? `${name}-${String(i).padStart(5, '0')}.json` : `${name}.json`), p))
  }

  async function drainOutbox(): Promise<number> {
    const dir = join(o.syncDir, OUTBOX)
    const list = (): string[] => fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()
    let names: string[] = []
    try {
      names = list()
    } catch {
      return 0
    }
    // An entry too large for one push (queued by an earlier version) is split first. Nothing of it was sent as parts
    // while the whole one is still here, so a crash in between only does the split again.
    for (const name of names) {
      const file = join(dir, name)
      if (fs.statSync(file).size <= PUSH_CHARS) continue
      const parts = pushParts(JSON.parse(fs.readFileSync(file, 'utf8')) as Queued)
      if (parts.length < 2) continue
      enqueue(name.slice(0, -'.json'.length), parts)
      fs.rmSync(file, { force: true })
    }
    names = list()
    let n = 0
    // B8: the queued saves of one file are a chain: each one's base is the rev the one before it got here.
    const chained = new Map<string, number>()
    for (const name of names) {
      const q = JSON.parse(fs.readFileSync(join(dir, name), 'utf8')) as Queued
      q.files = q.files.map((f) => (chained.has(f.path) ? { ...f, baseRev: chained.get(f.path)! } : f))
      const r = await o.hub.push(q.at, q.files, q.ops)
      for (const f of q.files) if (typeof r.revs[f.path] === 'number') chained.set(f.path, r.revs[f.path])
      recordPushed(q.files, r.revs, q.envBase)
      report(r)
      save()
      fs.rmSync(join(dir, name), { force: true })
      n += q.files.length
    }
    return n
  }

  function report(r: PushResult): void {
    for (const c of r.conflicts) ev.conflict?.({ profile: c.profile, path: c.path, kept: c.kept, lost: c.lost })
  }

  // ---- pull / apply ----

  /** What is agreed on after a virtual doc was given to this machine. */
  function taken(c: Change, answer: 'skipped' | 'changed' | void): void {
    if (answer === 'skipped') return
    // The rev stays the one this machine has seen: the hub then compares the two saves.
    if (answer === 'changed') st.docs[c.path] = { rev: st.docs[c.path]?.rev ?? 0, sha256: UNSENT }
    else st.docs[c.path] = { rev: c.rev, sha256: c.kind === 'del' ? '' : (c.sha256 as string) }
  }

  /** Brings back docs that this machine has lost, after everything else was pulled. */
  async function fetchAgain(lost: string[]): Promise<void> {
    for (const path of lost) {
      const doc = await o.hub.doc(path)
      if (doc) await applyChange({ ...{ path, rev: doc.rev, sha256: doc.sha256, content: doc.content }, ...{ seq: st.seq, kind: 'put', arg: null, editedBy: null, editedAt: null } }, new Set())
      else st.docs[path] = { rev: st.docs[path]?.rev ?? 0, sha256: '' }
      save()
    }
  }

  async function applyChange(c: Change, touched: Set<string>): Promise<void> {
    if (c.kind === 'conflict') {
      if (!c.arg) return
      const a = JSON.parse(c.arg) as { kept?: string; lost?: string; by?: string }
      // A conflict this machine pushed was already told from the push answer.
      if (a.kept && a.lost && a.by !== o.self) ev.conflict?.({ profile: c.path.split('/')[1] ?? '', path: c.path, kept: a.kept, lost: a.lost })
      return
    }
    if (c.kind === 'rename' || c.kind === 'delbot') {
      const from = c.path.slice('bot/'.length)
      if (!BOT_NAME.test(from) || from === 'default') return
      if (c.kind === 'rename' && c.arg && BOT_NAME.test(c.arg)) {
        if (fs.existsSync(ph(from)) && !fs.existsSync(ph(c.arg))) await o.local.renameProfile(from, c.arg)
        afterOps([{ kind: 'rename', profile: from, to: c.arg }])
        st.bots = st.bots.map((b) => (b === from ? c.arg! : b))
      } else if (c.kind === 'delbot' && c.arg !== o.self) {
        if (fs.existsSync(ph(from))) {
          const trash = join(o.syncDir, TRASH, `${from}-${now()}`)
          fs.mkdirSync(dirname(trash), { recursive: true, mode: 0o700 })
          fs.renameSync(ph(from), trash)
          ev.botDeleted?.(from, trash)
        }
        afterOps([{ kind: 'delbot', profile: from }])
        st.bots = st.bots.filter((b) => b !== from)
      }
      return
    }
    const p = parseDocPath(c.path)
    if (!p) return
    if (c.kind === 'mcp') {
      touched.add(`mcp:${p.profile}`)
      return
    }
    const home = ph(p.profile)
    if (c.kind === 'put' && p.profile !== 'default' && !fs.existsSync(home)) {
      await o.local.createProfile(p.profile)
      if (!st.bots.includes(p.profile)) st.bots.push(p.profile)
    }
    if (p.rel === ENV_DOC) {
      if (c.kind !== 'put' || c.content === null) return
      const doc = JSON.parse(Buffer.from(c.content, 'base64').toString('utf8')) as EnvDoc
      const shared = new Map<string, string>()
      const keys: Record<string, string> = {}
      const file = join(home, '.env')
      const old = readText(file) ?? ''
      const here = envKeys(old)
      for (const [k, e] of Object.entries(doc)) {
        if (e.v === null) continue
        let plain: string
        try {
          plain = openWith(o.key, e.v)
        } catch {
          // Sealed with the key before it was replaced (spec https pairing D26): the machine that saved it seals it again
          // on its next pass. What is here stays, and is not taken as agreed, so this machine sends it too.
          if (here.has(k)) shared.set(k, here.get(k) as string)
          continue
        }
        shared.set(k, plain)
        keys[k] = valueMac(o.key, plain)
      }
      // Not in the doc only because this machine has not sent them.
      for (const k of heldBack(p.profile, here.keys())) if (!shared.has(k)) shared.set(k, here.get(k) as string)
      const next = writtenEnv(old, shared)
      if (next !== old) writeAtomic(file, next, 0o600)
      st.env[p.profile] = { rev: c.rev, keys }
      return
    }
    if (isVirtualRel(p.rel)) {
      if (c.kind === 'del') {
        taken(c, await o.local.writeVirtual?.(p.profile, p.rel, null))
        return
      }
      if (c.content === null || c.sha256 === null) return
      const data = Buffer.from(c.content, 'base64')
      if (sha256(data) !== c.sha256) throw new Error(`sync: ${c.path} does not match its hash`)
      taken(c, await o.local.writeVirtual?.(p.profile, p.rel, data))
      return
    }
    const file = join(home, p.rel)
    if (c.kind === 'del') {
      if (p.rel !== 'config.yaml') fs.rmSync(file, { force: true })
      st.docs[c.path] = { rev: c.rev, sha256: '' }
      if (p.rel.startsWith('skills/')) touched.add('skills')
      return
    }
    if (c.content === null || c.sha256 === null) return
    const data = Buffer.from(c.content, 'base64')
    if (sha256(data) !== c.sha256) throw new Error(`sync: ${c.path} does not match its hash`)
    if (p.rel === 'config.yaml') {
      const old = readText(file)
      const next = writtenConfig(old, data.toString('utf8'), { macOnly: placesOf(p.profile), isVps: o.isVps })
      if (next !== old) writeAtomic(file, next, 0o644)
    } else {
      let same = false
      try {
        same = sha256(fs.readFileSync(file)) === c.sha256
      } catch {
        /* missing */
      }
      if (!same) writeAtomic(file, data, 0o644)
    }
    if (p.rel.startsWith('skills/')) touched.add('skills')
    st.docs[c.path] = { rev: c.rev, sha256: c.sha256 }
  }

  /** The overlay is re-written for a bot whose Mac-only placements changed (§9). */
  function rewriteOverlay(profile: string): void {
    const file = join(ph(profile), 'config.yaml')
    const old = readText(file)
    if (old === null) return
    const doc = readBotDocs(o.local.home(), profile, placesOf(profile)).docs.find((d) => d.path === `bot/${profile}/config.yaml`)
    if (!doc?.content) return
    const next = writtenConfig(old, doc.content.toString('utf8'), { macOnly: placesOf(profile), isVps: o.isVps })
    if (next !== old) writeAtomic(file, next, 0o644)
  }

  async function applyBatch(changes: Change[], seq: number): Promise<void> {
    const journal = join(o.syncDir, JOURNAL)
    writeJson(journal, { seq, changes })
    const touched = new Set<string>()
    for (const c of changes) await applyChange(c, touched)
    for (const t of touched) if (t.startsWith('mcp:')) rewriteOverlay(t.slice(4))
    // The engine caches the skills index; a changed skills dir must be read again (§3.2).
    if (touched.has('skills')) fs.rmSync(join(o.local.home(), '.skills_prompt_snapshot.json'), { force: true })
    st.seq = Math.max(st.seq, seq)
    save()
    fs.rmSync(journal, { force: true })
  }

  async function resumeJournal(): Promise<void> {
    const journal = join(o.syncDir, JOURNAL)
    if (!fs.existsSync(journal)) return
    const j = JSON.parse(fs.readFileSync(journal, 'utf8')) as { seq: number; changes: Change[] }
    await applyBatch(j.changes, j.seq)
  }

  return {
    state: () => st,
    renamed(from, to) {
      if (!BOT_NAME.test(from) || !BOT_NAME.test(to)) return
      st.renames.push({ from, to })
      st.bots = st.bots.map((b) => (b === from ? to : b))
      save()
    },
    async pass() {
      st = readConfigState(o.syncDir)
      await resumeJournal()
      let pushed = 0
      let pulled = 0
      let queued = false
      try {
        await loadPlaces()
        let down = false
        try {
          pushed += await drainOutbox()
        } catch (e) {
          if (!(e instanceof HubUnreachable)) throw e
          down = true
        }
        const { files, ops, envBase, lost } = collect()
        if (files.length || ops.length) {
          const at = o.hub.now()
          const parts = pushParts({ at, files, ops, envBase })
          try {
            // Still away (the outbox did not drain): this change waits behind the earlier ones.
            if (down) throw new HubUnreachable('outbox not drained')
            while (parts.length) {
              const p = parts[0]
              const r = await o.hub.push(at, p.files, p.ops)
              parts.shift()
              recordPushed(p.files, r.revs, envBase)
              afterOps(p.ops)
              report(r)
              save()
              pushed += p.files.length
            }
          } catch (e) {
            if (!(e instanceof HubUnreachable)) throw e
            // §5.5 offline: queued in order; the state remembers the new hashes so nothing is queued twice.
            enqueue(String(now()).padStart(15, '0'), parts)
            for (const f of parts.flatMap((p) => p.files)) {
              const p = parseDocPath(f.path)
              if (p?.rel === ENV_DOC) st.env[p.profile] = { rev: st.env[p.profile]?.rev ?? 0, keys: envBase[p.profile] ?? {} }
              else st.docs[f.path] = { rev: st.docs[f.path]?.rev ?? 0, sha256: f.content === null ? '' : f.sha256 }
            }
            afterOps(parts.flatMap((p) => p.ops))
            queued = true
          }
        }
        st.bots = o.local.profiles().filter((b) => BOT_NAME.test(b))
        save()
        if (down) queued = true
        if (!queued) {
          for (;;) {
            const r = await o.hub.changes(st.seq)
            if (!r.changes.length) {
              // Only superseded rows in this page: step over them and ask again.
              if (r.seq <= st.seq) break
              st.seq = r.seq
              save()
              continue
            }
            await applyBatch(r.changes, r.seq)
            pulled += r.changes.length
          }
          await fetchAgain(lost)
        }
      } catch (e) {
        save()
        if (e instanceof HubUnreachable || e instanceof HubSkew) return { pushed, pulled, queued: true }
        throw e
      }
      return { pushed, pulled, queued }
    }
  }
}

/** §5.4: deleted bots stay in the sync trash for TRASH_DAYS, then go. */
export function sweepTrash(syncDir: string, now = Date.now()): string[] {
  const dir = join(syncDir, TRASH)
  const gone: string[] = []
  let names: string[] = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return gone
  }
  for (const n of names) {
    const stamp = Number(/-(\d+)$/.exec(n)?.[1] ?? NaN)
    if (Number.isFinite(stamp) && now - stamp > TRASH_DAYS * 86_400_000) {
      fs.rmSync(join(dir, n), { recursive: true, force: true })
      gone.push(n)
    }
  }
  return gone
}
