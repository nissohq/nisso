import type { VpsUpdateStatus } from '../../shared/homebase'
import type { MachineState } from '../../shared/machines-inbox'

/** After a failure: soon, then ever more rarely. */
const AGAIN_MS = [5 * 60_000, 30 * 60_000, 6 * 3_600_000]
/** From this many failures in a row on, the owner is told. */
const TELL_AFTER = 3

export interface AutoUpdateDeps {
  /** Which server parts this app carries; null: none pinned (a development build). */
  pins(): string | null
  /** Which ones this Mac last put on that VPS; null: not known. */
  installed(vps: string): string | null
  /** Nothing else of the VPS is under way, and the owner is not using it now. */
  free(): boolean
  /** Puts them there; `idle` is asked once more right before the services stop. */
  update(idle: () => Promise<boolean>): Promise<void>
  /** Asked now, not the last answer. */
  busy(): Promise<boolean | null>
  tell(failed: boolean): void
  onChange?(s: VpsUpdateStatus): void
  now?: () => number
  log?(line: string): void
}

/** The bots there got to work while the parts went over: not a failure, it is tried again at the next look. */
export class NotIdle extends Error {}

/** One update for every machine: after this Mac's own, the VPS gets the same parts by itself once no bot works there. */
export class AutoUpdate {
  private running = false
  private fails = 0
  private notBefore = 0
  private seen: { id: string; state: MachineState | null } | null = null

  constructor(private readonly d: AutoUpdateDeps) {}

  status(): VpsUpdateStatus {
    if (this.running) return 'updating'
    if (!this.seen || !this.due(this.seen.id)) return 'current'
    // An older server does not say whether a bot works there: the owner chooses the moment.
    if (!this.seen.state) return 'manual'
    return this.fails ? 'failed' : 'waiting'
  }

  private due(id: string): boolean {
    const pins = this.d.pins()
    return pins !== null && this.d.installed(id) !== pins
  }

  /** At every answer of the VPS. */
  async look(id: string, state: MachineState | null): Promise<void> {
    const before = this.status()
    if (this.seen && this.seen.id !== id) this.fails = this.notBefore = 0
    this.seen = { id, state }
    if (this.running) return
    const now = (this.d.now ?? Date.now)()
    if (!this.due(id)) {
      if (this.fails) this.d.tell(false)
      this.fails = this.notBefore = 0
    } else if (state && state.busy === false && now >= this.notBefore && this.d.free()) return this.run()
    if (this.status() !== before) this.d.onChange?.(this.status())
  }

  private async run(): Promise<void> {
    this.running = true
    this.d.onChange?.('updating')
    this.d.log?.('the VPS is updated')
    try {
      await this.d.update(async () => (await this.d.busy().catch(() => null)) === false && this.d.free())
      this.fails = this.notBefore = 0
      this.d.tell(false)
      this.d.log?.('the VPS is up to date')
    } catch (e) {
      if (e instanceof NotIdle) this.d.log?.('the VPS got to work: later')
      else {
        this.notBefore = (this.d.now ?? Date.now)() + AGAIN_MS[Math.min(this.fails, AGAIN_MS.length - 1)]
        if (++this.fails >= TELL_AFTER) this.d.tell(true)
        this.d.log?.(`the VPS could not be updated: ${e instanceof Error ? e.message : String(e)}`)
      }
    } finally {
      this.running = false
      this.d.onChange?.(this.status())
    }
  }
}
