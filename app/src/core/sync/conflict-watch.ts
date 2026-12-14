import fs from 'node:fs'
import { join } from 'node:path'

/**
 * Layer 3 of "one poller per bot" (spec 2026-12-12 §8): the gateway log is read for the platform's conflict answer.
 * At the engine v0.23.6 Telegram's 409 (`terminated by other getUpdates request`) is logged by the adapter as
 * "[Telegram] Telegram polling conflict (n/5) …" in `<home>/logs/gateway.log` (no profile name in the line).
 */
export const CONFLICT_PATTERNS: Readonly<Record<string, RegExp>> = {
  telegram: /Telegram polling conflict|terminated by other getUpdates request/i
}

/** New conflict lines per platform in a chunk of log text. */
export function conflictsIn(text: string): string[] {
  const out = new Set<string>()
  for (const line of text.split('\n')) {
    for (const [platform, re] of Object.entries(CONFLICT_PATTERNS)) if (re.test(line)) out.add(platform)
  }
  return [...out]
}

/**
 * Follows the gateway log from its current end (a rotation or truncation starts over at 0) and calls `onConflict`
 * with each platform that logged a conflict since the last look. Reads at most 1 MB per look.
 */
export function watchGatewayLog(o: { home: string; onConflict: (platform: string) => void; intervalMs?: number }): { stop(): void; check(): void } {
  const file = join(o.home, 'logs', 'gateway.log')
  const size = (): number => {
    try {
      return fs.statSync(file).size
    } catch {
      return 0
    }
  }
  let offset = size()
  const check = (): void => {
    const now = size()
    if (now < offset) offset = 0
    if (now === offset) return
    const start = Math.max(offset, now - 1024 * 1024)
    let text = ''
    try {
      const fd = fs.openSync(file, 'r')
      try {
        const buf = Buffer.alloc(now - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        text = buf.toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return
    }
    offset = now
    for (const p of conflictsIn(text)) o.onConflict(p)
  }
  const timer = setInterval(check, o.intervalMs ?? 5000)
  timer.unref?.()
  return { stop: () => clearInterval(timer), check }
}

/**
 * What a conflict means here: a machine that does not own any bot of that platform runs a gateway pass (which
 * switches the stray platform off). A machine that owns one and still sees conflicts after a pass is up against a
 * poller that is not Nisso: the owner is told (once per platform until it clears).
 */
export function conflictPolicy(o: {
  ownsPlatform: (platform: string) => boolean
  pass: () => Promise<unknown>
  tellOwner: (platform: string) => void
  now?: () => number
  /** A conflict this long after a pass is "still going on". */
  graceMs?: number
}): (platform: string) => void {
  const now = o.now ?? Date.now
  const lastPass = new Map<string, number>()
  return (platform) => {
    const at = now()
    const prev = lastPass.get(platform)
    if (o.ownsPlatform(platform) && prev !== undefined && at - prev >= (o.graceMs ?? 60_000)) {
      o.tellOwner(platform)
      return
    }
    if (prev === undefined || at - prev >= (o.graceMs ?? 60_000)) lastPass.set(platform, at)
    void o.pass().catch(() => undefined)
  }
}
