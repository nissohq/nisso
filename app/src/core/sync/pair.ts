import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import type { SecretBox } from '../host'
import { SYNC_DIR } from './hub-store'

/**
 * Pairing for the sync (spec 2026-12-12 §6.2), made once when a VPS is added: a sync token (every request carries it,
 * besides the Tailscale owner header) and a 32-byte sync key (seals secret values before they leave a machine). Neither
 * is ever in argv, a log or a plain file: the Mac keeps both sealed with safeStorage (`pair.bin`), the VPS keeps the
 * token's sha256 and the key sealed with its SecretBox (`pair.json`, 0600).
 */
export const CLIENT_PAIR_FILE = 'pair.bin'
export const HUB_PAIR_FILE = 'pair.json'

export interface ClientPair {
  token: string
  /** base64 of 32 bytes. */
  key: string
  /** The VPS's https origin (its tailnet name, or its public address, spec https pairing §8.1). */
  hubUrl: string
  hubId: string
  /** Spec https pairing §6.2: this Mac's device id on the VPS and its Ed25519 key (base64 PKCS#8), sealed with the rest. */
  deviceId?: string
  deviceKey?: string
  /** base64 SPKI SHA-256 of the VPS's self-signed certificate (D17); absent with a public certificate. */
  pin?: string
}

export interface PairSecrets {
  token: string
  key: string
}

export function newPairSecrets(): PairSecrets {
  return { token: randomBytes(32).toString('hex'), key: randomBytes(32).toString('base64') }
}

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

function writePrivate(file: string, data: string | Buffer): void {
  fs.mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, data, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// ---- the Mac (client) side ----

export function writeClientPair(dataDir: string, box: SecretBox, p: ClientPair): void {
  writePrivate(join(dataDir, SYNC_DIR, CLIENT_PAIR_FILE), box.seal(JSON.stringify(p)))
}

/** The pairing, or null when there is none or it cannot be opened (another user's Keychain, a damaged file). */
export function readClientPair(dataDir: string, box: SecretBox): ClientPair | null {
  try {
    const p = JSON.parse(box.open(fs.readFileSync(join(dataDir, SYNC_DIR, CLIENT_PAIR_FILE)))) as Partial<ClientPair>
    if (typeof p.token !== 'string' || typeof p.key !== 'string' || typeof p.hubUrl !== 'string' || typeof p.hubId !== 'string') return null
    const out: ClientPair = { token: p.token, key: p.key, hubUrl: p.hubUrl, hubId: p.hubId }
    if (typeof p.deviceId === 'string' && typeof p.deviceKey === 'string') {
      out.deviceId = p.deviceId
      out.deviceKey = p.deviceKey
    }
    if (typeof p.pin === 'string') out.pin = p.pin
    return out
  } catch {
    return null
  }
}

// ---- the VPS (hub) side ----

interface HubPairFile {
  macId: string
  tokenSha256: string
  /** base64 of the SecretBox-sealed key. */
  key: string
}

/** `brain-cli sync pair` (stdin JSON): replaces any earlier pairing (a re-added VPS). */
export function writeHubPair(dataDir: string, box: SecretBox, o: { macId: string } & PairSecrets): void {
  if (!/^[0-9a-f]{64}$/.test(o.token) || Buffer.from(o.key, 'base64').length !== 32 || !o.macId) throw new Error('sync pair: bad input')
  const f: HubPairFile = { macId: o.macId, tokenSha256: sha(o.token), key: box.seal(o.key).toString('base64') }
  writePrivate(join(dataDir, SYNC_DIR, HUB_PAIR_FILE), JSON.stringify(f))
}

function readHubPair(dataDir: string): HubPairFile | null {
  try {
    const f = JSON.parse(fs.readFileSync(join(dataDir, SYNC_DIR, HUB_PAIR_FILE), 'utf8')) as Partial<HubPairFile>
    if (typeof f.macId !== 'string' || typeof f.tokenSha256 !== 'string' || typeof f.key !== 'string') return null
    return { macId: f.macId, tokenSha256: f.tokenSha256, key: f.key }
  } catch {
    return null
  }
}

/** The paired Mac's id when `token` is its sync token (constant time), else null. Read per request. */
export function hubCheckToken(dataDir: string, token: string): string | null {
  const f = readHubPair(dataDir)
  if (!f || !token) return null
  const a = Buffer.from(sha(token), 'hex')
  const b = Buffer.from(f.tokenSha256, 'hex')
  return a.length === b.length && timingSafeEqual(a, b) ? f.macId : null
}

/** The sync key on the hub (for phase 2's sealed secrets), or null. */
export function hubKey(dataDir: string, box: SecretBox): Buffer | null {
  const f = readHubPair(dataDir)
  if (!f) return null
  try {
    return Buffer.from(box.open(Buffer.from(f.key, 'base64')), 'base64')
  } catch {
    return null
  }
}

export const hubPaired = (dataDir: string): boolean => readHubPair(dataDir) !== null

/** The paired Mac's machine id on the hub, or null. */
export const hubMacId = (dataDir: string): string | null => readHubPair(dataDir)?.macId ?? null
