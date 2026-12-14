import { isIP } from 'node:net'

/**
 * Rate limits on the public listener (spec https pairing §6.8, D22). Only FAILURES are counted, per source: the client
 * IP the edge sets, whole for IPv4 and per /64 for IPv6 (one customer has at least a /64). There is no limit over all
 * sources: it would let one stranger lock every device out. Fixed windows in memory, capped (the oldest dropped).
 */
export type LimitRule =
  /** Wrong pairing codes, per source. The window is a code's lifetime. */
  | 'pair'
  /** Refused sign-ins, per source. */
  | 'session'
  /** Bad signatures for one known device, per device and source: knowing a device's id does not lock it out elsewhere. */
  | 'device'

interface Window {
  start: number
  count: number
}

const MIN = 60_000
export const RULES: Record<LimitRule, { max: number; window: number }> = {
  pair: { max: 5, window: 5 * MIN },
  session: { max: 10, window: MIN },
  device: { max: 10, window: MIN }
}
export const FAIL_LIMIT = 30
export const FAIL_WINDOW_MS = 10 * MIN
export const BLOCK_MS = 10 * MIN
const MAX_KEYS = 30_000

/** What one source is counted as: an IPv4 address, or the /64 of an IPv6 one (an IPv4-mapped one is its IPv4). */
export function ipKey(ip: string): string {
  if (isIP(ip) !== 6) return ip
  // The URL parser gives the canonical hex form (no dotted tail, no leading zeros).
  const [head, tail] = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1).split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const g = [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t]
  if (g.slice(0, 5).every((x) => x === '0') && g[5] === 'ffff') {
    const n = (parseInt(g[6], 16) << 16) | parseInt(g[7], 16)
    return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.')
  }
  return `${g.slice(0, 4).join(':')}::/64`
}

export class RateLimiter {
  private readonly windows = new Map<string, Window>()
  private readonly blocks = new Map<string, number>()
  private lastSweep = 0

  constructor(private readonly now: () => number = Date.now) {}

  /** Seconds until `key` may try `rule` again, or 0. Does not count. */
  over(rule: LimitRule, key: string): number {
    const w = this.windows.get(`${rule}:${key}`)
    const t = this.now()
    const r = RULES[rule]
    return w && t - w.start < r.window && w.count >= r.max ? Math.max(1, Math.ceil((w.start + r.window - t) / 1000)) : 0
  }

  /** Counts one failure of `rule` from `key`. */
  fail(rule: LimitRule, key: string): void {
    this.count(`${rule}:${key}`, RULES[rule].window)
  }

  /** Seconds left of a block on `ip`'s source (after too many 401s), or 0. */
  blocked(ip: string): number {
    const key = ipKey(ip)
    const until = this.blocks.get(key)
    if (!until) return 0
    const t = this.now()
    if (until <= t) {
      this.blocks.delete(key)
      return 0
    }
    return Math.ceil((until - t) / 1000)
  }

  /** One 401 answer to `ip`; true when this one started a block (30 in 10 minutes, then 10 minutes of 429). */
  failed(ip: string): boolean {
    const key = ipKey(ip)
    if (this.count(`fail:${key}`, FAIL_WINDOW_MS) < FAIL_LIMIT || this.blocks.has(key)) return false
    this.blocks.set(key, this.now() + BLOCK_MS)
    this.windows.delete(`fail:${key}`)
    this.cap(this.blocks)
    return true
  }

  /** Tracked keys (tests). */
  size(): number {
    return this.windows.size + this.blocks.size
  }

  private count(key: string, windowMs: number): number {
    const t = this.now()
    this.maybeSweep(t)
    let w = this.windows.get(key)
    if (!w || t - w.start >= windowMs) {
      this.windows.delete(key)
      w = { start: t, count: 0 }
      this.windows.set(key, w)
      this.cap(this.windows)
    }
    return ++w.count
  }

  private cap<V>(m: Map<string, V>): void {
    while (m.size > MAX_KEYS) m.delete(m.keys().next().value as string)
  }

  private maybeSweep(t: number): void {
    if (t - this.lastSweep < MIN) return
    this.lastSweep = t
    for (const [k, w] of this.windows) {
      const rule = k.slice(0, k.indexOf(':'))
      if (t - w.start >= (rule === 'fail' ? FAIL_WINDOW_MS : RULES[rule as LimitRule].window)) this.windows.delete(k)
    }
    for (const [k, until] of this.blocks) if (until <= t) this.blocks.delete(k)
  }
}
