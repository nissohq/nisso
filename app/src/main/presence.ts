import type { PresenceInfo } from '../shared/ipc'
import type { StateFile } from './state-file'

export const AWAY_S = 3 * 3600

const localDay = (s: number): string => {
  const d = new Date(s * 1000)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** When the owner last had the window in front of him (focus/blur, plus sleep/lock), persisted so a restart keeps it. */
export class Presence {
  private lastSeen: number | null
  private info: PresenceInfo | null = null
  /** The newest return of today the brief has not shown yet: it survives blur/refocus until ack(at). */
  private lastReturn: PresenceInfo | null = null

  constructor(private readonly file: StateFile, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {
    const raw = file.read<{ lastSeen?: unknown } | null>(null)
    this.lastSeen = raw && typeof raw.lastSeen === 'number' && Number.isFinite(raw.lastSeen) ? raw.lastSeen : null
  }

  seen(): void {
    this.lastSeen = this.now()
    this.file.write({ lastSeen: this.lastSeen })
  }

  focus(): PresenceInfo {
    const now = this.now()
    const since = this.lastSeen
    const returned = since === null || now - since >= AWAY_S || localDay(since) !== localDay(now)
    this.seen()
    this.info = { at: now, returned, since }
    if (returned) this.lastReturn = this.info
    return this.info
  }

  /** The pending return (today's) if the brief has not shown it yet, otherwise the latest focus. */
  current(): PresenceInfo | null {
    if (this.lastReturn && localDay(this.lastReturn.at) !== localDay(this.now())) this.lastReturn = null
    return this.lastReturn ?? this.info
  }

  /** The brief showed the return with this `at`. */
  ack(at: number): void {
    if (this.lastReturn?.at === at) this.lastReturn = null
  }
}
