import { basename } from 'node:path'
import { encodeError, LocalizedError } from '../../shared/i18n/errors'
import { GUEST_JOIN_TITLE, type InboxItem } from '../../shared/inbox'
import { SHARE_PROFILE, type Share, type ShareRules } from '../../shared/sharing'
import type { EndedShare, GuestMemory, GuestView, InviteAsk, JoinRequest, SharingHostApi, SharingLogRow, SharingOverview, SharingProblem, SharingSource, ShareView } from '../../shared/sharing-host'
import { makeInvite } from '../../shared/sharing-protocol'
import { tMain } from '../i18n'
import type { InboxStore } from '../inbox/store'
import type { createTailscale, TailscaleState } from '../mobile/tailscale'
import type { GuestServer } from './guest-server'
import type { GuestSessions } from './guest-sessions'
import type { GuestBook } from './guests'
import type { SharingLog } from './log'
import type { PublicDoor } from './public-door'
import type { Published, PublishedStore } from './published'
import type { ShareService } from './service'

// The owner's side of sharing: the switch, with the listener and its place on the tailnet, and what the owner's screens
// ask for. Nothing in here does anything before sharing is first turned on.

/** How often it is looked at whether all is as it should be, once something is, or should be, on the tailnet. */
const LOOK_MS = 60_000
const TELL_MS = 50
const JOIN_KEY = 'guest-join:'

const ERROR: Record<'external' | 'macosOld' | 'engineOld', string> = {
  external: 'sharing.builtinOnly',
  macosOld: 'sharing.macosOld',
  engineOld: 'sharing.engineOld'
}

export type Lent = Pick<Share, 'id' | 'sourceProfile'> & { ended?: true }

export interface SharingHostDeps {
  book: GuestBook
  shares: Pick<ShareService, 'list' | 'get' | 'onChange'>
  sessions: Pick<GuestSessions, 'used'>
  log: SharingLog
  tailscale: Pick<ReturnType<typeof createTailscale>, 'status' | 'publish' | 'takeBack' | 'serves'>
  published: Pick<PublishedStore, 'load' | 'save'>
  /** The guests' server's. */
  port: number
  /** The one from the internet, where there is one. */
  door?: Pick<PublicDoor, 'up' | 'down' | 'look' | 'wake' | 'view' | 'left' | 'isUp' | 'prepare' | 'cancel' | 'retry' | 'putAway'>
  startServer(o: { onConnected(guest: string): void }): Promise<GuestServer>
  /** Why this Mac cannot share at all. */
  cannot(): keyof typeof ERROR | null
  sources(): Promise<SharingSource[]>
  botName(profile: string): string
  /** Throws when it may not be shared. */
  checkFolder(path: string, share?: string): void | Promise<void>
  memories(share: Lent): GuestMemory[] | Promise<GuestMemory[]>
  forget(share: Lent, id: string): Promise<void>
  /** The share profiles on the disk. */
  profiles(): string[]
  deleteProfile(name: string): Promise<void>
  inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const tailnetOf = (dnsName: string): string => dnsName.slice(dnsName.indexOf('.') + 1)

/** Whether it was published under another account, or in another tailnet, than this Mac is in now, or seems so: both
 * may also have got another name. */
export function isElsewhere(p: Published, now: TailscaleState): boolean {
  const differ = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a !== b
  if (p.dnsName && p.dnsName === now.dnsName) return false // the account only has another address
  return differ(p.loginName, now.loginName) || differ(p.dnsName && tailnetOf(p.dnsName), now.dnsName && tailnetOf(now.dnsName))
}

const log = (e: unknown): void => console.error('Sharing:', messageOf(e))

export class SharingHost implements Omit<SharingHostApi, 'sharingPickFolder'> {
  private server: GuestServer | null = null
  /** The server closed itself. */
  private isClosed = false
  private address: string | null = null
  /** This Mac's name in that address. */
  private name: string | null = null
  /** The tailnet leads here, or may, since this start of the app. */
  private published = false
  private problem: SharingOverview['problem'] = null
  /** What is left on a tailnet that should not be. */
  private left: SharingOverview['problem'] = null
  private others: Published[] = []
  /** Whether it was on when that could last be told. */
  private wasOn = true
  /** The owner turned it off, also if that could not be stored. */
  private wantsOff = false
  private started = false
  private quitting = false
  private queue: Promise<void> = Promise.resolve()
  /** How many of those wait or run. */
  private queued = 0
  private retry: ReturnType<typeof setTimeout> | null = null
  private telling: ReturnType<typeof setTimeout> | null = null
  private unsubscribe: (() => void)[] = []
  private readonly listeners = new Set<(o: SharingOverview) => void>()
  private readonly joinListeners = new Set<(items: InboxItem[]) => void>()

  constructor(private readonly d: SharingHostDeps) {}

  /** For the owner's screens; gives what ends it. */
  onChange(cb: (o: SharingOverview) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  /** Someone would like to join. */
  onJoin(cb: (items: InboxItem[]) => void): () => void {
    this.joinListeners.add(cb)
    return () => this.joinListeners.delete(cb)
  }

  /** At app start, on the machine that is the home. */
  async start(): Promise<void> {
    this.started = true
    const changed = (): void => {
      try {
        // As the server does.
        if (this.server && !this.d.book.isOn()) this.isClosed = true
      } catch {
        // it cannot be told now
      }
      this.d.door?.look()
      this.tell()
    }
    this.unsubscribe = [this.d.book.onChange(changed), this.d.shares.onChange(changed)]
    void this.d.book.start().catch(log)
    await this.sync()
  }

  /** Not before the app said that this Mac may lend. */
  isStarted(): boolean {
    return this.started
  }

  /** The Mac woke up: Tailscale may have changed. */
  wake(): void {
    if (this.retry) void this.sync()
    this.d.door?.wake()
  }

  /** Whether something has to be put away before the app quits. */
  isUp(): boolean {
    return this.server !== null || this.published || this.queued > 0 || this.d.door?.isUp() === true
  }

  /** At quit: the shares are still on, but nobody comes in. */
  async stop(): Promise<void> {
    this.quitting = true
    await this.sync()
    for (const off of this.unsubscribe) off()
    this.unsubscribe = []
    if (this.telling) clearTimeout(this.telling)
    this.telling = null
    this.d.book.close()
  }

  // ---- the listener, and where it is published

  private sync(): Promise<void> {
    this.queued++
    this.queue = this.queue
      .then(() => this.settle())
      .catch(log)
      .finally(() => { this.queued-- })
    return this.queue
  }

  /** Makes it as it should be. One at a time. */
  private async settle(): Promise<void> {
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
    if (this.quitting) {
      await this.takeDown()
      this.d.log.stop()
      return
    }
    let isOn: boolean | null = null
    try {
      isOn = this.wasOn = this.d.book.isOn()
      this.wantsOff = false
    } catch (e) {
      // Whoever comes is kept out by the server itself.
      if (this.wantsOff) await this.takeDown()
      this.problem = { code: 'broken', text: messageOf(e) }
    }
    const cannot = isOn ? this.d.cannot() : null
    if (isOn === false || cannot) {
      await this.takeDown()
      this.d.log.stop()
      if (cannot) this.problem = { code: cannot }
    } else if (isOn) {
      this.d.log.start()
      if (this.isClosed) await this.takeDown()
      await this.bringUp()
      // Whatever became of the other door; but it needs the same server.
      if (!this.quitting) this.d.door?.up(this.server)
    }
    if ((isOn !== false || this.left) && !this.quitting) {
      this.retry = setTimeout(() => void this.sync(), LOOK_MS)
      this.retry.unref?.()
    }
    this.tell()
  }

  /** Also while it is up: the tailnet may have changed. */
  private async bringUp(): Promise<void> {
    const { tailscale, published } = this.d
    const state = await tailscale.status()
    if (!state.installed) return this.fail('noTailscale')
    if (!state.running) return this.fail('tailscaleOff')
    const name = state.dnsName ?? null
    if (this.server && this.address !== null && this.name === name) {
      try {
        if (await tailscale.serves(this.server.port)) {
          this.lookForOthers(state)
          this.problem = null
          return
        }
      } catch (e) {
        return this.fail('serve', messageOf(e))
      }
    }
    this.address = null
    const isNew = this.server === null
    try {
      this.server ??= await this.d.startServer({ onConnected: () => this.tell() })
    } catch (e) {
      return this.fail('broken', messageOf(e))
    }
    if (isNew) this.isClosed = false
    try {
      if (!this.d.book.isOn()) this.isClosed = true // meanwhile
    } catch {
      // the server keeps everyone out
    }
    if (this.isClosed || this.quitting) return this.takeDown()
    const { server } = this
    try {
      // First, as whatever comes of it, it may be there.
      const mine: Published = { dnsName: name, loginName: state.loginName ?? null, port: server.port }
      published.save([...(await this.elsewhere(state)), mine])
      this.published = true
      this.address = await tailscale.publish(server.port)
      this.name = name
      this.problem = null
      this.lookForOthers(state)
    } catch (e) {
      if (isNew && !this.d.door) {
        this.server = null
        await server.close()
      }
      this.fail('serve', messageOf(e))
    }
  }

  private async takeDown(): Promise<void> {
    this.address = null
    this.problem = null
    const { server } = this
    const other = this.d.door?.down() // never fails
    try {
      await this.unpublish()
    } catch (e) {
      log(e)
      this.left = { code: 'unpublish', text: encodeError('sharing.unpublish') }
    }
    await other
    this.server = null
    this.isClosed = false
    await server?.close()
  }

  /** Takes back whatever was published, also before this start of the app. What cannot be is left, and shown. */
  private async unpublish(): Promise<void> {
    const before = this.remembered()
    if (before.length === 0) {
      this.left = null
      return
    }
    const state = await this.d.tailscale.status()
    const stay: Published[] = []
    let failed = false
    for (const p of before.filter((x) => !isElsewhere(x, state))) {
      try {
        if (!state.running) throw new Error('Tailscale does not run, so its address cannot be taken back')
        if ((await this.d.tailscale.takeBack(p.port)) === 'left') throw new Error('its address is still there')
      } catch (e) {
        log(e)
        failed = true
        stay.push(p)
      }
    }
    this.published &&= failed
    const others = failed ? before.filter((p) => isElsewhere(p, state)) : await this.takeOthers(before, state)
    this.left = failed ? { code: 'unpublish', text: encodeError('sharing.unpublish') } : this.other(others)
    this.d.published.save([...others, ...stay])
  }

  /** What may be on a tailnet. When that is not known, the one that would be. */
  private remembered(): Published[] {
    try {
      return this.d.published.load()
    } catch (e) {
      log(e)
      return [{ dnsName: null, loginName: null, port: this.d.port }]
    }
  }

  private lookForOthers(state: TailscaleState): void {
    this.left = this.other(this.remembered().filter((p) => isElsewhere(p, state)))
  }

  /** Those under another account, once nothing of this one is there. */
  private async elsewhere(state: TailscaleState): Promise<Published[]> {
    const all = this.remembered()
    const others = all.filter((p) => isElsewhere(p, state))
    return others.length < all.length ? others : this.takeOthers(all, state)
  }

  /** If something of ours is there after all, it is the same account, which only got another name. */
  private async takeOthers(all: Published[], state: TailscaleState): Promise<Published[]> {
    const others = all.filter((p) => isElsewhere(p, state))
    if (others.length === 0 || !state.running) return others
    try {
      const gone = (await this.d.tailscale.takeBack(others[0].port)) === 'gone'
      return gone ? [] : others
    } catch (e) {
      log(e)
      return others
    }
  }

  private other(all: Published[]): SharingOverview['problem'] {
    this.others = all
    const p = all.find((x) => !x.hidden)
    return p ? { code: 'otherAccount', text: encodeError('sharing.otherAccount', { name: p.loginName ?? p.dnsName ?? '' }) } : null
  }

  /** It is tried again. */
  private fail(code: SharingProblem, text?: string): void {
    this.address = null
    this.problem = text === undefined ? { code } : { code, text }
  }

  // ---- what the screens are told

  doorChanged(): void {
    this.tell()
  }

  private tell(): void {
    if (this.quitting) return
    this.telling ??= setTimeout(() => {
      this.telling = null
      const o = this.overview()
      try {
        // Which there are cannot be told: those that are shown stay.
        if (!o.unreadable) this.showRequests(o.on ? o.requests : [])
      } catch (e) {
        log(e)
      }
      for (const cb of this.listeners) {
        try {
          cb(o)
        } catch (e) {
          log(e)
        }
      }
    }, TELL_MS)
  }

  /** In inbox. */
  private showRequests(requests: JoinRequest[]): void {
    const { inbox } = this.d
    const there = inbox.items().filter((i) => i.key.startsWith(JOIN_KEY)).map((i) => i.key)
    const keyOf = (r: JoinRequest): string => `${JOIN_KEY}${r.id}`
    const wanted = new Set(requests.map(keyOf))
    for (const key of there) if (!wanted.has(key)) inbox.resolve(key)
    const anew = requests.filter((r) => !there.includes(keyOf(r))).map((r): InboxItem => ({
      key: keyOf(r), kind: 'guest-join', title: tMain(GUEST_JOIN_TITLE, { lng: 'en' }), titleKey: GUEST_JOIN_TITLE,
      who: r.guestName, joinRequest: r.id, at: Math.floor(r.at / 1000)
    }))
    const told = anew.filter((item) => inbox.upsertExternal(item))
    if (told.length > 0) for (const cb of this.joinListeners) cb(told)
  }

  private overview(): SharingOverview {
    const { book } = this.d
    const cannot = this.d.cannot()
    const ours = cannot ? { code: cannot } : this.problem
    const left = this.left ?? this.d.door?.left() ?? null
    const problem = ours ?? left
    const also = ours && left ? { also: left } : {}
    const door = this.d.door ? { door: this.d.door.view() } : {}
    try {
      const on = book.isOn()
      const guests = book.guests().map((g): GuestView => ({
        ...g, connected: this.server?.connected(g.id) === true, shares: book.sharesOf(g.id).map((s) => this.viewOf(s))
      }))
      return { on, problem, ...also, ...door, address: this.address, guests, requests: book.requests(), invites: book.invites() }
    } catch (e) {
      return { on: this.wasOn && !this.wantsOff, unreadable: true, problem: { code: 'broken', text: messageOf(e) }, ...(left ? { also: left } : {}), ...door, address: null, guests: [], requests: [], invites: [] }
    }
  }

  private viewOf(s: Share): ShareView {
    return { ...s, botName: this.d.botName(s.sourceProfile), usedToday: this.d.sessions.used(s.id) }
  }

  private note(guest: string, share: string | null, kind: SharingLogRow['kind'], detail = ''): void {
    this.d.log.add({ guest, share, kind, detail })
  }

  private noteShare(kind: 'start' | 'end', s: Share): void {
    this.note(s.guestId, s.id, kind, this.d.botName(s.sourceProfile))
  }

  /** One that is made, is still to be, or has ended. */
  private lentAs(id: string): Lent {
    const share = this.d.shares.get(id) ?? this.d.book.guests().flatMap((g) => this.d.book.sharesOf(g.id)).find((s) => s.id === id)
    if (share) return share
    const ended = this.d.book.ended().find((e) => e.share === id)
    if (!ended) throw new LocalizedError('sharing.unknown')
    return { id, sourceProfile: ended.sourceProfile, ended: true }
  }

  /** How many memories there are; null when that cannot be told. */
  private async countOf(share: Lent): Promise<number | null> {
    try {
      return (await this.d.memories(share)).length
    } catch {
      return null
    }
  }

  // ---- SharingHostApi

  async sharingGet(): Promise<SharingOverview> {
    return this.overview()
  }

  async sharingSetOn(on: boolean): Promise<SharingOverview> {
    const cannot = this.d.cannot()
    if (on && cannot) throw new LocalizedError(ERROR[cannot])
    this.wantsOff = !on
    const done = this.d.book.setOn(on)
    done.catch(() => undefined) // heard below
    if (on) {
      // The shares can take minutes, and tell by themselves how they are.
      if (!this.d.book.isOn()) await done
      done.catch(log)
      await this.sync()
    } else {
      await this.sync() // nobody comes in any more; whether it could be stored is heard then
      await done
    }
    return this.overview()
  }

  sharingSources(): Promise<SharingSource[]> {
    return this.d.sources()
  }

  async sharingCheckFolder(path: string, share?: string): Promise<string | null> {
    try {
      await this.d.checkFolder(String(path ?? ''), share)
      return null
    } catch (e) {
      return messageOf(e)
    }
  }

  async sharingInvite(o: InviteAsk): Promise<{ invite: string; expiresAt: number }> {
    const { address } = this
    if (this.d.book.isOn() && address === null) throw new LocalizedError('sharing.notReachable')
    const { code, expiresAt } = this.d.book.invite({ ...o, door: 'tailnet' })
    return { invite: makeInvite(address!, code), expiresAt }
  }

  /** Its time starts once the door was reached. Until then nothing is stored. */
  async sharingInvitePublic(o: InviteAsk): Promise<{ id: string; invite: string; expiresAt: number } | null> {
    const { door, book } = this.d
    if (!door) throw new LocalizedError('sharing.unavailable')
    if (!book.isOn()) throw new LocalizedError('sharing.off')
    return door.prepare((address) => {
      const { id, code, expiresAt } = book.invite({ ...o, door: 'public' })
      return { id, invite: makeInvite(address, code, 'public'), expiresAt }
    })
  }

  async sharingCancelPrepare(): Promise<void> {
    this.d.door?.cancel()
  }

  async sharingDoorRetry(): Promise<void> {
    this.d.door?.retry()
  }

  async sharingCancelInvite(id: string): Promise<void> {
    this.d.book.cancelInvite(id)
  }

  async sharingAnswer(request: string, approve: boolean): Promise<string | null> {
    const isNew = approve && this.d.book.requests().some((r) => r.id === request)
    const guest = await this.d.book.answer(request, approve)
    if (guest !== null && isNew) for (const s of this.d.book.sharesOf(guest)) if (s.state === 'ready') this.noteShare('start', s)
    return guest
  }

  async sharingAddShare(guest: string, sourceProfile: string, rules: ShareRules): Promise<ShareView> {
    const share = await this.d.book.addShare(guest, sourceProfile, rules)
    this.noteShare('start', share)
    return this.viewOf(share)
  }

  async sharingUpdateShare(id: string, rules: ShareRules, revision: number): Promise<ShareView> {
    if (typeof revision !== 'number') throw new LocalizedError('sharing.changedMeanwhile')
    const share = await this.d.book.updateShare(id, rules, revision)
    this.note(share.guestId, share.id, 'rules')
    return this.viewOf(share)
  }

  async sharingStartShare(id: string): Promise<ShareView> {
    const share = await this.d.book.startShare(id)
    this.noteShare('start', share)
    return this.viewOf(share)
  }

  async sharingEndShare(id: string, o: { deleteProfile: boolean }): Promise<{ stopped: boolean }> {
    const share = this.d.shares.get(id)
    const r = await this.d.book.endShare(id, { deleteProfile: o?.deleteProfile === true })
    if (share && r.stopped) this.noteShare('end', share)
    return r
  }

  async sharingSetGuest(guest: string, o: { name?: string; expiresAt?: number | null }): Promise<void> {
    const before = this.d.book.guests().find((g) => g.id === guest)?.expiresAt
    const done = this.d.book.setGuest(guest, o)
    // It holds from now on, whatever comes of the shares.
    const now = this.d.book.guests().find((g) => g.id === guest)?.expiresAt
    if (now !== undefined && now !== before) this.note(guest, null, 'expiry', now === null ? '' : String(now))
    await done
  }

  async sharingSuspend(guest: string, on: boolean): Promise<{ stopped: boolean }> {
    const done = on ? this.d.book.suspend(guest) : this.d.book.resume(guest).then(() => ({ stopped: true }))
    const r = await done
    this.note(guest, null, on ? 'suspend' : 'resume')
    return r
  }

  async sharingRevoke(guest: string, o: { deleteProfile: boolean }): Promise<{ stopped: boolean }> {
    const r = await this.d.book.revoke(guest, { deleteProfile: o?.deleteProfile === true })
    this.note(guest, null, 'revoke')
    return r
  }

  async sharingLog(guest: string, before?: number): Promise<SharingLogRow[]> {
    return this.d.log.read(guest, before ?? undefined)
  }

  async sharingMemories(share: string): Promise<GuestMemory[]> {
    return this.d.memories(this.lentAs(share))
  }

  sharingForget(share: string, id: string | 'all'): Promise<void> {
    return Promise.resolve().then(() => this.d.forget(this.lentAs(share), String(id)))
  }

  /** The notice of what is left under another account. It is still taken back when that account is there again. */
  async sharingPutAway(): Promise<SharingOverview> {
    const done = this.queue.then(() => {
      if (this.left?.code !== 'otherAccount') return
      const known = (p: Published): boolean => this.others.some((x) => x.dnsName === p.dnsName && x.loginName === p.loginName)
      this.d.published.save(this.remembered().map((p) => (known(p) ? { ...p, hidden: true } : p)))
      this.left = null
    })
    this.queue = done.catch(log)
    await done
    await this.d.door?.putAway()
    this.tell()
    return this.overview()
  }

  async sharingEnded(): Promise<EndedShare[]> {
    const all = await Promise.all(this.d.book.ended().map(async ({ share, sourceProfile, guestName, endedAt }) => {
      const memories = await this.countOf({ id: share, sourceProfile, ended: true })
      return memories === 0 ? [] : [{ share, botName: this.d.botName(sourceProfile), guestName, endedAt, memories }]
    }))
    return all.flat()
  }

  async sharingKept(): Promise<{ profile: string; botName: string | null; guestName: string | null; endedAt: number | null }[]> {
    const known = this.d.book.kept()
    return this.unused().map((profile) => {
      const k = known.find((x) => x.profile === profile)
      return { profile, botName: k?.botName ?? null, guestName: k?.guestName ?? null, endedAt: k?.endedAt ?? null }
    })
  }

  async sharingDeleteKept(profile: string): Promise<void> {
    if (typeof profile !== 'string' || basename(profile) !== profile || !SHARE_PROFILE.test(profile)) throw new LocalizedError('sharing.unknown')
    if (this.inUse().has(profile)) throw new LocalizedError('sharing.profileInUse')
    await this.d.deleteProfile(profile)
    this.d.book.forgetKept(profile)
  }

  /** A list that cannot be read is an error. */
  private inUse(): Set<string> {
    const planned = this.d.book.guests().flatMap((g) => this.d.book.sharesOf(g.id))
    return new Set([...this.d.shares.list(), ...planned].map((s) => s.profile))
  }

  private unused(): string[] {
    const inUse = this.inUse()
    return this.d.profiles().filter((p) => !inUse.has(p))
  }
}
