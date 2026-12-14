import type { EventEmitter } from 'node:events'
import type { ChatEvent } from '../../shared/chat'

/**
 * Who is behind an app tool call. The MCP url only names the bot; a cron run, a kanban worker, a messaging gateway or a
 * bot elsewhere would carry the same url. So a tool for the owner alone also needs a call that the app sees running in
 * a conversation of that bot whose last message was sent from this Mac's window. Everything else is refused.
 */
export interface OwnerTurnChat extends Pick<EventEmitter, 'on'> {
  profileOf(storedId: string): string | undefined
}

/** The call over HTTP may overtake the same call's event on the chat socket. */
const WAIT_MS = 3000
const POLL_MS = 50
/** An old message does not make today's background turn the owner's. */
const DESK_MS = 2 * 3600_000
/** A call whose end was never seen (a dropped socket) stops counting. */
const CALL_MAX_MS = 60_000
const SCREEN_MAX_MS = 10 * 60_000
/** A click made by a bot may arrive just after its tool call ended. */
const SCREEN_TAIL_MS = 3000

interface Call {
  storedId: string
  tool: string
  at: number
  claimed: boolean
}

/** `mcp__<server>__vps_status` -> vps_status; a deferred tool runs through `tool_call`, which names it. */
function toolName(p: Record<string, unknown>): string {
  const args = p.args && typeof p.args === 'object' ? (p.args as Record<string, unknown>) : {}
  const raw = p.name === 'tool_call' && typeof args.name === 'string' ? args.name : p.name
  return typeof raw === 'string' ? raw : ''
}
const isTool = (raw: string, tool: string): boolean => raw === tool || (raw.endsWith(tool) && /[_.:-]/.test(raw[raw.length - tool.length - 1]))

export class OwnerTurns {
  /** Conversations whose last message came from this Mac's window. */
  private readonly desk = new Map<string, number>()
  private readonly calls = new Map<string, Call>()
  private readonly screen = new Map<string, { storedId: string; at: number }>()
  private screenEnded = -Infinity
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(
    private readonly chat: OwnerTurnChat,
    o: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}
  ) {
    this.now = o.now ?? Date.now
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    chat.on('event', (e: ChatEvent) => this.onEvent(e))
  }

  /** A message is being sent into the conversation: from this Mac's window, or from anywhere else (the phone). */
  said(storedId: unknown, from: 'desk' | 'elsewhere'): void {
    const id = String(storedId ?? '')
    if (from === 'desk') this.desk.set(id, this.now())
    else this.desk.delete(id)
  }

  /** The conversation this call of `tool` by `profile` belongs to, or null. Each call in a conversation counts once. */
  async claim(profile: string, tool: string): Promise<string | null> {
    for (let waited = 0; ; waited += POLL_MS) {
      for (const c of this.calls.values()) {
        if (c.claimed || !isTool(c.tool, tool) || this.now() - c.at > CALL_MAX_MS) continue
        if (this.now() - (this.desk.get(c.storedId) ?? -Infinity) > DESK_MS || this.chat.profileOf(c.storedId) !== profile) continue
        c.claimed = true
        return c.storedId
      }
      if (waited >= WAIT_MS) return null
      await this.sleep(POLL_MS)
    }
  }

  /** A bot works the Mac's screen right now: a press in the window may be the bot's. */
  screenInUse(): boolean {
    const now = this.now()
    for (const [id, s] of this.screen) if (now - s.at > SCREEN_MAX_MS) this.screen.delete(id)
    return this.screen.size > 0 || now - this.screenEnded < SCREEN_TAIL_MS
  }

  private onEvent(e: ChatEvent): void {
    const p = (e.payload ?? {}) as Record<string, unknown>
    const key = `${e.storedId}\u0000${String(p.tool_id)}`
    if (e.type === 'tool.start' && p.tool_id !== undefined) {
      const raw = toolName(p)
      if (isTool(raw, 'computer_use')) this.screen.set(key, { storedId: e.storedId, at: this.now() })
      else if (/(^|[_.:-])vps_[a-z_]+$/.test(raw)) this.calls.set(key, { storedId: e.storedId, tool: raw, at: this.now(), claimed: false })
    } else if (e.type === 'tool.complete' && p.tool_id !== undefined) {
      this.calls.delete(key)
      if (this.screen.delete(key)) this.screenEnded = this.now()
    } else if (e.type === 'message.complete') {
      for (const [k, c] of this.calls) if (c.storedId === e.storedId) this.calls.delete(k)
      for (const [k, s] of this.screen) if (s.storedId === e.storedId && this.screen.delete(k)) this.screenEnded = this.now()
    }
  }
}
