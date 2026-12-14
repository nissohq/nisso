import type { ServerRequest } from '../../shared/chat'
import type { ScreenHoldInfo } from '../../shared/screen'
import { HoldClock, type HoldTimers } from '../browser/hold'

/** A gateway `approval` that belongs to the engine's `computer_use` tool (scope `cua:<action>:<mode>`; its card text names the tool). */
export function isComputerUseApproval(req: ServerRequest): boolean {
  if (req.method !== 'approval') return false
  const p = req.params ?? {}
  if (p.tool_name === 'computer_use') return true
  if (typeof p.command === 'string' && /^computer_use\b/.test(p.command)) return true
  return typeof p.description === 'string' && /^Allow computer_use to perform\b/.test(p.description)
}

/**
 * Take over on the local Mac. The engine's real fence (`bots/desktop/lease.py`) needs a running Bot Desktop to mint a viewer
 * id (`display.observe` refuses on macOS), so while the owner holds, the app stops the turn (the tab does that) and
 * answers every `computer_use` approval of that profile with a refusal. Memory only: a restart lets go.
 * Same rules as the browser's explicit hold (HoldClock): back to the bot after 5 min without the owner's activity on the Mac
 * (`activity()`), or 2 min after the app window was closed. Every change is pushed (the chat shows a banner).
 */
export class ScreenHold {
  private readonly clock: HoldClock
  private readonly profiles = new Set<string>()
  private readonly refused = new Map<string, number>()

  constructor(
    private readonly onChange: (profile: string) => void = () => undefined,
    timers?: HoldTimers
  ) {
    this.clock = new HoldClock((p) => {
      if (this.profiles.has(p) && !this.clock.isHeld(p)) {
        this.profiles.delete(p)
        this.refused.delete(p)
      }
      this.onChange(p)
    }, timers)
  }

  set(profile: string, held: boolean): void {
    if (held) {
      this.profiles.add(profile)
      this.clock.take(profile)
    } else this.clock.release(profile)
  }

  isHeld(profile: string | undefined): boolean {
    return profile !== undefined && this.profiles.has(profile) && this.clock.isHeld(profile)
  }

  /** The owner used the Mac (keyboard or mouse): every hold gets its idle time again. */
  activity(): void {
    for (const p of [...this.profiles]) if (this.clock.isHeld(p)) this.clock.personInput(p)
  }

  /** A computer_use approval was refused because of the hold (the banner counts them). */
  noteRefused(profile: string): void {
    if (!this.isHeld(profile)) return
    this.refused.set(profile, (this.refused.get(profile) ?? 0) + 1)
    this.onChange(profile)
  }

  any(): boolean {
    return [...this.profiles].some((p) => this.clock.isHeld(p))
  }

  windowClosed(): void {
    this.clock.windowClosed()
  }

  windowShown(): void {
    this.clock.windowShown()
  }

  /** Held profiles: when the hold ends at the latest, and how many approvals it refused. */
  state(): Record<string, ScreenHoldInfo> {
    const out: Record<string, ScreenHoldInfo> = {}
    for (const p of [...this.profiles]) {
      const endsAt = this.clock.endsAt(p)
      if (endsAt !== undefined) out[p] = { endsAt, refused: this.refused.get(p) ?? 0 }
    }
    return out
  }

  dispose(): void {
    this.clock.dispose()
  }
}

interface ChatLike {
  on(event: 'request', cb: (storedId: string, req: ServerRequest) => void): unknown
  respond(requestId: string, result: object): void
  profileOf(storedId: string): string | undefined
}

/** Auto-refuses the held profile's computer_use approvals (the chat card and the tab never see them pending for long). */
export function watchApprovals(chat: ChatLike, hold: ScreenHold): void {
  chat.on('request', (storedId, req) => {
    if (!isComputerUseApproval(req) || !hold.isHeld(chat.profileOf(storedId))) return
    try {
      chat.respond(req.id, { choice: 'deny' })
      hold.noteRefused(chat.profileOf(storedId)!)
    } catch {
      /* already answered or the socket is gone */
    }
  })
}
