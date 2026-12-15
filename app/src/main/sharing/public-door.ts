import { encodeError } from '../../shared/i18n/errors'
import type { DoorView, SharingOverview } from '../../shared/sharing-host'
import { FunnelError, type Funnel, type FunnelPort } from '../mobile/funnel'
import type { TailscaleState } from '../mobile/tailscale'
import type { GuestServer } from './guest-server'
import type { GuestBook } from './guests'
import { isElsewhere } from './host'
import type { Published, PublishedStore } from './published'
import type { reachable } from './reach'

// The door through which guests come in from the internet. It is open only while somebody may have to come in by it, or
// an invite to it is being prepared; and it counts as open only once it was reached from outside. It goes its own way
// beside the door on the tailnet: what is wrong with one does not touch the other.

const LOOK_MS = 60_000
/** Between two tries to reach it: in the first minute, and then. */
const TRY_MS = 5_000
const TRY_LATER_MS = 15_000
const GIVE_UP_MS = 15 * 60_000
/** How often it is looked at whether the owner has allowed Funnel meanwhile, while they wait for that. */
const ALLOWED_MS = 5_000

export interface PublicDoorDeps {
  /** The second listener's. */
  port: number
  funnel: Pick<Funnel, 'allowed' | 'choose' | 'publish' | 'serves' | 'takeBack'>
  status(): Promise<TailscaleState>
  reach: typeof reachable
  published: Pick<PublishedStore, 'load' | 'save'>
  book: Pick<GuestBook, 'publicUntil' | 'hasPublic'>
  changed(): void
  /** Nobody is in by it any more. */
  closed?(): void
  now?: () => number
}

const log = (e: unknown): void => console.error('Sharing, the public door:', e instanceof Error ? e.message : e)

export class PublicDoor {
  private state: DoorView['state'] = 'closed'
  private problem: DoorView['problem'] = null
  private address: string | null = null
  /** This Mac's name in that address, and the port there. */
  private name: string | null = null
  private funnelPort: FunnelPort | null = null
  private server: GuestServer | null = null
  /** The one that listens for this door. */
  private listening: GuestServer | null = null
  /** Sharing is on, so it may be open. */
  private allowed = false
  private others: Published[] = []
  private notTakenBack = false
  private queue: Promise<void> = Promise.resolve()
  private queued = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  /** The tries to reach it that are going on. */
  private trying: AbortController | null = null
  /** The invites that wait for it. */
  private readonly waiting = new Set<{ open(address: string): void; cancel(): void }>()

  constructor(private readonly d: PublicDoorDeps) {}

  // ---- what the host says

  /** Sharing is on, and this is its server now; null when that could not be started. */
  up(server: GuestServer | null): void {
    const isNew = !this.allowed || this.server !== server
    this.allowed = true
    this.server = server
    if (isNew) void this.sync()
    else this.look()
  }

  /** Sharing goes off, or the app quits. Never fails. */
  down(): Promise<void> {
    this.allowed = false
    this.cancel()
    return this.sync()
  }

  /** The guests changed: does it have to be open? */
  look(): void {
    if (this.allowed && this.wanted() !== (this.state !== 'closed')) void this.sync()
    else this.plan()
  }

  /** The Mac woke up. */
  wake(): void {
    if (this.allowed && this.state !== 'closed') void this.sync()
  }

  /** Whether something is to be put away before the app quits. */
  isUp(): boolean {
    return this.state !== 'closed' || this.listening !== null || this.queued > 0
  }

  // ---- for the screens

  view(): DoorView {
    return { state: this.state, address: this.state === 'open' ? this.address : null, problem: this.problem }
  }

  /** What guests sign for: also while it cannot be told whether it is open. */
  origin(): string | null {
    return this.address
  }

  /** What is on the internet, or under another account, and should not be. */
  left(): SharingOverview['problem'] {
    if (this.notTakenBack) return { code: 'unpublish', text: encodeError('sharing.unpublish') }
    const p = this.others.find((x) => !x.hidden)
    return p ? { code: 'otherAccount', text: encodeError('sharing.otherAccount', { name: p.loginName ?? p.dnsName ?? '' }) } : null
  }

  /** Puts the notice of another account away. */
  putAway(): Promise<void> {
    return this.inTurn(async () => {
      const known = (p: Published): boolean => this.others.some((x) => x.dnsName === p.dnsName && x.loginName === p.loginName)
      const all = this.remembered()
      if (!all.some(known)) return
      this.d.published.save(all.map((p) => (known(p) ? { ...p, hidden: true } : p)))
      this.others = this.others.map((p) => ({ ...p, hidden: true }))
    })
  }

  /** Opens it, and gives what `make` makes of its address once it was reached. It waits as long as that takes; null when it was cancelled. */
  prepare<T>(make: (address: string) => T): Promise<T | null> {
    return new Promise<T | null>((resolve, reject) => {
      const one = {
        // Within the same moment: what `make` stores keeps it open from then on.
        open: (address: string) => {
          try {
            resolve(make(address))
          } catch (e) {
            reject(e)
          }
          this.waiting.delete(one)
        },
        cancel: () => {
          this.waiting.delete(one)
          resolve(null)
        }
      }
      this.waiting.add(one)
      if (this.state === 'open' && this.address) return one.open(this.address)
      if (this.state === 'failed') this.problem = null
      void this.sync()
    })
  }

  cancel(): void {
    if (this.waiting.size === 0) return
    for (const w of [...this.waiting]) w.cancel()
    this.look()
  }

  /** The owner asks for it. */
  retry(): void {
    if (this.state !== 'failed') return
    this.problem = null
    void this.sync()
  }

  // ---- making it as it should be, one thing at a time

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  /** When that cannot be told it stays as it is: the gate lets nobody in then. */
  private wanted(): boolean {
    if (!this.allowed) return false
    if (this.waiting.size > 0) return true
    try {
      return this.d.book.publicUntil() !== null
    } catch {
      return this.state !== 'closed'
    }
  }

  private inTurn(task: () => Promise<void>): Promise<void> {
    this.queued++
    this.queue = this.queue.then(task).catch(log).finally(() => { this.queued-- })
    return this.queue
  }

  private sync(): Promise<void> {
    return this.inTurn(async () => {
      if (this.wanted()) await this.open()
      else await this.close()
      this.plan()
      this.d.changed()
    })
  }

  /** The next look: each minute, and when the last of those ends for whom it is open. */
  private plan(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.state === 'closed' && !this.notTakenBack) return
    let ms = this.problem?.code === 'notAllowed' && this.waiting.size > 0 ? ALLOWED_MS : LOOK_MS
    try {
      const until = this.waiting.size > 0 ? null : this.d.book.publicUntil()
      if (until !== null) ms = Math.min(ms, Math.max(0, until - this.now()))
    } catch {
      // at the next look
    }
    this.timer = setTimeout(() => void this.sync(), ms)
    this.timer.unref?.()
  }

  private async open(): Promise<void> {
    if (this.state === 'closed' || (this.state === 'failed' && !this.problem)) {
      this.state = 'opening'
      this.problem = null
      this.d.changed()
    }
    try {
      const state = await this.d.status()
      if (!state.installed) throw new FunnelError('noTailscale')
      if (!state.running || !state.dnsName) throw new FunnelError('tailscaleOff')
      // The CLI waits for a while before it says so again.
      if (this.problem?.code === 'notAllowed' && !(await this.d.funnel.allowed())) return
      await this.listen()
      const { address, funnelPort } = this
      if (address && funnelPort && this.name === state.dnsName && (await this.d.funnel.serves(funnelPort, this.d.port))) {
        this.lookForOthers(state)
        if (this.state !== 'open') this.reach(address, this.problem?.code === 'timeout')
        return
      }
      await this.publish(state)
    } catch (e) {
      this.fail(e)
    }
  }

  private async listen(): Promise<void> {
    if (!this.server) throw new FunnelError('failed')
    if (this.listening === this.server) return
    try {
      await this.server.openPublic(this.d.port)
    } catch (e) {
      // Something else may listen there, and an address from before would lead to it.
      this.address = null
      await this.takeBack()
      throw e
    }
    this.listening = this.server
  }

  private async publish(state: TailscaleState): Promise<void> {
    const { funnel, published, port } = this.d
    this.stopTrying()
    const all = this.remembered()
    let others = all.filter((p) => isElsewhere(p, state))
    let mine = all.find((p) => !isElsewhere(p, state) && p.funnelPort !== undefined)
    if (!mine && others[0]?.funnelPort && (await funnel.takeBack(others[0].funnelPort as FunnelPort, port)) === 'gone') {
      // Ours is there after all: it is the same account, which only got another name.
      mine = others[0]
      others = others.slice(1)
    }
    const funnelPort = (mine?.funnelPort as FunnelPort | undefined) ?? (await funnel.choose())
    // First, as whatever comes of it, it may be there.
    published.save([...others, { dnsName: state.dnsName, loginName: state.loginName, port, funnelPort }])
    try {
      this.address = await funnel.publish(funnelPort, port)
    } catch (e) {
      const isNowhere = e instanceof FunnelError && (e.problem === 'notAllowed' || e.problem === 'portTaken' || e.problem === 'noCerts')
      // Nobody has this address yet: another port may do the next time.
      if (isNowhere && !this.d.book.hasPublic()) published.save(others)
      throw e
    }
    this.name = state.dnsName
    this.funnelPort = funnelPort
    this.lookForOthers(state)
    this.reach(this.address)
  }

  /** Tries until it is reached. `quietly`: it was given up before, so one more try, of which nobody is told unless it succeeds. */
  private reach(address: string, quietly = false): void {
    if (this.trying) return
    if (!quietly) {
      this.state = 'opening'
      this.problem = null
    }
    const trying = (this.trying = new AbortController())
    const { signal } = trying
    const began = this.now()
    const next = async (): Promise<void> => {
      const isThere = await this.d.reach(address, { signal })
      if (signal.aborted) return
      const took = this.now() - began
      if (!isThere && !quietly && took < GIVE_UP_MS) {
        const timer = setTimeout(() => void next().catch(log), took < 60_000 ? TRY_MS : TRY_LATER_MS)
        timer.unref?.()
        signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
        return
      }
      this.trying = null
      if (isThere) {
        this.state = 'open'
        this.problem = null
        for (const w of [...this.waiting]) w.open(address)
      } else {
        this.state = 'failed'
        this.problem = { code: 'timeout' }
      }
      this.plan()
      this.d.changed()
    }
    void next().catch(log)
  }

  private stopTrying(): void {
    this.trying?.abort()
    this.trying = null
  }

  private fail(e: unknown): void {
    this.stopTrying()
    this.state = 'failed'
    if (e instanceof FunnelError) {
      const { problem: code, reason, link, ports } = e
      this.problem = { code, ...(reason ? { text: reason } : {}), ...(link ? { link } : {}), ...(ports ? { ports } : {}) }
    } else {
      log(e)
      this.problem = { code: 'failed', text: e instanceof Error ? e.message : String(e) }
    }
  }

  private async close(): Promise<void> {
    this.stopTrying()
    this.state = 'closed'
    this.problem = null
    const { listening } = this
    try {
      await this.takeBack()
    } catch (e) {
      log(e)
      this.notTakenBack = true
    }
    this.address = null
    this.listening = null
    await listening?.closePublic()
    this.d.closed?.()
  }

  /** Takes back whatever is there, also from before this start of the app. */
  private async takeBack(): Promise<void> {
    const before = this.remembered()
    this.notTakenBack = false
    if (before.length === 0) return
    let keepsPort = true
    try {
      keepsPort = this.d.book.hasPublic()
    } catch {
      // somebody may have it
    }
    if (before.every((p) => p.down) && keepsPort) return
    const state = before.every((p) => p.down) ? null : await this.d.status()
    const after: Published[] = []
    for (const p of before) {
      if (state && !p.down && isElsewhere(p, state)) {
        after.push(p)
        continue
      }
      try {
        if (!p.down) {
          if (!state?.running) throw new Error('Tailscale does not run, so the address cannot be taken back')
          if (p.funnelPort && (await this.d.funnel.takeBack(p.funnelPort as FunnelPort, p.port)) === 'left') throw new Error('the address is still there')
        }
        if (keepsPort) after.push({ ...p, down: true })
      } catch (e) {
        log(e)
        this.notTakenBack = true
        after.push(p)
      }
    }
    this.d.published.save(after)
    if (state) this.lookForOthers(state)
  }

  private remembered(): Published[] {
    return this.d.published.load()
  }

  private lookForOthers(state: TailscaleState): void {
    this.others = this.remembered().filter((p) => !p.down && isElsewhere(p, state))
  }
}
