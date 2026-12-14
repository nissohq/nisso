import fs from 'node:fs'
import { dirname } from 'node:path'

/**
 * The VPS's auth audit log (spec https pairing §6.9, D23): `<brainData>/auth-log.jsonl`, append only, rotated at
 * 5 MB (one old file kept, entries older than 90 days dropped on rotate). Never a token, nonce, signature or code:
 * only the whitelisted fields below are ever written.
 */
export const AUTH_LOG_FILE = 'auth-log.jsonl'
export const AUTH_LOG_MAX_BYTES = 5 * 1024 * 1024
export const AUTH_LOG_DAYS = 90
const DAY = 24 * 60 * 60 * 1000

export type AuthEvent =
  | 'pair'
  | 'pair.fail'
  | 'session'
  | 'session.fail'
  | 'revoke'
  | 'ratelimit'
  | 'cert.renewed'
  | 'cert.failing'
  | 'edge.down'

export const AUTH_EVENTS: readonly AuthEvent[] = ['pair', 'pair.fail', 'session', 'session.fail', 'revoke', 'ratelimit', 'cert.renewed', 'cert.failing', 'edge.down']

export interface AuthLogEntry {
  at: number
  event: AuthEvent
  deviceId?: string
  name?: string
  kind?: string
  ip?: string
  reason?: string
  /** pair.fail: the code's failure count; session.fail: failures in the minute. */
  count?: number
}

export interface AuthLog {
  append(e: Omit<AuthLogEntry, 'at'>): void
  /** Newest first. */
  read(limit: number): AuthLogEntry[]
}

const IP = /^[0-9a-fA-F:.]{2,45}$/
const ID = /^[0-9a-f]{16}$/
const REASON = /^[a-z0-9._ -]{1,40}$/i
const KIND = /^(mac|phone|view|account)$/

/** Only known fields, each checked: free text never reaches the file (a code or token cannot slip in by mistake). */
export function cleanEntry(e: Omit<AuthLogEntry, 'at'>, at: number): AuthLogEntry | null {
  if (!AUTH_EVENTS.includes(e.event)) return null
  const out: AuthLogEntry = { at, event: e.event }
  if (typeof e.deviceId === 'string' && ID.test(e.deviceId)) out.deviceId = e.deviceId
  if (typeof e.name === 'string' && e.name) out.name = e.name.replace(/[\u0000-\u001f]/g, ' ').slice(0, 60)
  if (typeof e.kind === 'string' && KIND.test(e.kind)) out.kind = e.kind
  if (typeof e.ip === 'string' && IP.test(e.ip)) out.ip = e.ip
  if (typeof e.reason === 'string' && REASON.test(e.reason)) out.reason = e.reason
  if (typeof e.count === 'number' && Number.isInteger(e.count) && e.count >= 0) out.count = e.count
  return out
}

function parse(text: string): AuthLogEntry[] {
  const out: AuthLogEntry[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const e = JSON.parse(line) as AuthLogEntry
      if (typeof e.at === 'number' && AUTH_EVENTS.includes(e.event)) out.push(e)
    } catch {
      /* a torn line is skipped */
    }
  }
  return out
}

const readAll = (file: string): AuthLogEntry[] => {
  try {
    return parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}

export function authLog(file: string, now: () => number = Date.now, maxBytes = AUTH_LOG_MAX_BYTES): AuthLog {
  const old = `${file}.1`
  const rotate = (t: number): void => {
    let size = 0
    try {
      size = fs.statSync(file).size
    } catch {
      return
    }
    if (size < maxBytes) return
    const kept = readAll(file).filter((e) => t - e.at <= AUTH_LOG_DAYS * DAY)
    const tmp = `${old}.${process.pid}.tmp`
    fs.writeFileSync(tmp, kept.map((e) => JSON.stringify(e)).join('\n') + (kept.length ? '\n' : ''), { mode: 0o600 })
    fs.renameSync(tmp, old)
    fs.writeFileSync(file, '', { mode: 0o600 })
  }
  return {
    append(e) {
      const t = now()
      const entry = cleanEntry(e, t)
      if (!entry) return
      try {
        fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
        rotate(t)
        fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
      } catch (err) {
        console.error('[auth] audit log write failed:', err instanceof Error ? err.message : err)
      }
    },
    read(limit) {
      const all = [...readAll(old), ...readAll(file)]
      return all.reverse().slice(0, Math.max(0, limit))
    }
  }
}
