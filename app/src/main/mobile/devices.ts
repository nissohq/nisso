import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { StateFile } from '../state-file'
import { isExpoPush, isPushWhen, pushAddress, type MobileDevice, type PushTarget, type PushWhen } from '../../shared/mobile'
import { validatePushTarget } from './push'
import { isKeyAlg, publicKeyOf } from '../../core/auth/keys'
import { scopesFor, type DeviceKind, type KeyAlg, type Scope } from '../../core/auth/types'

/**
 * A paired device (spec https pairing §6.1). 0.3.0 phones carry only a long-lived bearer token (`tokenHash`), accepted
 * only on the tailnet listener (D30); devices paired with a key carry `publicKey` + `alg` and open short sessions.
 */
export interface Device {
  id: string
  name: string
  kind: DeviceKind
  publicKey?: string
  alg?: KeyAlg
  /** Legacy bearer token (0.3.0 phones), SHA-256 hex. */
  tokenHash?: string
  /** kind 'mac': the Mac's machine id (= the sync macId). */
  machineId?: string
  scopes: Scope[]
  createdAt: number
  lastSeenAt: number
  /** Public listener only. */
  lastSeenIp?: string
  push?: PushTarget
  /** kind 'view': the paired Mac let it in as its own view of this machine, which may do what the Mac's window may (DESK_RPCS). */
  desk?: true
  /** When it is told; without one 'away'. Stays when its notifications are turned off. */
  pushWhen?: PushWhen
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const CODE_LENGTH = 8
const CODE_TTL_MS = 5 * 60 * 1000
/**
 * Wrong tries that kill a code. The public listener gives each source five of its own (rate-limit.ts 'pair'), so a
 * stranger cannot use up the owner's code. The total is only a backstop, high enough that many sources cannot burn the
 * code cheaply either (a free IPv6 /48 has 65 536 of them): 10 000 guesses of 2^40 codes hit with odds of about 1e-8.
 */
const MAX_FAILURES = 10_000
/** 0.3.0 pairing has no source to count by (a tailnet only): five wrong tries kill the code there, as before. */
const LEGACY_WEIGHT = MAX_FAILURES / 5
const LAST_SEEN_INTERVAL_MS = 60 * 1000
const KINDS: readonly DeviceKind[] = ['mac', 'phone', 'view']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface Pending {
  /** Only in the process that made the code (the Mac's own UI shows it); never written. */
  code: string | null
  codeHash: string
  expiresAt: number
  failures: number
  /** Asked for by the Mac for its own view: no other kind of device gets in by it. */
  desk?: true
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

function hashEquals(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}

function normalizeCode(raw: string): string {
  return raw.replace(/[-\s]/g, '').toUpperCase()
}

/** Control characters, line breaks, what has no width (but for U+200D, which joins emoji), and what turns the direction of the text around it. */
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g

const cleanName = (name: unknown, fallback: string): string => (typeof name === 'string' ? name.replace(UNSEEN, ' ').trim().slice(0, 60) : '') || fallback

function loadDevice(d: unknown): Device | null {
  const o = d as Partial<Device> | null
  if (!o || typeof o.id !== 'string' || typeof o.name !== 'string' || typeof o.createdAt !== 'number' || typeof o.lastSeenAt !== 'number') return null
  const hasToken = typeof o.tokenHash === 'string'
  const hasKey = typeof o.publicKey === 'string' && isKeyAlg(o.alg)
  if (!hasToken && !hasKey) return null
  // A 0.3.0 entry (a token and no kind) is a phone with the remote scope.
  const kind: DeviceKind = KINDS.includes(o.kind as DeviceKind) ? (o.kind as DeviceKind) : 'phone'
  const out: Device = { id: o.id, name: o.name, kind, scopes: scopesFor(kind), createdAt: o.createdAt, lastSeenAt: o.lastSeenAt }
  if (hasToken) out.tokenHash = o.tokenHash
  if (hasKey) {
    out.publicKey = o.publicKey
    out.alg = o.alg
  }
  if (kind === 'mac' && typeof o.machineId === 'string') out.machineId = o.machineId
  if (kind === 'view' && o.desk === true) out.desk = true
  if (typeof o.lastSeenIp === 'string') out.lastSeenIp = o.lastSeenIp.slice(0, 45)
  const valid = o.push === undefined ? null : validatePushTarget(o.push)
  if (valid) out.push = valid
  if (isPushWhen(o.pushWhen)) out.pushWhen = o.pushWhen
  return out
}

export interface KeyPairInput {
  name: string
  kind: DeviceKind
  alg: KeyAlg
  publicKey: string
  machineId?: string
}

/**
 * Paired devices. Tokens and codes are never stored, only their SHA-256 hex. The file may also be changed by the CLI
 * (`brain-cli devices …` over SSH while the brain runs): every call first re-reads it when it changed on disk,
 * and a device that vanished from it is revoked here too (its sessions and sockets go).
 */
export class DeviceStore extends EventEmitter {
  private devices: Device[] = []
  private pending: Pending | null = null
  private stamp = ''

  constructor(private readonly file: StateFile, private readonly now: () => number = Date.now) {
    super()
    this.load()
  }

  private diskStamp(): string {
    const p = (this.file as { path?: unknown }).path
    if (typeof p !== 'string') return ''
    try {
      const s = fs.statSync(p)
      return `${s.ino}:${s.mtimeMs}:${s.size}`
    } catch {
      return 'none'
    }
  }

  private load(): void {
    const raw = this.file.read<unknown>(null)
    const r = raw && typeof raw === 'object' ? (raw as { devices?: unknown; pending?: unknown }) : {}
    const list = Array.isArray(r.devices) ? r.devices : []
    this.devices = list.map(loadDevice).filter((d): d is Device => !!d)
    const p = r.pending as Partial<Pending> | null | undefined
    if (p && typeof p.codeHash === 'string' && typeof p.expiresAt === 'number' && typeof p.failures === 'number') {
      const same = this.pending && this.pending.codeHash === p.codeHash
      this.pending = { code: same ? this.pending!.code : null, codeHash: p.codeHash, expiresAt: p.expiresAt, failures: p.failures, ...(p.desk === true ? { desk: true as const } : {}) }
    } else this.pending = null
    this.stamp = this.diskStamp()
  }

  /** Re-reads the file when another process (the CLI) changed it; emits `revoked` for every device that went. */
  refresh(): void {
    const s = this.diskStamp()
    if (!s || s === this.stamp) return
    const before = new Set(this.devices.map((d) => d.id))
    this.load()
    const now = new Set(this.devices.map((d) => d.id))
    let gone = false
    for (const id of before) {
      if (!now.has(id)) {
        gone = true
        this.emit('revoked', id)
      }
    }
    if (gone || before.size !== now.size) this.emit('changed')
  }

  private save(): void {
    const pending = this.pending ? { codeHash: this.pending.codeHash, expiresAt: this.pending.expiresAt, failures: this.pending.failures, ...(this.pending.desk ? { desk: true as const } : {}) } : null
    this.file.write({ devices: this.devices, ...(pending ? { pending } : {}) })
    this.stamp = this.diskStamp()
  }

  /** As `save`; when it cannot be written, `undo` takes the change back, so that what holds is what is stored and a new try writes it. */
  private saveOr(undo: () => void): void {
    try {
      this.save()
    } catch (e) {
      undo()
      throw e
    }
  }

  /** Save and tell listeners (the Mac settings list) that the device list changed. */
  private commit(): void {
    this.save()
    this.emit('changed')
  }

  private activePending(): Pending | null {
    this.refresh()
    if (this.pending && this.now() > this.pending.expiresAt) this.pending = null
    return this.pending
  }

  /** A new code replaces the old one (8 symbols of 32, 5 minutes, single use, see MAX_FAILURES). */
  startPairing(o: { desk?: boolean } = {}): { code: string; expiresAt: number } {
    this.refresh()
    let code = ''
    for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)]
    this.pending = { code, codeHash: sha256(code), expiresAt: this.now() + CODE_TTL_MS, failures: 0, ...(o.desk ? { desk: true as const } : {}) }
    this.save()
    return { code, expiresAt: this.pending.expiresAt }
  }

  pendingCode(): { code: string; expiresAt: number } | null {
    const p = this.activePending()
    return p?.code ? { code: p.code, expiresAt: p.expiresAt } : null
  }

  /** Checks a code (constant time); a wrong one counts against it. The failure count after this try, or 0 on success. */
  private takeCode(code: string, weight = 1, isView = false): { ok: true; desk: boolean } | { ok: false; failures: number } {
    const p = this.activePending()
    if (!p) return { ok: false, failures: 0 }
    if (!hashEquals(sha256(normalizeCode(String(code ?? ''))), p.codeHash)) {
      p.failures += weight
      if (p.failures >= MAX_FAILURES) this.pending = null
      this.save()
      return { ok: false, failures: p.failures }
    }
    if (p.desk && !isView) return { ok: false, failures: p.failures }
    this.pending = null
    return { ok: true, desk: p.desk === true }
  }

  /** 0.3.0 pairing: a long-lived bearer token (the Mac's own bridge, and the tailnet listener only on the VPS). */
  exchange(code: string, name: string): { deviceId: string; token: string } | null {
    if (!this.takeCode(code, LEGACY_WEIGHT).ok) return null
    const token = randomBytes(32).toString('hex')
    const t = this.now()
    const device: Device = { id: randomBytes(8).toString('hex'), name: cleanName(name, 'Phone'), kind: 'phone', scopes: scopesFor('phone'), tokenHash: sha256(token), createdAt: t, lastSeenAt: t }
    this.devices.push(device)
    this.commit()
    return { deviceId: device.id, token }
  }

  /** Spec §6.3: a phone or the switcher's view pairs its public key with a code. A code never makes a Mac (D27). `isPublic`: by the public listener. */
  exchangeKey(code: string, i: { name: unknown; kind: unknown; alg: unknown; publicKey: unknown; isPublic?: boolean }): { ok: true; device: Device } | { ok: false; failures: number } {
    const kind = i.kind === 'view' ? 'view' : i.kind === 'phone' ? 'phone' : null
    if (!kind || !isKeyAlg(i.alg) || typeof i.publicKey !== 'string' || !publicKeyOf(i.alg, i.publicKey)) return { ok: false, failures: -1 }
    const r = this.takeCode(code, 1, kind === 'view')
    if (!r.ok) return r
    const device = this.add({ name: cleanName(i.name, kind === 'view' ? 'Nisso' : 'Phone'), kind, alg: i.alg, publicKey: i.publicKey }, r.desk)
    this.emit('paired', device.name, i.isPublic === true)
    return { ok: true, device }
  }

  /**
   * Spec §6.3: the installing Mac pairs over SSH (`brain-cli devices add`). The same Mac paired again ("Repair
   * connection") replaces its old entry, which is revoked.
   */
  addKeyDevice(i: KeyPairInput): Device {
    this.refresh()
    if (!KINDS.includes(i.kind) || !isKeyAlg(i.alg) || !publicKeyOf(i.alg, i.publicKey)) throw new Error('devices add: bad key')
    if (i.kind === 'mac' && (typeof i.machineId !== 'string' || !UUID.test(i.machineId))) throw new Error('devices add: bad machine id')
    const old = i.kind === 'mac' ? this.devices.filter((d) => d.kind === 'mac' && d.machineId === i.machineId).map((d) => d.id) : []
    if (old.length) this.devices = this.devices.filter((d) => !old.includes(d.id))
    const device = this.add({ ...i, name: cleanName(i.name, i.kind === 'mac' ? 'Mac' : 'Phone') })
    for (const id of old) this.emit('revoked', id)
    return device
  }

  private add(i: KeyPairInput, desk = false): Device {
    const t = this.now()
    const device: Device = {
      id: randomBytes(8).toString('hex'),
      name: i.name,
      kind: i.kind,
      alg: i.alg,
      publicKey: i.publicKey,
      ...(i.kind === 'mac' && i.machineId ? { machineId: i.machineId } : {}),
      scopes: scopesFor(i.kind),
      ...(desk ? { desk: true as const } : {}),
      createdAt: t,
      lastSeenAt: t
    }
    this.devices.push(device)
    this.commit()
    return { ...device }
  }

  /** A legacy bearer token's device (0.3.0 phones), or null. Key devices never match here. */
  verify(token: string): Device | null {
    if (!token) return null
    this.refresh()
    const hash = sha256(token)
    let found: Device | null = null
    for (const d of this.devices) {
      if (d.tokenHash && hashEquals(d.tokenHash, hash)) found = d
    }
    if (!found) return null
    this.touch(found.id)
    return { ...found }
  }

  get(id: string): Device | null {
    this.refresh()
    const d = this.devices.find((x) => x.id === id)
    return d ? { ...d } : null
  }

  /** The key and scopes of a key device (the session store's lookup), or null. */
  keyInfo(id: string): { alg: KeyAlg; publicKey: string; scopes: Scope[] } | null {
    const d = this.get(id)
    return d && d.publicKey && d.alg ? { alg: d.alg, publicKey: d.publicKey, scopes: d.scopes } : null
  }

  /** Last seen (and the public IP it came from), written at most once a minute per device unless the IP changed. */
  touch(id: string, ip?: string): void {
    this.refresh()
    const d = this.devices.find((x) => x.id === id)
    if (!d) return
    const t = this.now()
    const ipChanged = ip !== undefined && ip !== d.lastSeenIp
    if (t - d.lastSeenAt < LAST_SEEN_INTERVAL_MS && !ipChanged) return
    d.lastSeenAt = t
    if (ip !== undefined) d.lastSeenIp = ip.slice(0, 45)
    this.save()
  }

  list(): MobileDevice[] {
    this.refresh()
    return this.devices.map((d) => ({
      id: d.id,
      name: d.name,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      pushEnabled: !!d.push,
      kind: d.kind,
      ...(d.lastSeenIp ? { lastSeenIp: d.lastSeenIp } : {}),
      legacy: !d.publicKey
    }))
  }

  /** The `mac` devices (pairing notices go to them). */
  macIds(): string[] {
    this.refresh()
    return this.devices.filter((d) => d.kind === 'mac').map((d) => d.id)
  }

  /** One address belongs to one device (re-pairing a phone keeps its iOS subscription). False for an unknown id. */
  setPush(id: string, target: PushTarget | null): boolean {
    this.refresh()
    const device = this.devices.find((d) => d.id === id)
    if (!device) return false
    let changed = false
    const before = this.devices.map((d) => [d, d.push] as const)
    if (target) {
      for (const other of this.devices) {
        if (other !== device && other.push && pushAddress(other.push) === pushAddress(target)) {
          delete other.push
          changed = true
        }
      }
      const next: PushTarget = isExpoPush(target)
        ? { kind: 'expo', token: target.token, key: target.key }
        : { endpoint: target.endpoint, keys: { p256dh: target.keys.p256dh, auth: target.keys.auth } }
      if (!isDeepStrictEqual(device.push, next)) changed = true
      // Also when it says the same: a new object is how the pusher knows a later registration from an earlier one.
      device.push = next
    } else if (device.push) {
      delete device.push
      changed = true
    }
    if (changed) {
      this.saveOr(() => {
        for (const [d, push] of before) {
          if (push) d.push = push
          else delete d.push
        }
      })
      this.emit('changed')
    }
    return true
  }

  /** False for an unknown id. */
  setPushWhen(id: string, when: PushWhen): boolean {
    this.refresh()
    const device = this.devices.find((d) => d.id === id)
    if (!device) return false
    const { pushWhen } = device
    if (pushWhen !== when) {
      device.pushWhen = when
      this.saveOr(() => {
        if (pushWhen) device.pushWhen = pushWhen
        else delete device.pushWhen
      })
    }
    return true
  }

  pushWhen(id: string): PushWhen {
    this.refresh()
    return this.devices.find((d) => d.id === id)?.pushWhen ?? 'away'
  }

  pushTargets(): { id: string; push: PushTarget }[] {
    this.refresh()
    const out: { id: string; push: PushTarget }[] = []
    for (const d of this.devices) if (d.push) out.push({ id: d.id, push: d.push })
    return out
  }

  /** Revoke = delete the device (its push subscription goes with it); listeners drop its sessions and sockets. */
  revoke(id: string): boolean {
    this.refresh()
    const before = this.devices.length
    this.devices = this.devices.filter((d) => d.id !== id)
    if (this.devices.length === before) return false
    this.commit()
    this.emit('revoked', id)
    return true
  }

  /** Break-glass (`devices revoke-all`): nothing is kept. */
  revokeAll(): string[] {
    this.refresh()
    const ids = this.devices.map((d) => d.id)
    this.devices = []
    this.pending = null
    this.commit()
    for (const id of ids) this.emit('revoked', id)
    return ids
  }
}
