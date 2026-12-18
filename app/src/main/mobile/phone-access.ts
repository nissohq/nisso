// Phone access on the Mac, put together: the bridge with its device keys, the way over Tailscale, and the public door for
// phones without it (Tailscale Funnel, which leads to the bridge's public listener).
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { encodeError, LocalizedError } from '../../shared/i18n/errors'
import { FUNNEL_PORTS } from '../../shared/mobile'
import { PublicDoor, type PublicDoorDeps } from '../sharing/public-door'
import { PublishedStore, storedFunnelPorts, type Published } from '../sharing/published'
import type { Probe } from '../sharing/reach'
import { createBridgeAuth } from './auth'
import { createMobileController, type MobileController, type MobileControllerDeps } from './controller'
import type { DeviceStore } from './devices'
import type { Funnel } from './funnel'
import { startBridge, type BridgeOpts } from './server'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * The id that this Mac's bridge gives to anybody who asks: a random one, for this alone. It is made once and stays, and no
 * move takes it along. What a phone signs does not hold it, so another one would not cut a phone off; all the same a file
 * that cannot be read is left as it is, as the id may be back with the next start.
 */
export function bridgeId(userData: string): string {
  const file = join(userData, 'mobile-bridge-id')
  const id = randomUUID()
  const say = (what: string, e?: unknown): void => console.error(`[mobile] the id of the phone bridge ${what}`, ...(e ? [(e as NodeJS.ErrnoException).code ?? 'unknown error'] : []))
  try {
    const had = fs.readFileSync(file, 'utf8').trim()
    if (UUID.test(had)) return had
    say('was damaged, so it has a new one')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      say('cannot be read, so it has another one until the next start:', e)
      return id
    }
  }
  try {
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${id}\n`, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (e) {
    say('could not be stored:', e)
  }
  return id
}

/** Which Mac it is, for a comparison and nothing else: salted, so that it cannot be found again in anything else. */
export function macStamp(hardwareId: string, salt: string = randomBytes(16).toString('hex')): string {
  return `${salt}:${createHmac('sha256', salt).update(hardwareId).digest('hex')}`
}

/** How often an open door is looked at: each look starts three processes, and it is open always. */
const LOOK_MS = 5 * 60_000
/** A new name takes its time until a phone finds it everywhere; seen: a minute, and more where it was asked for too early. */
const FRESH_MS = 10 * 60_000

type Own = Pick<Published, 'mac' | 'known' | 'live'>

/**
 * `<userData>/mobile-public-door.json`: what the door has published; and in an entry without a port on the internet, which
 * the door never sees, whether its switch was turned on here, and which address the phones know, and since when it has been live.
 * It names the Mac, as a copy of all the files may come to another one.
 */
export class PhoneDoorRecord {
  private readonly store: PublishedStore
  private own: Own = {}
  private mac: string | null = null
  private repairing: Promise<void> | null = null

  constructor(userData: string, private readonly port: number, private readonly hardwareId: () => Promise<string | null>, private readonly tailscale: { funnel: Pick<Funnel, 'takeBack'>; status(): Promise<{ running: boolean }> }) {
    this.store = new PublishedStore(userData, 'mobile-public-door.json', { broken: 'mobile.doorRecordBroken', duringMove: true })
    try {
      const { mac, known, live } = this.store.load().find((p) => p.funnelPort === undefined) ?? {}
      this.own = { mac, known, live }
    } catch {
      // not known to be on, so it is not
    }
  }

  load(): Published[] {
    return this.store.load().filter((p) => p.funnelPort !== undefined)
  }

  save(published: Published[]): void {
    const { mac, known, live } = this.own
    this.store.save(mac || known ? [...published, { dnsName: null, loginName: null, port: this.port, down: true, ...(mac ? { mac } : {}), ...(known ? { known } : {}), ...(live ? { live } : {}) }] : published)
  }

  /** Finds out which Mac this is. False: it cannot be told now. */
  async knowsMac(): Promise<boolean> {
    this.mac = await this.hardwareId()
    return this.mac !== null
  }

  /** null: it was turned on on some Mac, and which one this is is not known. */
  isOnHere(): boolean | null {
    const stamp = this.own.mac
    if (!stamp) return false
    return this.mac === null ? null : macStamp(this.mac, stamp.split(':')[0]) === stamp
  }

  setOnHere(on: boolean): void {
    if (!on) {
      if (!this.own.mac) return
      // Another Mac's addresses are no business of this one, and its owner need not hear of them here.
      const isOthers = this.isOnHere() === false
      this.own = { known: this.own.known }
      return this.save(this.load().map((p) => (isOthers ? { ...p, hidden: true } : p)))
    }
    if (!this.mac) throw new LocalizedError('mobile.publicNotHere')
    this.change({ mac: macStamp(this.mac) })
  }

  /** Whether the phones know another address than this one. Not while none was paired at any. */
  isNew(address: string): boolean {
    return !!this.own.known && this.own.known !== address
  }

  /** A phone was paired at this one; or the owner knows that the others were not. */
  setKnown(address: string): void {
    if (this.own.known !== address) this.change({ known: address })
  }

  /** It is live. Since when stays, also over a start, as long as it has this name and is not switched off. */
  setLive(address: string): void {
    const name = new URL(address).hostname
    if (this.own.live?.name !== name) this.change({ live: { name, since: Date.now() } })
  }

  /** For how many more ms a phone may not find this address, as it is new. */
  freshFor(address: string): number {
    const { live } = this.own
    const age = live?.name === new URL(address).hostname ? Date.now() - live.since : FRESH_MS
    return age >= 0 && age < FRESH_MS ? FRESH_MS - age : 0
  }

  /** What cannot be stored is not so. */
  private change(to: Own): void {
    const { own } = this
    this.own = { ...own, ...to }
    try {
      this.save(this.load())
    } catch (e) {
      this.own = own
      throw e
    }
  }

  isBroken(): boolean {
    try {
      this.store.load()
      return false
    } catch {
      return true
    }
  }

  /** Out of a file that cannot be read: what leads to our port is taken back, wherever it is, and then the file is kept aside. */
  repair(): Promise<void> {
    return (this.repairing ??= this.mend().finally(() => { this.repairing = null }))
  }

  private async mend(): Promise<void> {
    // One that does not run says that it serves nothing, and serves it again once it runs.
    if (!(await this.tailscale.status()).running) throw new LocalizedError('mobile.doorRecordUnchecked')
    for (const p of FUNNEL_PORTS) {
      let is: Awaited<ReturnType<Funnel['takeBack']>>
      try {
        is = await this.tailscale.funnel.takeBack(p, this.port)
      } catch (e) {
        console.error('[mobile] what is served could not be told:', e instanceof Error ? e.message : e)
        throw new LocalizedError('mobile.doorRecordUnchecked')
      }
      if (is === 'left') throw new LocalizedError('mobile.doorUnpublish')
    }
    if (this.isBroken()) this.store.setAside()
  }
}

/**
 * `<userData>/mobile-off`: phone access was turned off here, and that is not done yet: it may still be on the tailnet, or the
 * prefs could not be written (a move keeps them). The next start goes on with it. No move takes it along.
 */
function offMark(userData: string): NonNullable<MobileControllerDeps['offMark']> {
  const file = join(userData, 'mobile-off')
  return {
    isSet: () => {
      try {
        fs.lstatSync(file)
        return true
      } catch (e) {
        return (e as NodeJS.ErrnoException).code !== 'ENOENT'
      }
    },
    set: (on) => (on ? fs.writeFileSync(file, '', { mode: 0o600 }) : fs.rmSync(file, { force: true }))
  }
}

/** It is this Mac's bridge that answers, which Tailscale told who asks. Where there is no Tailscale in between, we say that ourselves. */
function ping(id: string, origin: string): Probe {
  const isHere = isIP(new URL(origin).hostname) !== 0
  return {
    path: '/api/ping', headers: isHere ? { 'X-Forwarded-For': '127.0.0.1' } : {},
    ok: (b) => (b as { nisso?: unknown; id?: unknown } | null)?.nisso === true && (b as { id?: unknown }).id === id
  }
}

export interface PhoneAccessDeps extends Pick<MobileControllerDeps, 'prefs' | 'tailscale' | 'isGuest' | 'changed'> {
  userData: string
  devices: DeviceStore
  bridge: Omit<BridgeOpts, 'ownerLogin' | 'devices' | 'auth' | 'clientIpFrom' | 'publicOrigin' | 'publicPort'>
  /** The public door's port, and what puts it on the internet; null: none. */
  way: Pick<PublicDoorDeps, 'port' | 'funnel' | 'status' | 'reach'> | null
  /** What tells this Mac from every other; null: that cannot be read. Asked only when the public switch is on. */
  hardwareId(): Promise<string | null>
  /** A phone of this name was paired with a key: the owner is to hear of it, in case it was not them. */
  paired?: (name: string) => void
}

/** `addressSeen`: the owner knows that the public address has changed. */
export type PhoneAccess = MobileController & { addressSeen(): Promise<void> }

export function createPhoneAccess(d: PhoneAccessDeps): PhoneAccess {
  const { userData, devices, way } = d
  const id = bridgeId(userData)
  const auth = createBridgeAuth({ id, devices, origins: () => controller.origins(), logFile: join(userData, 'mobile-auth-log.jsonl') })
  const sharing = new PublishedStore(userData, 'sharing-public-door.json')
  const record = way ? new PhoneDoorRecord(userData, way.port, d.hardwareId, way) : undefined
  const hasPublic = (): boolean => devices.list().some((x) => !x.legacy)
  const door = way && record
    ? new PublicDoor({
        ...way, name: 'phone', published: record,
        // Open as long as it is switched on. The port stays with the phones that know it.
        book: { publicUntil: () => Infinity, hasPublic },
        choice: () => ({ avoid: storedFunnelPorts(sharing) }), yields: true, lookMs: LOOK_MS,
        says: { unpublish: () => encodeError('mobile.doorUnpublish'), otherAccount: (name) => encodeError('mobile.doorOtherAccount', { name }) },
        reach: (origin, o) => way.reach(origin, { ...o, probe: ping(id, origin) }),
        changed: doorChanged
      })
    : undefined
  let notFresh: ReturnType<typeof setTimeout> | undefined
  function doorChanged(): void {
    const address = controller.publicOrigin()
    if (address && record) {
      try {
        record.setLive(address)
      } catch (e) {
        console.error('[mobile] since when the address is live could not be stored:', e instanceof Error ? e.message : e)
      }
      clearTimeout(notFresh)
      const ms = record.freshFor(address)
      if (ms > 0) (notFresh = setTimeout(() => controller.doorChanged(), ms)).unref()
    }
    controller.doorChanged()
  }
  /** From now on the address as it is now is the one that the phones know. */
  function knowAddress(): void {
    const address = controller.publicOrigin()
    if (address) record?.setKnown(address)
    controller.doorChanged()
  }
  // The last phone with a key may be gone, and nobody has to be told of a changed address.
  devices.on('changed', () => controller.doorChanged())
  devices.on('paired', (name: string, isPublic: boolean) => {
    try {
      if (isPublic) knowAddress()
    } catch (e) {
      console.error('[mobile] the address of a paired phone could not be stored:', e instanceof Error ? e.message : e)
    }
    try {
      d.paired?.(name)
    } catch (e) {
      // It is paired all the same.
      console.error('[mobile] a pairing could not be told:', e instanceof Error ? e.message : e)
    }
  })
  const controller: MobileController = createMobileController({
    prefs: d.prefs, tailscale: d.tailscale, isGuest: d.isGuest, changed: d.changed, devices, door, doorRecord: record, isNewAddress: (a) => record?.isNew(a) === true && hasPublic(), isFreshAddress: (a) => (record?.freshFor(a) ?? 0) > 0, offMark: offMark(userData), startBridge,
    bridge: { ...d.bridge, devices, auth, clientIpFrom: 'funnel', publicOrigin: () => controller.publicOrigin() }
  })
  return { ...controller, addressSeen: async () => knowAddress() }
}
