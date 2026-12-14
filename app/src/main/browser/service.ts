// The Browser tab's main side in one place: the views (BrowserManager), who drives them (HoldClock), the relay
// the engine connects to, the "Take over" requests and the engine-side registration. Emits 'changed' with a BrowserState.
import { EventEmitter } from 'node:events'
import type { BrowserNavOp, BrowserRect, BrowserState, BrowserTabOp, TakeoverAnswer } from '../../shared/browser'
import type { HoldClock } from './hold'
import type { TakeoverService } from './takeover'
import type { BrowserRegistration } from './register'

/** The BrowserManager surface the service uses (a fake in tests). */
export interface Views {
  tabs(profile: string): BrowserState['tabs']
  cursor(profile: string): { x: number; y: number } | undefined
  frozenPicture(profile: string): string | undefined
  attach(profile: string, rect: BrowserRect | null): void
  freeze(profile: string, on: boolean): Promise<void>
  createTab(profile: string, url?: string, opts?: { background?: boolean }): Promise<string>
  closeTab(profile: string, id: string): void
  selectTab(profile: string, id: string): void
  navigate(profile: string, input: string): Promise<void>
  nav(profile: string, op: BrowserNavOp): void
  typeText(profile: string, text: string): void
  clearData(profile: string): Promise<void>
  /** The bot was deleted: tabs closed, partition wiped. */
  forget?(profile: string): Promise<void>
  setCursorShown?(profile: string, shown: boolean): void
}

export interface Registrar {
  /** What the engine's config says (our url stored + toolset on; a BROWSER_CDP_URL override). */
  read(profile: string): Promise<BrowserRegistration>
  set(profile: string, on: boolean): Promise<BrowserRegistration>
}

export interface BrowserServiceDeps {
  views: Views
  hold: HoldClock
  takeover: Pick<TakeoverService, 'pending' | 'answer' | 'get'> & Partial<Pick<TakeoverService, 'forget'>>
  /** null: this instance never touches the engine's config (dev without NISSO_BROWSER_REGISTER=1, tests). */
  registrar: Registrar | null
  /** The app's own memory of "Use the browser" per profile (userData). */
  stored: { get(profile: string): boolean; set(profile: string, on: boolean): void }
  /** Close the relay clients of a profile (turned off, data cleared). */
  disconnect(profile: string): void
  /** A new relay secret for the profile: every url handed out before stops working. */
  rotate?(profile: string): void
  /** Drop the profile's relay entry (secret, browser id, flag): the bot was deleted. */
  drop?(profile: string): void
  /** Every profile the relay has an entry for. */
  profiles?(): string[]
  log?(msg: string): void
  now?(): number
}

const REFRESH_MS = 30_000

export class BrowserService extends EventEmitter {
  private readonly overridden = new Map<string, 'env'>()
  /** When the engine's config was last read per profile: a tab mount or window focus within 30 s does not spawn the CLI again. */
  private readonly readAt = new Map<string, number>()
  /**
   * profile -> the id of the takeover the owner answered with Take over. Only Hand back of that same explicit hold answers
   * that same request `done`; a timeout, a newer request or the request's end forgets it.
   */
  private readonly checked = new Map<string, string>()

  constructor(private readonly d: BrowserServiceDeps) {
    super()
  }

  state(profile: string): BrowserState {
    const control = this.d.hold.control(profile)
    const takeover = this.d.takeover.pending(profile)
    const s: BrowserState = {
      profile,
      enabled: this.d.stored.get(profile),
      tabs: this.d.views.tabs(profile),
      control
    }
    const ov = this.overridden.get(profile)
    if (ov) s.overridden = ov
    const ends = this.d.hold.endsAt(profile)
    if (ends !== undefined) s.holdEndsAt = ends
    const cur = this.d.views.cursor(profile)
    if (cur && control === 'bot') s.botCursor = cur
    if (takeover) s.takeover = takeover
    const pic = this.d.views.frozenPicture(profile)
    if (pic) s.frozen = pic
    return s
  }

  /** Pushes the state of a profile (views, hold or takeover changed). */
  changed(profile: string): void {
    const c = this.checked.get(profile)
    if (c !== undefined && (this.d.hold.control(profile) !== 'user-explicit' || this.d.takeover.pending(profile)?.id !== c)) this.checked.delete(profile)
    this.d.views.setCursorShown?.(profile, this.d.hold.control(profile) === 'bot')
    this.emit('changed', this.state(profile))
  }

  /** Re-reads the engine's config in the background (first look at a profile); the stored flag follows it. */
  async refresh(profile: string): Promise<BrowserState> {
    const now = (this.d.now ?? Date.now)()
    const fresh = now - (this.readAt.get(profile) ?? -Infinity) < REFRESH_MS
    if (this.d.registrar && !fresh) {
      this.readAt.set(profile, now)
      try {
        const r = await this.d.registrar.read(profile)
        this.d.stored.set(profile, r.enabled)
        if (r.overridden) this.overridden.set(profile, r.overridden)
        else this.overridden.delete(profile)
      } catch {
        /* keep the stored flag */
      }
    }
    const s = this.state(profile)
    this.emit('changed', s)
    return s
  }

  async setEnabled(profile: string, on: boolean): Promise<BrowserState> {
    this.readAt.delete(profile)
    if (this.d.registrar) {
      const r = await this.d.registrar.set(profile, on)
      if (r.overridden) this.overridden.set(profile, r.overridden)
      else this.overridden.delete(profile)
      // With an override the toolset is on but the engine drives another browser: the tab still shows ours.
      this.d.stored.set(profile, on && (r.enabled || !!r.overridden))
    } else this.d.stored.set(profile, on)
    if (!on) {
      this.d.hold.release(profile)
      // The url the engine (or a latched harness daemon) still holds must stop working: a new secret, and the relay
      // refuses the profile while it is off.
      this.d.rotate?.(profile)
      this.d.disconnect(profile)
    }
    const s = this.state(profile)
    this.emit('changed', s)
    return s
  }

  attach(profile: string, rect: BrowserRect | null): void {
    this.d.views.attach(profile, rect)
  }

  async freeze(profile: string, on: boolean): Promise<void> {
    await this.d.views.freeze(profile, on)
  }

  /** The owner's own navigation is his input too: the bot pauses (implicit hold). */
  async navigate(profile: string, url: string): Promise<void> {
    this.d.hold.personInput(profile)
    await this.d.views.navigate(profile, url)
  }

  nav(profile: string, op: BrowserNavOp): void {
    this.d.hold.personInput(profile)
    this.d.views.nav(profile, op)
  }

  async tab(profile: string, op: BrowserTabOp): Promise<void> {
    if (op.op === 'new') {
      this.d.hold.personInput(profile)
      await this.d.views.createTab(profile)
    } else if (op.op === 'select') this.d.views.selectTab(profile, op.id)
    else if (op.op === 'close') {
      this.d.hold.personInput(profile)
      this.d.views.closeTab(profile, op.id)
    }
  }

  /** Take over (true) and Hand back (false). Hand back after Take over answers the pending takeover `done`. */
  async hold(profile: string, held: boolean): Promise<void> {
    if (held) {
      this.d.hold.take(profile)
      const pending = this.d.takeover.pending(profile)
      if (pending) this.checked.set(profile, pending.id)
      return
    }
    const answered = this.checked.get(profile)
    const explicit = this.d.hold.control(profile) === 'user-explicit'
    this.checked.delete(profile)
    this.d.hold.release(profile)
    const pending = this.d.takeover.pending(profile)
    if (pending && explicit && answered === pending.id) await this.d.takeover.answer(pending.id, 'done')
  }

  /** "Type a code…" is the owner's input too: it keeps his hold alive. */
  typeText(profile: string, text: string): void {
    this.d.hold.personInput(profile)
    this.d.views.typeText(profile, text)
  }

  async takeoverAnswer(id: string, answer: TakeoverAnswer): Promise<void> {
    const r = this.d.takeover.get(id)
    await this.d.takeover.answer(id, answer)
    if (r) {
      if (this.checked.get(r.profile) === id) this.checked.delete(r.profile)
      if (answer !== 'done') this.d.hold.release(r.profile)
    }
  }

  async clearData(profile: string): Promise<void> {
    this.d.hold.release(profile)
    this.d.rotate?.(profile)
    this.d.disconnect(profile)
    await this.d.views.clearData(profile)
    // The new secret goes to the engine while the switch is on.
    if (this.d.stored.get(profile)) await this.reRegister(profile)
    this.changed(profile)
  }

  /**
   * The relay could not get its port back and listens elsewhere: every old url (and the secret in it) may now reach
   * whoever holds the old port. Each profile gets a new secret, and each one that is on is registered again with the new url.
   */
  async relayMoved(): Promise<void> {
    for (const p of this.d.profiles?.() ?? []) {
      this.d.rotate?.(p)
      this.d.disconnect(p)
      if (this.d.stored.get(p)) await this.reRegister(p)
    }
  }

  /**
   * The bot was deleted: its views close, its partition is wiped (a new bot of the same name starts signed out), its
   * pending takeover ends, its relay entry and secret go, and the engine's browser.cdp_url is removed while the profile exists.
   */
  async forget(profile: string): Promise<void> {
    this.d.hold.release(profile)
    this.checked.delete(profile)
    this.d.rotate?.(profile)
    this.d.disconnect(profile)
    this.d.takeover.forget?.(profile)
    if (this.d.registrar && this.d.stored.get(profile)) await this.d.registrar.set(profile, false).catch(() => undefined)
    await (this.d.views.forget ?? this.d.views.clearData).call(this.d.views, profile)
    this.overridden.delete(profile)
    this.d.drop?.(profile)
    this.changed(profile)
  }

  private async reRegister(profile: string): Promise<void> {
    if (!this.d.registrar) return
    try {
      await this.d.registrar.set(profile, true)
    } catch (e) {
      this.d.log?.(`Browser: re-registering ${profile} failed: ${e instanceof Error ? e.message : 'unknown error'}`)
    }
  }
}
