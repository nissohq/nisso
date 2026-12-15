import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { decodeError, encodeError, LocalizedError } from '../../shared/i18n/errors'
import type { Share, ShareRules } from '../../shared/sharing'
import type { GuestView, InviteView, JoinRequest } from '../../shared/sharing-host'
import type { ClaimAnswer, DoorName, JoinAnswer } from '../../shared/sharing-protocol'
import { keyIdOf } from '../../core/auth/keys'
import { StateFile, stateFilesFrozen } from '../state-file'
import type { ShareService } from './service'
import { rulesSchema } from './store'

// Who may use the host's shares: invites, requests to join, and the guests. Making, starting and stopping a share can
// take a minute, so whether a guest is let in never waits for it, nor depends on it: that is decided by what is on
// record, and the shares follow.

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_FAILURES = 5
const RETRY_MS = 30 * 1000
/**
 * How long a stop is waited for; then it counts as failed. Stopping a share takes at most 50 s (10 for its turns, twice
 * 20 for its processes), and twice that when it overtakes something.
 */
const GIVE_UP_MS = 120 * 1000
const LAST_SEEN_INTERVAL_MS = 60 * 1000
const MAX_NAME = 60
/** How long the key of one who was refused is kept, only to tell them so. */
const REFUSED_MS = 30 * DAY_MS
/** How long the public door stays open for them, to hear it. */
const GRACE_MS = 10 * 60 * 1000

/** The `login` of one who comes in by the public door. No login of Tailscale's is ever taken that starts like this. */
const KEY_LOGIN = 'key:'

const hash = z.string().regex(/^[0-9a-f]{64}$/)
const door = z.enum(['tailnet', 'public']).default('tailnet')
const offerSchema = z.object({ sourceProfile: z.string().min(1), rules: rulesSchema })
const guestSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  device: z.string(),
  login: z.string().min(1),
  door,
  /** Of the public door only. */
  publicKey: z.string().optional(),
  /** Null until they have collected it. */
  tokenHash: hash.nullable(),
  /** `ending`: revoked, and something of theirs is left. */
  state: z.enum(['active', 'suspended', 'ending']),
  expiresAt: z.number().nullable(),
  createdAt: z.number(),
  lastSeenAt: z.number().nullable(),
  /** Shares still to be made, under these ids. `reason`: why one could not be. */
  planned: z.array(offerSchema.extend({ id: z.string(), reason: z.string().nullable() })),
  /** While ending. */
  deleteProfile: z.boolean().optional()
})
const inviteSchema = z.object({
  id: z.string().min(1),
  door,
  codeHash: hash,
  guestName: z.string(),
  accessUntil: z.number().nullable(),
  expiresAt: z.number(),
  failures: z.number().int(),
  shares: z.array(offerSchema)
})
const requestSchema = z.object({
  id: z.string().min(1),
  /** At the public door that of the invite's code: the same request asked again is known by it. */
  secretHash: hash,
  login: z.string().min(1),
  door,
  publicKey: z.string().optional(),
  device: z.string(),
  guestName: z.string(),
  number: z.string(),
  at: z.number(),
  dies: z.number(),
  accessUntil: z.number().nullable(),
  shares: z.array(offerSchema),
  /** The guest it became, once approved. */
  guest: z.string().nullable()
})
/** Whose a share profile was that stays, or is to stay, after its share. */
const keptSchema = z.object({ profile: z.string(), sourceProfile: z.string(), botName: z.string(), guestName: z.string(), endedAt: z.number() })
const endedSchema = z.object({ share: z.string(), sourceProfile: z.string(), guestName: z.string(), endedAt: z.number() })
const dataSchema = z.object({
  /** 2 once there was an invite to the public door. An app that knows only 1 then lets nobody in and leaves the file alone;
   * it would drop the keys otherwise. */
  version: z.union([z.literal(1), z.literal(2)]),
  on: z.boolean(),
  guests: z.array(guestSchema),
  invites: z.array(inviteSchema),
  requests: z.array(requestSchema),
  kept: z.array(keptSchema).default([]),
  /** The shares that ended, for what was taught in them. */
  ended: z.array(endedSchema).default([]),
  refusedKeys: z.array(z.object({ key: z.string(), publicKey: z.string(), until: z.number() })).optional()
})
type Data = z.infer<typeof dataSchema>
type StoredGuest = z.infer<typeof guestSchema>
type Planned = StoredGuest['planned'][number]
export type KeptProfile = z.infer<typeof keptSchema>
export type EndedRecord = z.infer<typeof endedSchema>

/** Who it is that was let in. */
export type Guest = Pick<StoredGuest, 'id' | 'name' | 'device' | 'login' | 'expiresAt'>
export type GuestInfo = Omit<GuestView, 'connected' | 'shares'>
/** How it stands with a key of the public door. `refused` and the two others are only to be said to one who has proven it. */
export type KeyStanding = { publicKey: string; state: 'waiting' | 'active' | 'refused' | 'suspended' | 'expired' }
export type Verdict = { guest: Guest } | { error: 'refused' | 'suspended' | 'expired' }
export type GuestShares = Pick<ShareService, 'list' | 'get' | 'create' | 'update' | 'start' | 'stop' | 'end' | 'recover'>

/** What was to be kept out, but could not be put into the file of guests. */
const barsSchema = z.object({
  off: z.boolean(),
  guests: z.record(z.string(), z.object({ state: z.enum(['suspended', 'ending']), deleteProfile: z.boolean() }))
})
type Bars = z.infer<typeof barsSchema>
const noBars = (): Bars => ({ off: false, guests: {} })

function endGuest(d: Data, g: StoredGuest, deleteProfile: boolean): void {
  // Once its profiles are to be deleted, they are.
  g.deleteProfile = deleteProfile || (g.state === 'ending' && g.deleteProfile === true)
  g.state = 'ending'
  g.tokenHash = null
  g.planned = []
  d.requests = d.requests.filter((r) => r.guest !== g.id)
}

/**
 * `<userData>/sharing-guests.json`. A file that cannot be read is an error, never "no guests".
 *
 * What ends access holds also when it cannot be stored there (during a move, or while it is broken): it is then noted
 * in a file of its own, `sharing-kept-out.json`, if that can be written, until the next save that works.
 */
export class GuestStore {
  private readonly file: StateFile
  private readonly barsPath: string
  private bars: Bars | null = null

  constructor(userData: string) {
    this.file = new StateFile(join(userData, 'sharing-guests.json'))
    this.barsPath = join(userData, 'sharing-kept-out.json')
  }

  /** Keeps this guest, or (null) everyone, out from now on. */
  bar(guest: string | null, how: Bars['guests'][string]): void {
    let bars = noBars()
    try {
      bars = this.loadBars()
    } catch {
      bars.off = true // whom it kept out cannot be told
    }
    if (guest === null) bars.off = true
    else if (bars.guests[guest]?.state !== 'ending' || how.state === 'ending') {
      bars.guests[guest] = { ...how, deleteProfile: how.deleteProfile || bars.guests[guest]?.deleteProfile === true }
    }
    this.bars = bars
    const tmp = `${this.barsPath}.${process.pid}.tmp`
    try {
      // Not through StateFile: during a move it would drop it.
      fs.writeFileSync(tmp, JSON.stringify(bars), { mode: 0o600 })
      fs.renameSync(tmp, this.barsPath)
    } catch (e) {
      fs.rmSync(tmp, { force: true })
      console.error('Sharing: could not note who is kept out:', e instanceof Error ? e.message : e)
    }
  }

  /** Whether something about this guest, or (null) about any, still has to be stored. */
  barred(guest: string | null): boolean {
    const { off, guests } = this.loadBars()
    return off || (guest === null ? Object.keys(guests).length > 0 : guest in guests)
  }

  private loadBars(): Bars {
    if (this.bars) return this.bars
    try {
      this.bars = barsSchema.parse(JSON.parse(fs.readFileSync(this.barsPath, 'utf8')))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new LocalizedError('sharing.storeBroken')
      this.bars = noBars()
    }
    return this.bars
  }

  /** False until sharing is first turned on. */
  exists(): boolean {
    return this.file.exists()
  }

  // Not StateFile.read: that takes a broken file for a missing one.
  load(): Data {
    let text: string
    try {
      text = fs.readFileSync(this.file.path, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, on: false, guests: [], invites: [], requests: [], kept: [], ended: [] }
      throw new LocalizedError('sharing.storeBroken')
    }
    let data: Data
    try {
      data = dataSchema.parse(JSON.parse(text))
    } catch {
      throw new LocalizedError('sharing.storeBroken')
    }
    const bars = this.loadBars()
    if (bars.off) data.on = false
    for (const g of data.guests) {
      const bar = Object.hasOwn(bars.guests, g.id) ? bars.guests[g.id] : null
      if (bar?.state === 'ending') endGuest(data, g, bar.deleteProfile)
      else if (bar && g.state === 'active') g.state = 'suspended'
    }
    return data
  }

  /** What `load` gave, changed. */
  save(data: Data): void {
    // StateFile.write drops what is written during a move, and says nothing.
    if (stateFilesFrozen()) throw new LocalizedError('sharing.moving')
    this.file.write(dataSchema.parse(data), 0o600)
    // Also one that was never read: without this file, it says nothing.
    this.bars = noBars()
    try {
      fs.rmSync(this.barsPath, { force: true })
    } catch (e) {
      console.error('Sharing: could not remove the note of who is kept out:', e instanceof Error ? e.message : e)
    }
  }
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')
/** For the screens: only where it is not Tailscale. */
const doorOf = (x: { door: DoorName }): { door?: DoorName } => (x.door === 'public' ? { door: x.door } : {})
const newId = (): string => randomBytes(8).toString('hex')
const newSecret = (): string => randomBytes(32).toString('hex')

/** Keeps the key, to say `refused` to it for a while. */
function refuseKey(d: Data, of: { login: string; publicKey?: string }, now: number): void {
  if (!of.publicKey) return
  const key = of.login.slice(KEY_LOGIN.length)
  d.refusedKeys = [...(d.refusedKeys ?? []).filter((r) => r.key !== key), { key, publicKey: of.publicKey, until: now + REFUSED_MS }]
}

/** Whether this is the text whose hash was stored. */
function matches(text: string, stored: string): boolean {
  return timingSafeEqual(Buffer.from(sha256(text), 'hex'), Buffer.from(stored, 'hex'))
}

/** A name as one short line. */
const clean = (s: string): string => s.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, MAX_NAME)

/** This, or after a while that it is not stopped yet. What it says later, nobody hears. */
async function inTime(stopping: Promise<{ stopped: boolean }>): Promise<{ stopped: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<{ stopped: boolean }>((resolve) => {
    timer = setTimeout(() => resolve({ stopped: false }), GIVE_UP_MS)
  })
  try {
    return await Promise.race([stopping, late])
  } finally {
    clearTimeout(timer)
  }
}

/** Stopped for good: not for a reason that may pass, nor because stopping failed. */
const quiet = (s: Share): boolean => s.state === 'stopped' && s.reason === null

/**
 * The guests. A method that returns a promise has put its change on record, and told the listeners, by the time it
 * returns; what its promise waits for is the shares.
 */
export class GuestBook {
  private readonly listeners = new Set<(guest: string | null) => void>()
  /** What adds to or starts a guest's shares: one at a time. These never reject. */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** The guests being stopped now, and how many times over. */
  private readonly settling = new Map<string, number>()
  /** Those of whom something could not be stopped. */
  private readonly failed = new Set<string>()
  /** Those whose expiry was told. */
  private readonly told = new Set<string>()
  /** The shares whose last stop did not succeed yet, with that try. What their record says is then not to be trusted. */
  private readonly unstopped = new Map<string, { running: Promise<unknown> | null }>()
  /** The shares of nobody that are being stopped now. */
  private readonly strays = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null

  /** `botName`: what a bot of the owner's is called, for the lists. */
  constructor(
    private readonly store: GuestStore,
    private readonly shares: GuestShares,
    private readonly now: () => number = Date.now,
    private readonly botName: (profile: string) => string = (p) => p
  ) {}

  /** Called after every change, with the guest it is about, or null when it is about more. Gives what ends it. */
  onChange(cb: (guest: string | null) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  /** At app start: goes on with whatever a quit interrupted. Nothing at all before sharing is first turned on. */
  async start(): Promise<void> {
    let used = this.store.exists()
    if (!used) this.attempt(() => { used = this.shares.list().length > 0 })
    if (!used) return
    await this.shares.recover().catch(() => undefined)
    await this.stopStrays() // also, and above all, when the guests' file was lost
    if (!this.store.exists()) return
    this.run()
    const { guests } = this.store.load()
    for (const g of guests) if (g.planned.length > 0) this.attempt(() => this.renewPlanned(g.id))
    await Promise.all(
      // The shares that only wait for the engine are started by ShareService; these nobody else would.
      guests.map((g) => (this.isIn(g.id) ? this.bringUp(g.id, quiet) : this.hasWork(g.id) ? this.settle(g.id) : undefined))
    )
  }

  /** At quit. */
  close(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  // ---- the switch

  isOn(): boolean {
    return this.store.load().on
  }

  /** Off does as suspend for everyone, without changing any guest's state. */
  async setOn(on: boolean): Promise<{ stopped: boolean }> {
    if (on) {
      if (this.isOn()) return { stopped: true }
      this.change((d) => { d.on = true })
      this.changed(null)
      this.run()
      await Promise.all(this.store.load().guests.map((g) => this.bringUp(g.id)))
      return { stopped: true }
    }
    if (!this.store.exists()) return { stopped: true }
    const unrecorded = this.attempt(() => this.change((d) => { d.on = false }))
    if (unrecorded) {
      this.store.bar(null, { state: 'suspended', deleteProfile: false })
      this.run()
    }
    this.changed(null)
    if (this.unreadable()) {
      await this.stopBlindly(() => true)
      throw unrecorded?.error
    }
    const all = await Promise.all(this.store.load().guests.map((g) => this.settle(g.id)))
    if (unrecorded) throw unrecorded.error
    return { stopped: all.every(Boolean) }
  }

  // ---- invites

  invite(o: { door?: DoorName; guestName: string; accessUntil: number | null; shares: { sourceProfile: string; rules: ShareRules }[] }): { id: string; code: string; expiresAt: number } {
    if (!this.isOn()) throw new LocalizedError('sharing.off')
    const guestName = clean(o.guestName)
    if (!guestName || o.shares.length === 0) throw new Error('An invite needs a name and a bot')
    const id = newId()
    // It says which invite it is for, so that wrong tries are counted against that one.
    const code = `${id}.${newSecret()}`
    const expiresAt = this.now() + DAY_MS
    const door = o.door ?? 'tailnet'
    this.change((d) => {
      if (door === 'public') d.version = 2
      d.invites.push({ id, door, codeHash: sha256(code), guestName, accessUntil: o.accessUntil, expiresAt, failures: 0, shares: o.shares })
    })
    this.changed(null)
    return { id, code, expiresAt }
  }

  invites(): InviteView[] {
    return this.load().invites.map((i) => ({ id: i.id, guestName: i.guestName, expiresAt: i.expiresAt, bots: i.shares.map((s) => this.botName(s.sourceProfile)), ...doorOf(i) }))
  }

  cancelInvite(id: string): void {
    if (!this.load().invites.some((i) => i.id === id)) return
    this.change((d) => { d.invites = d.invites.filter((i) => i.id !== id) })
    this.changed(null)
  }

  // ---- joining: what comes from the other machine

  join(login: string, code: string, device: string): JoinAnswer | null {
    if (!login || login.startsWith(KEY_LOGIN)) return null
    const secret = newSecret()
    const r = this.useInvite('tailnet', code, { login, device, secretHash: sha256(secret) })
    return r && { request: r.id, secret, number: r.number }
  }

  /** At the public door, for a key that was proven. Asked again, it gives the same number. */
  joinWithKey(publicKey: string, code: string, device: string): { number: string } | null {
    const key = keyIdOf(publicKey)
    const login = KEY_LOGIN + key
    const d = this.load()
    const mine = d.requests.find((r) => r.login === login)
    if (mine) return this.isOn() && mine.publicKey === publicKey && matches(code, mine.secretHash) ? { number: mine.number } : null
    if (d.guests.some((g) => g.login === login) || d.refusedKeys?.some((r) => r.key === key)) return null
    const r = this.useInvite('public', code, { login, device, publicKey, secretHash: sha256(code) })
    return r && { number: r.number }
  }

  /** Each door knows only its own invites. */
  private useInvite(door: DoorName, code: string, who: Pick<Data['requests'][number], 'login' | 'device' | 'publicKey' | 'secretHash'>): { id: string; number: string } | null {
    const invites = this.load().invites.filter((i) => i.door === door)
    if (!this.isOn() || invites.length === 0) return null
    const invite = invites.find((i) => i.id === code.split('.')[0])
    // Not counted against the others: anyone who reaches the port could use them all up.
    if (!invite) return null
    if (!matches(code, invite.codeHash)) {
      this.change((d) => {
        for (const i of d.invites) if (i.id === invite.id) i.failures++
      })
      this.changed(null)
      return null
    }
    const id = newId()
    const number = String(randomInt(1_000_000)).padStart(6, '0')
    const at = this.now()
    const { guestName, accessUntil, shares } = invite
    this.change((d) => {
      d.invites = d.invites.filter((i) => i.id !== invite.id)
      d.requests.push({ ...who, id, door, device: clean(who.device), guestName, number, at, dies: at + DAY_MS, accessUntil, shares, guest: null })
    })
    this.changed(null)
    return { id, number }
  }

  /** How it stands with a key, whoever asks. Null: it is not known. Throws when that cannot be told, as while sharing is off. */
  keyed(key: string): KeyStanding | null {
    const d = this.load()
    if (!d.on) throw new LocalizedError('sharing.off')
    const login = KEY_LOGIN + key
    const g = d.guests.find((x) => x.door === 'public' && x.login === login)
    if (g?.publicKey) {
      const state = this.stateOf(g)
      return { publicKey: g.publicKey, state: state === 'ending' ? 'refused' : state }
    }
    const r = d.requests.find((x) => x.door === 'public' && x.login === login)
    if (r?.publicKey) return { publicKey: r.publicKey, state: 'waiting' }
    const refused = d.refusedKeys?.find((x) => x.key === key)
    return refused ? { publicKey: refused.publicKey, state: 'refused' } : null
  }

  /** Which guest has this key, if they may come in now. Throws as `keyed` does: `refused` is for good. */
  verifyKey(key: string): Verdict {
    const d = this.store.load()
    if (!d.on) throw new LocalizedError('sharing.off')
    return this.letIn(d.guests.find((g) => g.door === 'public' && g.login === KEY_LOGIN + key))
  }

  /** Until when somebody may have to come in by the public door, whatever else happens; null: nobody has to now. */
  publicUntil(): number | null {
    const d = this.load()
    const until = [
      ...d.guests.filter((g) => g.door === 'public' && this.stateOf(g) === 'active').map((g) => g.expiresAt ?? Infinity),
      ...d.invites.filter((i) => i.door === 'public').map((i) => i.expiresAt),
      ...d.requests.filter((r) => r.door === 'public' && r.guest === null).map((r) => r.dies),
      ...(d.refusedKeys ?? []).map((r) => r.until - REFUSED_MS + GRACE_MS)
    ]
    const last = Math.max(0, ...until)
    return last > this.now() ? last : null
  }

  /** Whether somebody has the public door's address, also one who may not come in now. */
  hasPublic(): boolean {
    const d = this.load()
    return [...d.guests.filter((g) => g.state !== 'ending'), ...d.invites, ...d.requests].some((x) => x.door === 'public')
  }

  /** The guest has come in: their request is done. True for the first time. */
  cameIn(guest: string): boolean {
    if (!this.load().requests.some((r) => r.guest === guest)) return false
    this.change((d) => { d.requests = d.requests.filter((r) => r.guest !== guest) })
    this.changed(guest)
    return true
  }

  /** The token, once. */
  claim(login: string, request: string, secret: string): ClaimAnswer {
    const r = this.load().requests.find((x) => x.id === request)
    if (!this.isOn() || !r || r.door !== 'tailnet' || r.login !== login || !matches(secret, r.secretHash)) return { state: 'refused' }
    if (r.guest === null) return { state: 'waiting' }
    const token = newSecret()
    this.change((d) => {
      d.requests = d.requests.filter((x) => x.id !== r.id)
      for (const g of d.guests) if (g.id === r.guest) g.tokenHash = sha256(token)
    })
    this.changed(r.guest)
    return { state: 'approved', token }
  }

  /** Which guest this is, if they may come in now. */
  verify(login: string, token: string): Verdict {
    const d = this.store.load()
    if (!d.on) return { error: 'refused' }
    return this.letIn(d.guests.filter((x) => x.door === 'tailnet' && x.tokenHash !== null && matches(token, x.tokenHash)).find((x) => x.login === login))
  }

  private letIn(g: StoredGuest | undefined): Verdict {
    if (!g) return { error: 'refused' }
    const state = this.stateOf(g)
    if (state === 'ending') return { error: 'refused' }
    if (state !== 'active') return { error: state }
    if (this.now() - (g.lastSeenAt ?? 0) >= LAST_SEEN_INTERVAL_MS) {
      this.attempt(() => this.changeGuest(g.id, (x) => { x.lastSeenAt = this.now() }))
    }
    const { id, name, device, login, expiresAt } = g
    return { guest: { id, name, device, login, expiresAt } }
  }

  // ---- the owner's side

  requests(): JoinRequest[] {
    return this.load()
      .requests.filter((r) => r.guest === null)
      .map((r) => {
        const { id, guestName, device, login, number, at, accessUntil } = r
        return { id, guestName, device, login, number, at, accessUntil, bots: r.shares.map((s) => this.botName(s.sourceProfile)), ...doorOf(r) }
      })
  }

  /** Gives the guest's id; null when refused. Approving again only waits for the first one's shares. A share that cannot
   * be made does not fail it (`sharesOf`). */
  async answer(request: string, approve: boolean): Promise<string | null> {
    const r = this.load().requests.find((x) => x.id === request)
    if (!r || (r.guest !== null && !approve)) throw new LocalizedError('sharing.noRequest')
    if (!approve) {
      this.change((d) => {
        d.requests = d.requests.filter((x) => x.id !== request)
        refuseKey(d, r, this.now())
      })
      this.changed(null)
      return null
    }
    if (r.guest !== null) {
      await this.chains.get(r.guest)
      return r.guest
    }
    const id = newId()
    this.change((d) => {
      d.guests.push({
        id, name: r.guestName, device: r.device, login: r.login, door: r.door, publicKey: r.publicKey, tokenHash: null, state: 'active', expiresAt: r.accessUntil,
        createdAt: this.now(), lastSeenAt: null, planned: r.shares.map((s) => ({ ...s, id: newId(), reason: null }))
      })
      // They have a day to collect their token.
      d.requests = d.requests.map((x) => (x.id === request ? { ...x, guest: id, shares: [], dies: this.now() + DAY_MS } : x))
    })
    this.changed(id)
    await this.bringUp(id)
    return id
  }

  guests(): GuestInfo[] {
    const { guests } = this.store.load()
    return guests.map((g) => {
      const { id, name, device, login, lastSeenAt, expiresAt, createdAt } = g
      return { id, name, device, login, state: this.stateOf(g), lastSeenAt, expiresAt, createdAt, notStopped: this.failed.has(id) || this.store.barred(id), ...doorOf(g) }
    })
  }

  /** The guest's shares, and those still to be made: these are `preparing`, or `stopped` with why that failed. */
  sharesOf(guest: string): Share[] {
    const g = this.store.load().guests.find((x) => x.id === guest)
    if (!g) return []
    const made = this.shares.list().filter((s) => s.guestId === guest)
    const planned = g.planned.filter((p) => !made.some((s) => s.id === p.id)).map((p) => this.asShare(g, p))
    return [...made, ...planned]
  }

  async setGuest(id: string, o: { name?: string; expiresAt?: number | null }): Promise<void> {
    const old = this.known(id)
    const was = this.isIn(id)
    const name = o.name === undefined ? old.name : clean(o.name)
    if (!name) throw new Error('A guest needs a name')
    this.changeGuest(id, (g) => {
      g.name = name
      if (o.expiresAt !== undefined) g.expiresAt = o.expiresAt
    })
    this.changed(id)
    const is = this.isIn(id)
    if (was && !is) await this.settle(id)
    if (!was && is) await this.bringUp(id)
    if (o.name === undefined) return
    await this.chained(id, async () => {
      const theirs = this.shares.list().filter((s) => s.guestId === id && s.state !== 'ending' && s.guestName !== name)
      const all = await Promise.allSettled(theirs.map((s) => this.shares.update(s.id, s, name)))
      for (const r of all) if (r.status === 'rejected') throw r.reason
    })
  }

  async suspend(id: string): Promise<{ stopped: boolean }> {
    const bar = { state: 'suspended', deleteProfile: false } as const
    if (!this.unreadable()) this.known(id)
    return this.keepOut(id, bar, (g) => { g.state = 'suspended' })
  }

  async resume(id: string): Promise<void> {
    const g = this.known(id)
    if (g.state === 'active') return
    this.changeGuest(id, (x) => { x.state = 'active' })
    this.changed(id)
    await this.bringUp(id)
  }

  /** The guest is gone once all of their shares are; until then they are `ending`. */
  async revoke(id: string, o: { deleteProfile: boolean }): Promise<{ stopped: boolean }> {
    if (!this.unreadable() && !this.find(id)) throw new LocalizedError('sharing.noGuest')
    return this.keepOut(id, { state: 'ending', ...o }, (g, d) => {
      endGuest(d, g, o.deleteProfile)
      // At once: until their shares have ended nothing else keeps the door open for them to hear it.
      refuseKey(d, g, this.now())
    })
  }

  /** Ends what has expired, and tries again what could not be stopped. Runs by itself every 30 seconds. */
  async expire(): Promise<void> {
    await this.stopStrays()
    if (!this.store.exists()) return
    const stored = this.store.load()
    const now = this.load()
    if (now.invites.length < stored.invites.length || now.requests.length < stored.requests.length) {
      this.change(() => undefined)
      this.changed(null)
    }
    const work: string[] = []
    for (const g of stored.guests) {
      if (this.stateOf(g) !== 'expired') this.told.delete(g.id)
      else if (!this.told.has(g.id)) {
        this.told.add(g.id)
        this.changed(g.id)
      }
      if (!this.settling.has(g.id) && this.hasWork(g.id)) work.push(g.id)
    }
    await Promise.all(work.map((id) => this.settle(id)))
  }

  // ---- one share. Of the owner's calls these go through here: a guest may be stopped, or a share not yet made.

  async addShare(guest: string, sourceProfile: string, rules: ShareRules): Promise<Share> {
    this.known(guest)
    const id = newId()
    await this.chained(guest, async () => {
      const g = this.known(guest)
      try {
        await this.shares.create({ id: g.id, name: g.name }, sourceProfile, rules, id)
      } catch (e) {
        await this.clearAway(id)
        throw e
      }
    })
    await this.settle(guest) // they may have been stopped, or be so already
    return this.shareNow(id)
  }

  /** One that is stopped is started: what stopped it may be put right. `revision`: of the rules that were changed; refused when they are others by now. */
  async updateShare(id: string, rules: ShareRules, revision?: number): Promise<Share> {
    const { guest, planned } = this.ownerOf(id)
    const isNow = (now: number): void => {
      if (revision !== undefined && revision !== now) throw new LocalizedError('sharing.changedMeanwhile')
    }
    if (!planned) {
      return this.chained(guest.id, async () => {
        isNow(this.shareNow(id).revision)
        const share = await this.shares.update(id, rules)
        return share.state === 'stopped' && this.isIn(guest.id) ? this.shares.start(id) : share
      })
    }
    isNow(0)
    this.changePlanned(guest.id, id, (p) => ({ ...p, rules }))
    this.changed(guest.id)
    if (planned.reason === null) return this.asShare(guest, { ...planned, rules }) // it is about to be made
    const made = await this.chained(guest.id, () => this.make(guest.id, id))
    return this.sharesOf(guest.id).find((s) => s.id === made.id) ?? this.asShare(guest, { ...planned, rules })
  }

  async startShare(id: string): Promise<Share> {
    const { guest } = this.ownerOf(id)
    if (!this.isIn(guest.id)) throw new LocalizedError('sharing.guestStopped')
    return this.chained(guest.id, async () => {
      const { planned } = this.ownerOf(id)
      if (!this.isIn(guest.id)) throw new LocalizedError('sharing.guestStopped')
      if (!planned) return this.shares.start(id)
      const made = await this.make(guest.id, id)
      if (made.error) throw made.error
      return this.shareNow(made.id)
    })
  }

  async endShare(id: string, o: { deleteProfile: boolean }): Promise<{ stopped: boolean }> {
    const { guest, planned } = this.ownerOf(id)
    if (planned) {
      this.changePlanned(guest.id, id, () => null)
      this.changed(guest.id)
      return { stopped: true }
    }
    this.run() // it tries again what fails
    const share = this.shares.get(id)
    const deleteProfile = o.deleteProfile || (share?.state === 'ending' && share.deleteProfile === true)
    if (share) this.noteEnd(share, deleteProfile)
    this.attempt(() => {
      if (guest.planned.some((p) => p.id === id)) this.changePlanned(guest.id, id, () => null) // it was half made
    })
    let stopped = false
    this.settlingBy(guest.id, 1) // or the next tick would end it on top of this
    try {
      ;({ stopped } = await inTime(this.shares.end(id, { deleteProfile })))
    } finally {
      this.settlingBy(guest.id, -1)
      if (!stopped) this.failed.add(guest.id)
      this.changed(guest.id)
    }
    return { stopped }
  }

  // ---- the profiles that stay

  /** Whose the profiles were. Some may not be on the disk: one was never made, or is gone. */
  kept(): KeptProfile[] {
    const { kept } = this.store.load()
    if (kept.length === 0) return []
    const inUse = this.shares.list().map((s) => s.profile)
    return kept.filter((k) => !inUse.includes(k.profile))
  }

  ended(): EndedRecord[] {
    const { ended, kept } = this.store.load()
    if (ended.length + kept.length === 0) return []
    const there = new Set(this.shares.list().map((s) => s.id))
    // Those that ended before this was noted are known from their profile.
    const older = kept.map(({ profile, sourceProfile, guestName, endedAt }) => ({ share: profile.slice('share-'.length), sourceProfile, guestName, endedAt }))
    return [...ended, ...older.filter((o) => !ended.some((e) => e.share === o.share))].filter((e) => !there.has(e.share))
  }

  /** Once it was deleted. */
  forgetKept(profile: string): void {
    if (!this.store.load().kept.some((k) => k.profile === profile)) return
    this.change((d) => { d.kept = d.kept.filter((k) => k.profile !== profile) })
  }

  /** Before the share ends, as a quit may come right after. It does not hold that up. */
  private noteEnd(share: Share, deleteProfile: boolean): void {
    this.attempt(() => {
      const { id, sourceProfile, guestName = '' } = share
      if (this.store.load().ended.some((e) => e.share === id)) return
      this.change((d) => { d.ended.push({ share: id, sourceProfile, guestName, endedAt: this.now() }) })
    })
    const deleted = deleteProfile || (share.state === 'ending' && share.deleteProfile === true)
    this.attempt(() => {
      const known = this.store.load().kept.some((k) => k.profile === share.profile)
      if (deleted) this.forgetKept(share.profile)
      else if (!known) {
        const { profile, sourceProfile, guestName = '' } = share
        this.change((d) => {
          d.kept.push({ profile, sourceProfile, botName: this.botName(sourceProfile), guestName, endedAt: this.now() })
        })
      }
    })
  }

  // ---- the record

  /** Without the invites and requests that are dead. */
  private load(): Data {
    const d = this.store.load()
    const now = this.now()
    d.invites = d.invites.filter((i) => now < i.expiresAt && i.failures < MAX_FAILURES)
    d.requests = d.requests.filter((r) => now < r.dies)
    if (d.refusedKeys) d.refusedKeys = d.refusedKeys.filter((r) => now < r.until)
    return d
  }

  private change(how: (d: Data) => void): void {
    const d = this.load()
    how(d)
    d.invites = d.invites.filter((i) => i.failures < MAX_FAILURES)
    this.store.save(d)
  }

  private changeGuest(id: string, how: (g: StoredGuest, d: Data) => void): void {
    this.change((d) => {
      const g = d.guests.find((x) => x.id === id)
      if (g) how(g, d)
    })
  }

  /** `how` gives null to drop it. */
  private changePlanned(guest: string, id: string, how: (p: Planned) => Planned | null): void {
    this.changeGuest(guest, (g) => {
      g.planned = g.planned.flatMap((p) => (p.id === id ? (how(p) ?? []) : [p]))
    })
  }

  private find(id: string): StoredGuest | null {
    return this.store.load().guests.find((g) => g.id === id) ?? null
  }

  /** One that was not revoked. */
  private known(id: string): StoredGuest {
    const g = this.find(id)
    if (!g || this.stateOf(g) === 'ending') throw new LocalizedError('sharing.noGuest')
    return g
  }

  private stateOf(g: StoredGuest): GuestInfo['state'] {
    return g.state === 'active' && g.expiresAt !== null && this.now() >= g.expiresAt ? 'expired' : g.state
  }

  /** Whether the guest may come in, so that their shares may run. */
  private isIn(id: string): boolean {
    const g = this.find(id)
    return g !== null && this.isOn() && this.stateOf(g) === 'active'
  }

  private ownerOf(share: string): { guest: StoredGuest; planned: Planned | null } {
    const { guests } = this.store.load()
    const made = this.shares.get(share)
    const guest = guests.find((g) => (made ? g.id === made.guestId : g.planned.some((p) => p.id === share)))
    if (!guest) throw new LocalizedError('sharing.unknown')
    return { guest, planned: made ? null : guest.planned.find((p) => p.id === share)! }
  }

  private shareNow(id: string): Share {
    const share = this.shares.get(id)
    if (!share) throw new LocalizedError('sharing.unknown')
    return share
  }

  private asShare(g: StoredGuest, p: Planned): Share {
    const state = p.reason === null && this.isIn(g.id) ? 'preparing' : 'stopped'
    return { ...p.rules, id: p.id, guestId: g.id, guestName: g.name, sourceProfile: p.sourceProfile, profile: `share-${p.id}`, revision: 0, state, reason: p.reason }
  }

  private changed(guest: string | null): void {
    for (const cb of this.listeners) this.attempt(() => cb(guest))
    void this.stopStrays()
  }

  /** What went wrong, if something did. */
  private attempt(f: () => void): { error: unknown } | null {
    try {
      f()
      return null
    } catch (error) {
      this.log(error)
      return { error }
    }
  }

  private log(e: unknown): void {
    console.error('Sharing:', e instanceof Error ? e.message : e)
  }

  // ---- the shares of a guest who is in

  private chained<T>(guest: string, task: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(guest) ?? Promise.resolve()).then(task)
    const quietly = run.then(
      () => undefined,
      () => undefined
    ).then(() => {
      if (this.chains.get(guest) === quietly) this.chains.delete(guest)
    })
    this.chains.set(guest, quietly)
    return run
  }

  /** Starts the guest's shares and makes the planned ones. Whatever fails is the share's reason. */
  private bringUp(id: string, which: (s: Share) => boolean = () => true): Promise<void> {
    this.attempt(() => {
      if (!this.shares.list().some((s) => s.guestId === id && s.state === 'ending')) this.failed.delete(id)
    })
    return this.chained(id, async () => {
      if (!this.isIn(id)) return
      // Also one that still looks ready: it may be about to be stopped.
      const theirs = this.shares.list().filter((s) => s.guestId === id && s.state !== 'ending' && which(s))
      await Promise.all(theirs.map((s) => this.shares.start(s.id).catch((e) => this.log(e))))
      for (const p of this.find(id)?.planned ?? []) await this.make(id, p.id)
    }).catch((e) => this.log(e))
  }

  /** Makes a planned share, if the guest is still in. Says why it could not; the share then waits. */
  private async make(guest: string, planned: string): Promise<{ id: string; error: unknown }> {
    const g = this.find(guest)
    const p = g?.planned.find((x) => x.id === planned)
    if (!g || !p || !this.isIn(guest)) return { id: planned, error: new LocalizedError('sharing.guestStopped') }
    const made = this.shares.get(planned)
    if (made) {
      // It was made, only that was not noted; or half made, and is still to be cleared away.
      if (made.state === 'preparing' || made.state === 'ending') return { id: planned, error: new LocalizedError('sharing.inProgress') }
      this.attempt(() => this.changePlanned(guest, planned, () => null))
      return { id: planned, error: null }
    }
    let id = planned
    let error: unknown = null
    try {
      if (p.reason !== null) {
        id = newId() // the other one may be used up
        this.changePlanned(guest, planned, (x) => ({ ...x, id }))
      }
      await this.shares.create({ id: g.id, name: g.name }, p.sourceProfile, p.rules, id)
    } catch (e) {
      this.log(e)
      error = e
      await this.clearAway(id)
    }
    const reason = error === null ? null : decodeError(error) ? (error as Error).message : encodeError('sharing.checkFailed')
    this.attempt(() => this.changePlanned(guest, id, (x) => (reason === null ? null : { ...x, reason })))
    this.changed(guest)
    return { id, error }
  }

  /** What is left of a share that could not be made. If that fails it is `ending`, and tried again. */
  private async clearAway(id: string): Promise<void> {
    try {
      if (this.shares.get(id)) await inTime(this.shares.end(id, { deleteProfile: true }))
    } catch (e) {
      this.log(e)
    }
  }

  /** After a quit: under an id that was not used, unless the share was made. */
  private renewPlanned(guest: string): void {
    this.changeGuest(guest, (g) => {
      g.planned = g.planned.flatMap((p) => {
        const made = this.shares.get(p.id)
        if (!made) return [{ ...p, id: newId() }]
        // Half made: it waits until that one is cleared away, and then needs another id, as after a failure.
        return made.state === 'preparing' || made.state === 'ending' ? [{ ...p, reason: p.reason ?? encodeError('sharing.checkFailed') }] : []
      })
    })
  }

  // ---- the shares of one who is not

  /** Puts it on record that the guest may not come in, tells, then ends what runs: in this order. */
  private async keepOut(id: string, bar: Parameters<GuestStore['bar']>[1], how: (g: StoredGuest, d: Data) => void): Promise<{ stopped: boolean }> {
    const unrecorded = this.attempt(() => this.changeGuest(id, how))
    if (unrecorded) {
      this.store.bar(id, bar)
      this.run() // it tries again to store it
    }
    this.changed(id)
    if (this.unreadable()) {
      await this.stopBlindly((s) => s.guestId === id)
      throw unrecorded?.error
    }
    const stopped = await this.settle(id)
    if (unrecorded) throw unrecorded.error
    return { stopped }
  }

  /** Whether it cannot be told who the guests are. */
  private unreadable(): boolean {
    try {
      this.store.load()
      return false
    } catch {
      return true
    }
  }

  private async stopBlindly(which: (s: Share) => boolean): Promise<void> {
    this.run()
    await Promise.all(this.shares.list().filter(which).map((s) => (this.unstopped.get(s.id)?.running ?? this.stopShare(s.id)).catch((e) => this.log(e))))
  }

  private async stopShare(id: string): Promise<{ stopped: boolean }> {
    const stop = inTime(this.shares.stop(id))
    const attempt: { running: Promise<unknown> | null } = { running: stop }
    this.unstopped.set(id, attempt)
    const r = await stop
      .catch((e) => {
        if (this.shares.get(id) !== null) throw e
        return { stopped: true } // ended meanwhile
      })
      .finally(() => { attempt.running = null })
    if (r.stopped && this.unstopped.get(id) === attempt) this.unstopped.delete(id)
    return r
  }

  /** Which of the guest's shares are not as they should be, and what to do about each. */
  private toSettle(g: StoredGuest): (() => Promise<{ stopped: boolean }>)[] {
    const isIn = this.isIn(g.id)
    const ending = this.stateOf(g) === 'ending'
    return this.shares.list().flatMap((s) => {
      if (s.guestId !== g.id) return []
      if (ending || s.state === 'ending') {
        const deleteProfile = (ending && g.deleteProfile === true) || (s.state === 'ending' && s.deleteProfile === true)
        return [async () => {
          this.noteEnd(s, deleteProfile)
          try {
            const r = await inTime(this.shares.end(s.id, { deleteProfile }))
            if (r.stopped) this.unstopped.delete(s.id)
            return r
          } catch (e) {
            if (this.shares.get(s.id) === null) return { stopped: true } // ended meanwhile
            // It may not have got as far as stopping it: during a move, say.
            await this.stopShare(s.id).catch((x) => this.log(x))
            throw e
          }
        }]
      }
      return isIn || (quiet(s) && !this.unstopped.has(s.id)) ? [] : [() => this.stopShare(s.id)]
    })
  }

  private hasWork(id: string): boolean {
    const g = this.find(id)
    return g !== null && (this.stateOf(g) === 'ending' || this.failed.has(id) || this.toSettle(g).length > 0)
  }

  private settlingBy(id: string, by: 1 | -1): void {
    const n = (this.settling.get(id) ?? 0) + by
    if (n > 0) this.settling.set(id, n)
    else this.settling.delete(id)
  }

  /** Stops, or ends, what of the guest's may not run. False when something is left; that is tried again. */
  private async settle(id: string): Promise<boolean> {
    this.settlingBy(id, 1)
    let ok = false
    try {
      for (;;) {
        ok = await this.settleOnce(id)
        // What is being made or started now is dealt with after.
        const chain = this.chains.get(id)
        if (!chain || this.isIn(id)) break
        if (!(await inTime(chain.then(() => ({ stopped: true })))).stopped) {
          ok = false
          break
        }
      }
      ok = ok && this.removeEnded(id)
    } catch (e) {
      this.log(e)
      ok = false
    }
    this.settlingBy(id, -1)
    if (ok) this.failed.delete(id)
    else {
      this.failed.add(id)
      this.run()
    }
    this.changed(id)
    return ok
  }

  private async settleOnce(id: string): Promise<boolean> {
    const g = this.find(id)
    if (!g) return true
    const all = await Promise.all(
      this.toSettle(g).map((act) =>
        act().then(
          (r) => r.stopped,
          (e) => (this.log(e), false)
        )
      )
    )
    return all.every(Boolean)
  }

  /** The shares whose guest is not on record, and that are not stopped. A guests' file that is broken does not tell. */
  private findStrays(): Share[] {
    const shares = this.shares.list().filter((s) => !quiet(s) || this.unstopped.has(s.id))
    if (shares.length === 0) return []
    const known = this.store.load().guests.map((g) => g.id)
    return shares.filter((s) => !known.includes(s.guestId))
  }

  private async stopStrays(): Promise<void> {
    let found: Share[] = []
    this.attempt(() => {
      found = this.findStrays().filter((s) => !this.strays.has(s.id))
    })
    if (found.length === 0) return
    this.run() // it tries again what fails
    await Promise.all(
      found.map(async (s) => {
        this.strays.add(s.id)
        try {
          await (s.state === 'ending' ? inTime(this.shares.end(s.id, { deleteProfile: s.deleteProfile ?? false })) : this.stopShare(s.id))
        } catch (e) {
          this.log(e)
        } finally {
          this.strays.delete(s.id)
        }
      })
    )
  }

  /** False when they are still needed. */
  private removeEnded(id: string): boolean {
    const g = this.find(id)
    if (g?.state !== 'ending') return true
    if (this.shares.list().some((s) => s.guestId === id)) return false
    this.change((d) => {
      d.guests = d.guests.filter((x) => x.id !== id)
      if (!d.refusedKeys?.some((r) => g.login === KEY_LOGIN + r.key)) refuseKey(d, g, this.now())
    })
    return true
  }

  // ---- every 30 seconds

  private run(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick().catch((e) => this.log(e)), RETRY_MS)
    this.timer.unref?.()
  }

  private async tick(): Promise<void> {
    if (this.unreadable()) {
      const again = [...this.unstopped].filter(([, attempt]) => !attempt.running)
      await Promise.all(again.map(([id]) => this.stopShare(id).catch((e) => this.log(e))))
      return
    }
    if (this.store.barred(null)) this.attempt(() => { this.change(() => undefined); this.changed(null) })
    await this.expire()
    if (!this.isOn() && !this.store.barred(null) && this.findStrays().length === 0 && !this.store.load().guests.some((g) => this.hasWork(g.id))) this.close()
  }
}
