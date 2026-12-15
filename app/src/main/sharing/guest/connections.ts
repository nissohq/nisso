import fs from 'node:fs'
import { join as joinPath } from 'node:path'
import { z } from 'zod'
import type { SecretBox } from '../../../core/host'
import { LocalizedError } from '../../../shared/i18n/errors'
import { IPC } from '../../../shared/ipc'
import { parseRemote, type ConnectionView, type OwnMcpView, type SharingGuestApi, type ToolAnswer } from '../../../shared/sharing-guest'
import { parseInvite, type GuestPush } from '../../../shared/sharing-protocol'
import { StateFile, stateFilesFrozen } from '../../state-file'
import { date } from './answers'
import { realClock, type Clock } from './clock'
import { Connection, deviceName, newConnection, newKeyConnection, type ConnectionDeps, type StoredConnection } from './connection'
import { failureOf, guestError } from './errors'

export interface ConnectionsDeps {
  userData: string
  /** Seals the tokens. */
  secretBox: SecretBox
  /** A host on this machine may be joined too. */
  dev: boolean
  /** To this machine's windows only, never to the phone. */
  send(channel: string, ...args: unknown[]): void
  /** A save dialog that offers this name; null when cancelled. */
  saveFile(name: string): Promise<string | null>
  onWake(cb: () => void): void
  /** For tests. */
  clock?: Clock
}

const SAVE_AGAIN_MS = 30_000

const text = z.string().nullable()
/** What a host sent before it was checked may be there too. */
const name = text.transform((s) => s && s.slice(0, 200))
const storedSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{16}$/),
  url: z.string(),
  door: z.enum(['tailnet', 'public']).default('tailnet'),
  key: text.default(null), keyId: text.default(null),
  phase: z.enum(['joining', 'joined', 'ended']),
  createdAt: z.number(),
  number: text, request: text, secret: text, token: text, hostName: name, guestName: name, expiresAt: date, lastSeenAt: date
})
/** 2 while one comes in by a public door: an app that knows only 1 would drop its key, and with it the access. It leaves the file alone instead. */
const dataSchema = z.object({ version: z.union([z.literal(1), z.literal(2)]), connections: z.array(z.unknown()) })

/** Without a folder, and nothing that hides the file or what it is. */
function fileName(path: string): string {
  const parts = path.split(/[/\\]/).map((p) => p.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').replace(/^[.\s]+/, ''))
  return (parts.filter(Boolean).at(-1) ?? 'nisso').slice(0, 200)
}

/** One broken window or listener is no reason for a connection to break. */
function quietly(f: () => void): void {
  try {
    f()
  } catch {
    /* its own trouble */
  }
}

/**
 * The hosts this machine is connected to, in `<userData>/guest-connections.json`. Made once, when the app starts, and
 * only where sharing is available. Before the first join it does nothing, and there is no file.
 */
export class Connections implements SharingGuestApi {
  readonly #d: ConnectionsDeps
  readonly #clock: Clock
  readonly #file: StateFile
  #all = new Map<string, Connection>()
  readonly #pushCbs = new Set<(c: Connection, p: GuestPush) => void>()
  readonly #stateCbs = new Set<(c: Connection) => void>()
  readonly #goneCbs = new Set<(id: string) => void>()
  /** Entries of the file that cannot be read: they are left as they are. */
  #strange: unknown[] = []
  /** Invites to a public door whose answer was lost, by their code: the host gives it again, to the same key. */
  readonly #unanswered = new Map<string, StoredConnection>()
  #broken = false
  #listening = false
  #closed = false
  #shown = '[]'
  /** Set while what is on the disk is behind. */
  #saveAgain: (() => void) | null = null

  constructor(d: ConnectionsDeps) {
    this.#d = d
    this.#clock = d.clock ?? realClock
    this.#file = new StateFile(joinPath(d.userData, 'guest-connections.json'))
    const stored = this.#load()
    for (const s of stored) this.#all.set(s.id, new Connection(s, this.#deps()))
    if (stored.length) this.#listen()
    for (const c of this.all()) c.start()
  }

  // ---- SharingGuestApi

  async guestConnections(): Promise<ConnectionView[]> {
    this.#check()
    return this.#views()
  }

  async guestJoin(invite: string): Promise<ConnectionView> {
    this.#check()
    const at = parseInvite(invite, this.#d.dev)
    if (!at) throw guestError('badInvite')
    // An invite works once: first, what comes of it must have its place.
    if (stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    if (!this.#canSeal()) throw guestError('cannotStore')
    const stored = at.door
      ? (this.#unanswered.get(at.code) ?? newKeyConnection(at.url, at.code, this.#d.secretBox, this.#clock.now()))
      : newConnection(at.url, this.#clock.now())
    const c = new Connection(stored, this.#deps())
    this.#keep(new Map(this.#all).set(c.id, c))
    this.#listen()
    this.#show()
    try {
      await c.join({ code: at.code, device: deviceName() })
      this.#unanswered.delete(at.code)
    } catch (e) {
      c.close()
      // Not when the app quits meanwhile.
      if (!this.#closed && this.#all.delete(c.id)) this.#save()
      this.#show()
      if (at.door && failureOf(e) === 'unreachable') this.#unanswered.set(at.code, stored)
      throw failureOf(e) === 'refused' ? guestError('inviteRefused') : e
    }
    // It takes the place of what has ended there.
    for (const old of this.all()) {
      if (old !== c && old.stored.phase === 'ended' && old.stored.url === at.url) await this.guestForget(old.id).catch(() => {}) // the owner can still remove it
    }
    return c.view()
  }

  async guestRetry(id: string): Promise<void> {
    this.#check()
    this.#need(id).retry()
  }

  async guestForget(id: string): Promise<void> {
    this.#check()
    const c = this.#need(id)
    const rest = new Map(this.#all)
    rest.delete(id)
    // With what the file holds of it besides: that would come back at the next start, with its token.
    const strange = this.#strange
    this.#strange = strange.filter((e) => !(e && typeof e === 'object' && 'id' in e && e.id === id))
    try {
      this.#keep(rest)
    } catch (e) {
      this.#strange = strange
      throw e
    }
    c.close()
    this.#show()
    for (const cb of this.#goneCbs) quietly(() => cb(id))
  }

  async guestDownload(bot: string, path: string): Promise<string | null> {
    this.#check()
    const at = parseRemote(bot)
    if (!at) throw guestError('unknown')
    const c = this.#need(at.connection)
    const target = await this.#d.saveFile(fileName(path))
    if (target === null) return null
    await c.download(at.id, path, target)
    return target
  }

  // ---- the guest's own MCP servers (Task 8)

  async guestOwnMcp(_connection: string): Promise<OwnMcpView> {
    throw new LocalizedError('sharing.notYet')
  }

  async guestLendMcp(_connection: string, _server: string, _on: boolean): Promise<OwnMcpView> {
    throw new LocalizedError('sharing.notYet')
  }

  async guestForgetAlways(_connection: string, _server: string, _tool: string): Promise<OwnMcpView> {
    throw new LocalizedError('sharing.notYet')
  }

  async guestAnswerTool(_id: string, _answer: ToolAnswer): Promise<void> {
    throw new LocalizedError('sharing.notYet')
  }

  // ---- for routeRemote

  find(id: string): Connection | null {
    return this.#all.get(id) ?? null
  }

  all(): Connection[] {
    return [...this.#all.values()]
  }

  /** To this machine's windows only. */
  send(channel: string, ...args: unknown[]): void {
    if (!this.#closed) this.#d.send(channel, ...args)
  }

  /** What a live host pushed about a session. */
  onPush(cb: (c: Connection, p: GuestPush) => void): void {
    this.#pushCbs.add(cb)
  }

  /** Its view changed; `c.state` may be the same. */
  onState(cb: (c: Connection) => void): void {
    this.#stateCbs.add(cb)
  }

  /** It was forgotten. */
  onGone(cb: (id: string) => void): void {
    this.#goneCbs.add(cb)
  }

  /** Ends every connection, and keeps them for the next start. */
  close(): void {
    if (this.#closed) return
    for (const c of this.all()) c.close()
    if (this.#saveAgain) quietly(() => this.#write())
    this.#closed = true
    this.#saveAgain?.()
    this.#saveAgain = null
  }

  get clock(): Clock {
    return this.#clock
  }

  // ----

  #deps(): ConnectionDeps {
    return {
      secretBox: this.#d.secretBox,
      dev: this.#d.dev,
      clock: this.#clock,
      save: () => this.#save(),
      mayKeep: () => !stateFilesFrozen() && this.#canSeal(),
      push: (c, p) => this.#pushCbs.forEach((cb) => quietly(() => cb(c, p))),
      changed: (c) => {
        this.#show()
        this.#stateCbs.forEach((cb) => quietly(() => cb(c)))
      }
    }
  }

  #canSeal(): boolean {
    try {
      this.#d.secretBox.seal('x')
      return true
    } catch {
      return false
    }
  }

  #need(id: string): Connection {
    const c = this.#all.get(id)
    if (!c) throw guestError('unknown')
    return c
  }

  #views(): ConnectionView[] {
    return this.all().map((c) => c.view())
  }

  #show(): void {
    if (this.#closed) return
    const views = this.#views()
    const shown = JSON.stringify(views)
    if (shown === this.#shown) return
    this.#shown = shown
    quietly(() => this.#d.send(IPC.guestChanged, views))
  }

  #listen(): void {
    if (this.#listening) return
    this.#listening = true
    this.#d.onWake(() => {
      for (const c of this.all()) c.start()
    })
  }

  #check(): void {
    if (this.#broken) throw guestError('storeBroken')
  }

  // Not StateFile.read: that takes a broken file for a missing one.
  #load(): StoredConnection[] {
    let entries: unknown[]
    try {
      entries = dataSchema.parse(JSON.parse(fs.readFileSync(this.#file.path, 'utf8'))).connections
    } catch (e) {
      this.#broken = (e as NodeJS.ErrnoException).code !== 'ENOENT'
      return []
    }
    const good = new Map<string, StoredConnection>()
    for (const e of entries) {
      const r = storedSchema.safeParse(e)
      if (r.success && !good.has(r.data.id)) good.set(r.data.id, r.data)
      else this.#strange.push(e)
    }
    if (this.#strange.length) console.warn(`guest-connections.json: ${this.#strange.length} of ${entries.length} entries left out, they cannot be read`)
    return [...good.values()]
  }

  /** These are all from now on, if that can be written. */
  #keep(all: Map<string, Connection>): void {
    const before = this.#all
    this.#all = all
    try {
      this.#write()
    } catch (e) {
      this.#all = before
      throw e instanceof LocalizedError ? e : guestError('cannotStore')
    }
  }

  #write(): void {
    // StateFile.write drops what is written during a move, and says nothing.
    if (stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    const entries = [...this.all().map((c) => c.stored), ...this.#strange]
    const isPublic = (e: unknown): boolean => !!e && typeof e === 'object' && 'door' in e && e.door === 'public'
    if (entries.length) this.#file.write({ version: entries.some(isPublic) ? 2 : 1, connections: entries }, 0o600)
    else this.#file.remove()
    this.#saveAgain?.()
    this.#saveAgain = null
  }

  /** In the background: one that fails is tried again. */
  #save(): void {
    if (this.#closed) return
    try {
      this.#write()
    } catch {
      this.#saveAgain ??= this.#clock.after(SAVE_AGAIN_MS, () => {
        this.#saveAgain = null
        this.#save()
      })
    }
  }
}
