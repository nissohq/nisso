import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join as joinPath } from 'node:path'
import { z } from 'zod'
import { LocalizedError } from '../../../shared/i18n/errors'
import { IPC } from '../../../shared/ipc'
import { remoteBot, remoteSession, type OwnMcpServer, type OwnMcpView, type ToolAnswer, type ToolQuestion } from '../../../shared/sharing-guest'
import { GUEST_MCP_LIMITS, GUEST_MCP_TIMES, MCP_NAME, type GuestBot, type GuestToolCall, type GuestToolOutcome, type OfferedServer, type OfferedTool } from '../../../shared/sharing-protocol'
import { StateFile, stateFilesFrozen } from '../../state-file'
import { realClock, type Clock } from './clock'
import type { Connection } from './connection'
import type { Connections } from './connections'
import { guestError } from './errors'
import { readLendable, secretsOf, type LocalServer } from './mcp-config'
import { judge, type TurnWindows, type Verdict } from './mcp-gate'
import type { ToolRunner } from './mcp-runner'

// The guest lends a host's bots the MCP servers of its own main bot. A server runs only while the guest lends it and a
// live host has a bot that allows it; a call runs only for what was offered to that bot, within a turn this app itself
// started, and once the guest allowed it (or chose "always" for that tool). Nothing of a call is logged.

/**
 * `guest-mcp.json` (version 2), per connection: what is lent, and the tools allowed for good, by bot (share) and server.
 * A "yes, always" for one bot never skips the question for another bot of the same host.
 */
interface Entry {
  lent: string[]
  always: Record<string, Record<string, string[]>>
}

const name = z.string().regex(MCP_NAME).refine((n) => n !== '__proto__')
const share = z.string().regex(/^[\w.:@-]{1,200}$/).refine((n) => n !== '__proto__')
const lent = z.array(name).max(GUEST_MCP_LIMITS.servers * 4)
const tools = z.record(name, z.array(name).max(GUEST_MCP_LIMITS.tools))
const connectionId = z.string().regex(/^[0-9a-f]{16}$/)
const fileSchema = z.object({ version: z.literal(2), connections: z.record(connectionId, z.object({ lent, always: z.record(share, tools) })) })
/** Its "always" named no bot: it is dropped, and the guest is asked again. */
const fileV1 = z.object({ version: z.literal(1), connections: z.record(connectionId, z.object({ lent, always: tools })) })
/** Calls of one connection that wait for the guest or run at once; more are refused unasked. */
const PENDING = 4
/** From a call's arrival, the guest's question and the tool together: the host's relay gives up a little later. */
const BUDGET_MS = GUEST_MCP_TIMES.relay - 5_000

const ANSWERS: ReadonlySet<string> = new Set<ToolAnswer>(['once', 'always', 'refuse'])
const empty = (): Entry => ({ lent: [], always: {} })

interface Running {
  state: 'starting' | 'on' | 'failed'
  tools: OfferedTool[]
}

/** A call of the host's, from its arrival until it is answered. */
interface Pending {
  c: Connection
  share: string
  call: GuestToolCall
  /** When it came, by the gate's clock. */
  at: number
  abort: AbortController
  /** The card's id, while it is on screen. */
  question: string | null
  /** Takes the card back with this answer. */
  answer: ((a: ToolAnswer | null) => void) | null
  /** It was taken back: why. `cancel`: the host did, and wants no answer. */
  withdrawn: 'cancel' | 'notOffered' | 'notInTurn' | 'gone' | null
}

const at = (connection: string, call: string): string => `${connection}\n${call}`

/**
 * What one offer may hold: the host refuses one past GUEST_MCP_LIMITS whole. Kept in lent order, tool by tool: the
 * rest is left out, and how much of each server, for screen 16.
 */
export function withinLimits(servers: OfferedServer[]): { offer: OfferedServer[]; leftOut: Map<string, number> } {
  const offer: OfferedServer[] = []
  const leftOut = new Map<string, number>()
  let room = GUEST_MCP_LIMITS.tools
  for (const s of servers) {
    const take = offer.length < GUEST_MCP_LIMITS.servers ? Math.min(room, s.tools.length) : 0
    if (take > 0) {
      offer.push(take === s.tools.length ? s : { name: s.name, tools: s.tools.slice(0, take) })
      room -= take
    }
    leftOut.set(s.name, s.tools.length - take)
  }
  return { offer, leftOut }
}

export class GuestMcp {
  readonly #d: { connections: Connections; windows: TurnWindows; runner: ToolRunner; home(): string; userData: string; send(channel: string, ...args: unknown[]): void }
  readonly #clock: Clock
  readonly #file: StateFile
  /** Null: the file cannot be read; then nothing is lent. */
  #data: Map<string, Entry> | null
  readonly #servers = new Map<string, Running>()
  /** What the host took, by connection and share. */
  readonly #offered = new Map<string, Map<string, OfferedServer[]>>()
  /** By connection and call id. */
  readonly #calls = new Map<string, Pending>()
  /** By the card's id. */
  readonly #questions = new Map<string, Pending>()
  readonly #live = new Set<string>()
  #chain: Promise<void> = Promise.resolve()
  #next: Promise<void> | null = null
  #closed = false

  constructor(d: { connections: Connections; windows: TurnWindows; runner: ToolRunner; home(): string; userData: string; send(channel: string, ...args: unknown[]): void; clock?: Clock }) {
    this.#d = d
    this.#clock = d.clock ?? realClock
    this.#file = new StateFile(joinPath(d.userData, 'guest-mcp.json'))
    this.#data = this.#load()
    const { connections } = d
    connections.onPush((c, p) => {
      if (this.#closed) return
      if (p.type === 'mcpCall') void this.#onCall(c, p.share, p.call)
      else if (p.type === 'mcpCancel') this.#withdraw((x) => x.c.id === c.id && x.call.id === p.call, 'cancel')
    })
    connections.onState((c) => {
      if (this.#closed) return
      if (c.state === 'live') this.#live.add(c.id)
      else if (this.#live.delete(c.id)) this.#lost(c.id)
      this.#changed() // its state, or what its bots allow
      void this.#schedule()
    })
    connections.onGone((id) => {
      if (this.#closed) return
      this.#live.delete(id)
      this.#lost(id)
      if (this.#data?.delete(id)) {
        try {
          this.#save()
        } catch {
          // kept on the disk; it lends nothing without its connection
        }
      }
      this.#changed()
      void this.#schedule()
    })
    for (const c of connections.all()) if (c.state === 'live') this.#live.add(c.id)
    if (this.#live.size) void this.#schedule()
  }

  // ---- SharingGuestApi

  async guestOwnMcp(connection: string): Promise<OwnMcpView> {
    this.#check()
    return this.#view(this.#need(connection))
  }

  async guestLendMcp(connection: string, server: string, on: boolean): Promise<OwnMcpView> {
    this.#check()
    const c = this.#need(connection)
    if (!MCP_NAME.test(server) || server === '__proto__') throw guestError('mcpUnknown')
    if (on && !this.#lendable().some((s) => s.name === server)) throw guestError('mcpUnknown')
    const before = this.#entry(c.id)
    const lent = on ? [...new Set([...before.lent, server])] : before.lent.filter((n) => n !== server)
    this.#put(c.id, { ...before, lent })
    if (on && this.#servers.get(server)?.state === 'failed') this.#servers.delete(server) // switched on again: tried again
    this.#review()
    await this.#schedule()
    return this.#view(c)
  }

  async guestForgetAlways(connection: string, server: string, tool: string): Promise<OwnMcpView> {
    this.#check()
    const c = this.#need(connection)
    const before = this.#entry(c.id)
    // For every bot of the connection: the screen names the tool, and forgetting asks more, never less.
    let changed = false
    const always: Entry['always'] = {}
    for (const [bot, servers] of Object.entries(before.always)) {
      const rest = { ...servers }
      if (Object.hasOwn(rest, server) && rest[server].includes(tool)) {
        changed = true
        rest[server] = rest[server].filter((t) => t !== tool)
        if (!rest[server].length) delete rest[server]
      }
      if (Object.keys(rest).length) always[bot] = rest
    }
    if (changed) this.#put(c.id, { ...before, always })
    return this.#view(c)
  }

  async guestAnswerTool(id: string, answer: ToolAnswer): Promise<void> {
    if (typeof answer !== 'string' || !ANSWERS.has(answer)) throw guestError('unknown')
    this.#questions.get(id)?.answer?.(answer)
  }

  /** On quit: every card goes and every server ends. */
  async close(): Promise<void> {
    if (this.#closed) return
    this.#withdraw(() => true, 'gone')
    this.#closed = true
    await this.#chain.catch(() => {})
    this.#servers.clear()
    await this.#d.runner.stop()
  }

  // ---- a call

  async #onCall(c: Connection, share: string, call: GuestToolCall): Promise<void> {
    const k = at(c.id, call.id)
    if (this.#calls.has(k)) return
    if ([...this.#calls.values()].filter((x) => x.c.id === c.id).length >= PENDING) {
      // A host that floods gets no cards and runs nothing.
      if (!this.#closed) await c.call('mcpResult', call.id, { ok: false, reason: 'refused' }).catch(() => {})
      return
    }
    const p: Pending = { c, share, call, at: this.#clock.now(), abort: new AbortController(), question: null, answer: null, withdrawn: null }
    this.#calls.set(k, p)
    let outcome: GuestToolOutcome | null
    try {
      outcome = await this.#decide(p)
    } catch {
      outcome = { ok: false, reason: 'failed' }
    } finally {
      this.#calls.delete(k)
    }
    if (outcome && !this.#closed) await c.call('mcpResult', call.id, outcome).catch(() => {}) // the host gives up by itself
  }

  /** Null: nothing is to be answered. */
  async #decide(p: Pending): Promise<GuestToolOutcome | null> {
    const refuse = (reason: 'refused' | 'notOffered' | 'notInTurn'): GuestToolOutcome => ({ ok: false, reason })
    const taken = (): GuestToolOutcome | null => (p.withdrawn === 'cancel' ? null : { ok: false, reason: p.withdrawn ?? 'gone' })
    let size: number
    try {
      size = JSON.stringify(p.call.args).length
    } catch {
      return refuse('refused')
    }
    if (size > GUEST_MCP_LIMITS.args) return refuse('refused')
    const first = this.#verdict(p)
    if ('refuse' in first) return refuse(first.refuse)
    if ('ask' in first) {
      const a = await this.#ask(p)
      if (p.withdrawn) return taken()
      if (a !== 'once' && a !== 'always') return refuse('refused')
      if (a === 'always') this.#allow(p)
      // Meanwhile the turn may have ended, or the server been switched off.
      const again = this.#verdict(p)
      if ('refuse' in again) return refuse(again.refuse)
    }
    // What the question took is no longer the tool's; and a tool may echo what another lendable server was given.
    const timeoutMs = BUDGET_MS - (this.#clock.now() - p.at)
    if (timeoutMs <= 0) return { ok: false, reason: 'timeout' }
    const secrets = this.#lendable().flatMap(secretsOf)
    const outcome = await this.#d.runner.call(p.call.server, p.call.tool, p.call.args, p.abort.signal, { timeoutMs, secrets })
    return p.withdrawn ? taken() : outcome
  }

  /** As things stand now; the host's word counts for nothing. */
  #verdict(p: Pending): Verdict {
    const { c, share, call } = p
    if (this.#closed || c.state !== 'live') return { refuse: 'notInTurn' }
    const entry = this.#entry(c.id)
    const offered = this.#allows(c, share) ? this.#offered.get(c.id)?.get(share) ?? [] : []
    const still = offered.filter((s) => entry.lent.includes(s.name) && this.#servers.get(s.name)?.state === 'on')
    return judge({ offered: still, always: this.#alwaysOf(entry, share), inTurn: this.#d.windows.holds(c.id, call.session, call.key, share) }, call)
  }

  #ask(p: Pending): Promise<ToolAnswer | null> {
    return new Promise((resolve) => {
      const id = randomUUID()
      const { c, share, call } = p
      const bot = c.view().bots.find((b) => b.share === share)
      const tool = this.#offered.get(c.id)?.get(share)?.find((s) => s.name === call.server)?.tools.find((t) => t.name === call.tool)
      let stop = (): void => {}
      p.question = id
      p.answer = (a) => {
        stop()
        p.answer = null
        p.question = null
        this.#questions.delete(id)
        this.#d.send(IPC.guestToolDone, id)
        resolve(a)
      }
      stop = this.#clock.after(GUEST_MCP_TIMES.ask, () => p.answer?.(null))
      this.#questions.set(id, p)
      const q: ToolQuestion = {
        id, bot: remoteBot(c.id, share), session: remoteSession(c.id, this.#d.windows.viewOf(c.id, call.session)),
        botName: bot?.name ?? '', hostName: c.view().hostName ?? '', server: call.server, tool: call.tool, args: call.args, readOnly: tool?.readOnly === true
      }
      this.#d.send(IPC.guestToolAsk, q)
    })
  }

  #allow(p: Pending): void {
    const { server, tool } = p.call
    const before = this.#entry(p.c.id)
    const mine = this.#alwaysOf(before, p.share)
    const tools = Object.hasOwn(mine, server) ? mine[server] : []
    // Never a key the file would refuse at the next load: it runs this once, and is asked again.
    if (tools.includes(tool) || !share.safeParse(p.share).success) return
    try {
      this.#put(p.c.id, { ...before, always: { ...before.always, [p.share]: { ...mine, [server]: [...tools, tool] } } })
    } catch {
      // It runs this once; "always" is asked again next time.
    }
  }

  /** Takes back every call `which` picks: its card goes, and what runs is aborted. */
  #withdraw(which: (p: Pending) => boolean, why: NonNullable<Pending['withdrawn']>): void {
    for (const p of [...this.#calls.values()]) {
      if (!which(p) || p.withdrawn) continue
      p.withdrawn = why
      p.abort.abort()
      p.answer?.(null)
    }
  }

  /** Takes back the calls that would no longer run. */
  #review(): void {
    for (const p of [...this.#calls.values()]) {
      const v = this.#verdict(p)
      if ('refuse' in v) this.#withdraw((x) => x === p, v.refuse)
    }
  }

  #lost(id: string): void {
    this.#d.windows.dropped(id)
    this.#offered.delete(id)
    this.#withdraw((p) => p.c.id === id, 'gone')
  }

  // ---- servers and offers

  /** One at a time; asked again while one waits, the waiting one does it. */
  #schedule(): Promise<void> {
    if (this.#next) return this.#next
    const next = this.#chain.then(() => {
      this.#next = null
      return this.#reconcile()
    })
    this.#next = next.catch(() => {})
    this.#chain = this.#next
    return this.#next
  }

  async #reconcile(): Promise<void> {
    if (this.#closed) return
    const lendable = new Map(this.#lendable().map((s) => [s.name, s]))
    const { connections, runner } = this.#d
    const live = connections.all().filter((c) => c.state === 'live')
    const need = new Map<string, LocalServer>()
    for (const c of live) {
      if (!this.#readyBots(c).length) continue
      for (const n of this.#entry(c.id).lent) {
        const s = lendable.get(n)
        if (s) need.set(n, s)
      }
    }
    for (const n of [...this.#servers.keys()]) {
      if (need.has(n)) continue
      this.#servers.delete(n)
      this.#changed()
      this.#review()
      await runner.stop(n)
    }
    for (const [n, s] of need) {
      if (this.#servers.has(n)) continue
      const r: Running = { state: 'starting', tools: [] }
      this.#servers.set(n, r)
      this.#changed()
      try {
        r.tools = await runner.start(s)
        r.state = 'on'
      } catch {
        r.state = 'failed'
      }
      if (this.#closed) return
      this.#changed()
    }
    for (const c of connections.all()) {
      if (c.state !== 'live') {
        this.#offered.delete(c.id)
        continue
      }
      const mine = this.#offered.get(c.id) ?? new Map<string, OfferedServer[]>()
      this.#offered.set(c.id, mine)
      const ready = this.#readyBots(c)
      for (const share of [...mine.keys()]) if (!ready.some((b) => b.share === share)) mine.delete(share) // the host forgot it too
      const want = this.#lending(c, need).offer
      for (const b of ready) {
        const had = mine.get(b.share)
        if (had ? JSON.stringify(had) === JSON.stringify(want) : !want.length) continue
        // Fewer tools first: what is withdrawn counts at once.
        if (had) mine.set(b.share, had.filter((s) => want.some((w) => w.name === s.name)))
        try {
          await c.call('mcpOffer', b.share, want)
          mine.set(b.share, want)
        } catch {
          mine.delete(b.share) // offered again at the next change
        }
        if (this.#closed) return
      }
    }
    this.#review()
  }

  /** What is offered to each bot of the connection, of the servers in `lendable`, and what the limits leave out. */
  #lending(c: Connection, lendable: { has(name: string): boolean }): ReturnType<typeof withinLimits> {
    return withinLimits(
      this.#entry(c.id).lent.flatMap((n) => {
        const r = this.#servers.get(n)
        return lendable.has(n) && r?.state === 'on' ? [{ name: n, tools: r.tools }] : []
      })
    )
  }

  /** Only a bot whose hello says so is ever sent `mcpOffer`: an older host would end the connection. */
  #readyBots(c: Connection): GuestBot[] {
    return c.view().bots.filter((b) => b.rules.guestMcp === true && b.state === 'ready' && share.safeParse(b.share).success)
  }

  #allows(c: Connection, share: string): boolean {
    return this.#readyBots(c).some((b) => b.share === share)
  }

  #lendable(): LocalServer[] {
    try {
      return readLendable(this.#d.home()).servers
    } catch {
      return []
    }
  }

  #view(c: Connection): OwnMcpView {
    let found: ReturnType<typeof readLendable> = { servers: [], refused: [] }
    try {
      found = readLendable(this.#d.home())
    } catch {
      // as if there were none
    }
    const entry = this.#entry(c.id)
    const active = c.state === 'live' && this.#readyBots(c).length > 0
    const names = new Map(c.view().bots.map((b) => [b.share, b.name]))
    const leftOut = active ? this.#lending(c, new Set(found.servers.map((s) => s.name))).leftOut : new Map<string, number>()
    const servers: OwnMcpServer[] = found.servers.map((s) => {
      const lent = entry.lent.includes(s.name)
      const running = lent && active ? this.#servers.get(s.name) : undefined
      const state = running?.state ?? 'off'
      // "Always" is per bot; forgetting it (guestForgetAlways) is for every bot of the host, so the screen says which.
      const byTool = new Map<string, string[]>()
      for (const [bot, m] of Object.entries(entry.always)) {
        if (!Object.hasOwn(m, s.name)) continue
        for (const tool of m[s.name]) byTool.set(tool, [...(byTool.get(tool) ?? []), names.get(bot) ?? ''])
      }
      return {
        name: s.name,
        lent,
        state,
        always: [...byTool.keys()],
        alwaysFor: [...byTool].map(([tool, bots]) => ({ tool, bots })),
        tools: state === 'on' ? running!.tools.length - (leftOut.get(s.name) ?? 0) : 0,
        leftOut: state === 'on' ? (leftOut.get(s.name) ?? 0) : 0
      }
    })
    return { connection: c.id, allowed: c.view().bots.some((b) => b.rules.guestMcp === true), servers, refused: found.refused }
  }

  // ---- guest-mcp.json

  #need(id: string): Connection {
    const c = this.#d.connections.find(id)
    if (!c) throw guestError('unknown')
    return c
  }

  #check(): void {
    if (!this.#data) throw guestError('mcpBroken')
  }

  #alwaysOf(e: Entry, share: string): Record<string, string[]> {
    return Object.hasOwn(e.always, share) ? e.always[share] : {}
  }

  #entry(id: string): Entry {
    return this.#data?.get(id) ?? empty()
  }

  #put(id: string, e: Entry): void {
    const data = this.#data
    if (!data) throw guestError('mcpBroken')
    const before = data.get(id)
    data.set(id, e)
    try {
      this.#save()
    } catch (err) {
      if (before) data.set(id, before)
      else data.delete(id)
      throw err instanceof LocalizedError ? err : guestError('cannotStore')
    }
    this.#changed()
  }

  /** Screen 16 asks again: a server started or failed, something was lent or forgotten, a host changed. */
  #changed(): void {
    if (!this.#closed) this.#d.send(IPC.guestMcpChanged)
  }

  // Not StateFile.read: that takes a broken file for a missing one.
  #load(): Map<string, Entry> | null {
    let raw: string
    try {
      raw = fs.readFileSync(this.#file.path, 'utf8')
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? new Map() : null
    }
    try {
      const json: unknown = JSON.parse(raw)
      const v1 = fileV1.safeParse(json)
      if (v1.success) return new Map(Object.entries(v1.data.connections).map(([id, e]) => [id, { lent: e.lent, always: {} }]))
      return new Map(Object.entries(fileSchema.parse(json).connections))
    } catch {
      return null
    }
  }

  #save(): void {
    if (stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    const data = this.#data
    if (!data) return
    const connections: Record<string, Entry> = {}
    for (const [id, e] of data) if (e.lent.length || Object.keys(e.always).length) connections[id] = e
    if (Object.keys(connections).length) this.#file.write({ version: 2, connections }, 0o600)
    else this.#file.remove()
  }
}
