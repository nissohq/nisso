// Who drives a bot's browser, and until when. The owner's own input takes it implicitly (back to the bot after 8 s without
// input); Take over takes it explicitly (back after 5 min idle, or 2 min after the app window closed).
import { HOLD_CLOSE_GRACE_MS, HOLD_EXPLICIT_IDLE_MS, HOLD_IMPLICIT_MS, type BrowserControl } from '../../shared/browser'

export interface HoldTimers {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
}

interface Hold {
  control: Exclude<BrowserControl, 'bot'>
  endsAt: number
  timer: unknown
}

/** A countdown moving less than this is not worth a push to the renderer. */
const NOTIFY_STEP_MS = 1_000

export class HoldClock {
  private readonly holds = new Map<string, Hold>()
  private windowGone = false

  constructor(
    private readonly onChange: (profile: string) => void,
    private readonly t: HoldTimers = { now: Date.now, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (x) => clearTimeout(x as NodeJS.Timeout) }
  ) {}

  control(profile: string): BrowserControl {
    return this.live(profile)?.control ?? 'bot'
  }

  endsAt(profile: string): number | undefined {
    return this.live(profile)?.endsAt
  }

  /** True while the owner drives: the relay refuses the bot's writes. Checked synchronously before every command. */
  isHeld(profile: string): boolean {
    return this.live(profile) !== undefined
  }

  /** The owner's own input in the view (not an echo of the bot's). */
  personInput(profile: string): void {
    const h = this.live(profile)
    if (h?.control === 'user-explicit') this.set(profile, 'user-explicit', this.explicitDeadline())
    else this.set(profile, 'user-implicit', this.t.now() + HOLD_IMPLICIT_MS)
  }

  /** Take over: until Hand back, 5 min idle, or 2 min after the window closed. */
  take(profile: string): void {
    // Pressed in the app, so its window is on screen, whatever the last hide/show event said.
    this.windowGone = false
    this.set(profile, 'user-explicit', this.explicitDeadline())
  }

  /** Hand back (or a timer): back to the bot. */
  release(profile: string): void {
    const h = this.holds.get(profile)
    if (!h) return
    this.t.clearTimer(h.timer)
    this.holds.delete(profile)
    this.onChange(profile)
  }

  /** The app window closed (hidden): explicit holds end 2 min later at the latest. */
  windowClosed(): void {
    this.windowGone = true
    for (const [profile, h] of this.holds) if (h.control === 'user-explicit') this.set(profile, 'user-explicit', Math.min(h.endsAt, this.explicitDeadline()))
  }

  /** The window is back: explicit holds get their idle time again. */
  windowShown(): void {
    if (!this.windowGone) return
    this.windowGone = false
    for (const [profile, h] of this.holds) if (h.control === 'user-explicit') this.set(profile, 'user-explicit', this.explicitDeadline())
  }

  dispose(): void {
    for (const h of this.holds.values()) this.t.clearTimer(h.timer)
    this.holds.clear()
  }

  private explicitDeadline(): number {
    return this.t.now() + (this.windowGone ? HOLD_CLOSE_GRACE_MS : HOLD_EXPLICIT_IDLE_MS)
  }

  /** The hold of a profile, unless its deadline already passed (a late timer never leaves a stale hold). */
  private live(profile: string): Hold | undefined {
    const h = this.holds.get(profile)
    if (h && h.endsAt <= this.t.now()) {
      this.release(profile)
      return undefined
    }
    return h
  }

  private set(profile: string, control: Hold['control'], endsAt: number): void {
    const old = this.holds.get(profile)
    if (old) this.t.clearTimer(old.timer)
    const timer = this.t.setTimer(() => {
      if (this.holds.get(profile)?.timer === timer) this.release(profile)
    }, Math.max(0, endsAt - this.t.now()))
    this.holds.set(profile, { control, endsAt, timer })
    if (!old || old.control !== control || Math.abs(old.endsAt - endsAt) >= NOTIFY_STEP_MS) this.onChange(profile)
  }
}
