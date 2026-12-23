import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { edgeHostOk } from '../../core/vps/edge'
import type { AddVpsInput, VpsHostKey, VpsProbeResult, VpsSetupError, VpsSetupRequest, VpsSetupShown, VpsSetupState } from '../../shared/homebase'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { IDENTITY } from '../../shared/identity'
import { currentOwnerName } from '../prefs'
import { withReplyLanguage } from '../reply-language'
import { RateLimiter } from '../mcp/inbox-tools'
import type { VpsKey } from './ssh-key'

/**
 * "Set up my VPS by chatting" (spec 2026-12-12 vps-chat-setup). A bot proposes a server; only the owner's presses in
 * the app window confirm its fingerprint and start the install. Two halves, kept apart on purpose:
 *  - the bot's: `key`, `propose`, `check`, `status` (mcp/vps-tools.ts sees nothing else, `VpsToolsService`);
 *  - the owner's: `confirm`, `start`, `cancel` (homebase/ipc.ts, Mac window only).
 * Nothing is written to disk: a restart of the app drops a proposal and its confirmation.
 */
export const PROPOSAL_TTL_MS = 30 * 60_000
export const PROPOSALS_PER_HOUR = 5
const CHECKS_PER_HOUR = 20

export interface ProposeInput {
  host: unknown
  user?: unknown
  domain?: unknown
  name?: unknown
}

export interface VpsSetupDeps {
  builtin: boolean
  hasVps: () => boolean
  /** The same functions the Add VPS form uses (wiring.ts): there is one installer. */
  hostKey: (host: string) => Promise<VpsHostKey>
  probeVps: (o: Pick<AddVpsInput, 'host' | 'user' | 'keyFile' | 'domain' | 'hostKey'>) => Promise<VpsProbeResult>
  addVps: (o: AddVpsInput, onStep: (labelKey: string) => void) => Promise<void>
  findKey: () => Promise<VpsKey | null>
  ensureKey: () => Promise<VpsKey & { created: boolean }>
  /** The public half of a key file now. */
  publicKeyOf: (file: string) => Promise<string | null>
  /** The bots the install copies (the list `addVps` seeds). */
  bots: () => string[]
  /** A bot works the Mac's screen: a press may be the bot's. */
  screenInUse?: () => boolean
  /** The owner did something, or the install ended: the bot hears it in its conversation. Best effort. */
  tell?: (sessionId: string, event: VpsSetupEvent) => void
  onChange?: (s: VpsSetupState) => void
  now?: () => number
}

export type VpsSetupEvent = 'checked' | 'checkFailed' | 'cancelled' | 'done' | 'failed'

/** What the bot hears in its conversation (fixed app text, nothing from the server). */
export function setupEventText(event: VpsSetupEvent): string {
  const what: Record<VpsSetupEvent, string> = {
    checked: `${currentOwnerName()} confirmed the server's fingerprint and the check went well.`,
    checkFailed: `${currentOwnerName()} confirmed the server's fingerprint, but the check failed.`,
    cancelled: `${currentOwnerName()} cancelled the VPS card.`,
    done: 'The VPS install has ended: the VPS is added.',
    failed: 'The VPS set-up failed.'
  }
  return withReplyLanguage(`[${IDENTITY.productName}] ${what[event]} Call vps_status for the details, then tell ${currentOwnerName()} what comes next.`)
}

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/
const USER = /^[a-z_][a-z0-9_-]{0,31}$/
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u

const FINAL = new Set<VpsSetupRequest['stage']>(['done', 'failed', 'cancelled', 'expired'])

/** ssh's and the server's own words only pick one of these; they are never passed on. */
const CAUSES: [RegExp, string][] = [
  [/permission denied \(|too many authentication failures/i, 'homebase.setup.auth'],
  [/could not resolve|name or service not known|nodename nor servname/i, 'homebase.setup.dns'],
  [/^sudo:|\nsudo:/i, 'homebase.setup.sudo'],
  [/timed out|connection refused|no route to host|network is unreachable|connection closed|connection reset|^host key$/i, 'homebase.setup.unreachable'],
  [/no space left on device/i, 'homebase.setup.space'],
  [/could not get lock|dpkg|^e: |\ne: /i, 'homebase.setup.packages']
]
/** Codes whose text is the app's own; their params are cleaned below. Anything else becomes `unknown`. */
const KNOWN = /^(homebase\.(vps|edge|setup)\.[A-Za-z0-9]+|homebase\.(sshTarget|seedMismatch|vpsHasBots|externalRefused|importRunning)|engine\.[A-Za-z0-9]+)$/

const clean = (v: unknown): string | number => (typeof v === 'number' ? v : String(v ?? '').replace(/[^\p{L}\p{N} ._:/+-]/gu, '').slice(0, 60))

/** Any failure as one of the app's own messages: no raw SSH output, no server text beyond a short cleaned value. */
export function safeError(e: unknown): VpsSetupError {
  const d = decodeError(e)
  if (d?.code === 'homebase.hostKeyChanged' || d?.code === 'homebase.hostKeyConfirm') return { code: 'homebase.setup.keyChanged', params: {} }
  if (d?.code === 'homebase.remoteFailed') {
    const reason = String(d.params.reason ?? '')
    const cause = CAUSES.find(([re]) => re.test(reason))?.[1]
    return cause ? { code: cause, params: {} } : { code: 'homebase.setup.step', params: { code: Number(d.params.code) || 0 } }
  }
  if (d && KNOWN.test(d.code)) return { code: d.code, params: Object.fromEntries(Object.entries(d.params).map(([k, v]) => [k, clean(v)])) }
  return { code: 'homebase.setup.unknown', params: {} }
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function parse(i: ProposeInput): Pick<VpsSetupShown, 'host' | 'user' | 'domain' | 'name'> {
  const host = text(i.host).toLowerCase()
  const user = text(i.user) || 'root'
  const domain = text(i.domain).toLowerCase()
  const name = text(i.name).normalize('NFC') || 'VPS'
  // An IPv4 address or a full host name; nothing that reads as an option, a user@ part or a port.
  if (!HOST.test(host) || host.includes('..') || (isIP(host) !== 4 && (!edgeHostOk(host) || /^[0-9.]+$/.test(host)))) throw new LocalizedError('homebase.setup.badHost')
  if (!USER.test(user)) throw new LocalizedError('homebase.setup.badUser')
  if (domain && (isIP(domain) !== 0 || !edgeHostOk(domain))) throw new LocalizedError('homebase.edge.badDomain')
  if (!NAME.test(name)) throw new LocalizedError('homebase.setup.badName')
  return { host, user, domain, name }
}

interface Live extends VpsSetupRequest {
  /** The public half of `keyFile` when it was proposed. */
  publicKey: string
  sessionId: string
  /** The owner put the finished card away; the bot can still ask how it ended. */
  away?: boolean
}

/** The stage as it is now (an await may have changed it). */
const stageOf = (r: Live): VpsSetupRequest['stage'] => r.stage

const SHOWN = ['id', 'host', 'user', 'domain', 'name', 'keyFile', 'fingerprint'] as const

export class VpsSetup {
  private req: Live | null = null
  private proposing = false
  /** The running install's step; null when none runs. One at a time, whoever started it. */
  private step: string | null = null
  private expiry: ReturnType<typeof setTimeout> | null = null
  private readonly now: () => number
  private readonly proposals: RateLimiter
  private readonly checks: RateLimiter

  constructor(private readonly d: VpsSetupDeps) {
    this.now = d.now ?? Date.now
    const s = () => Math.floor(this.now() / 1000)
    this.proposals = new RateLimiter(PROPOSALS_PER_HOUR, 3600, s)
    this.checks = new RateLimiter(CHECKS_PER_HOUR, 3600, s)
  }

  // ---- both ----

  /** What the card shows. */
  state(): VpsSetupState {
    const s = this.botState()
    return this.req?.away ? { ...s, request: null } : s
  }

  /** The same for the bot, also after the owner closed the finished card. */
  botState(): VpsSetupState {
    this.expire()
    if (!this.req) return { request: null, installing: this.step }
    const { publicKey: _k, sessionId: _s, away: _a, ...shown } = this.req
    return { request: shown, installing: this.step }
  }

  /** A press in the window while a bot works the screen may be the bot's: refused, on the card and on the form. */
  refuseBotPress(): void {
    if (this.d.screenInUse?.()) throw new LocalizedError('homebase.setup.botAtScreen')
  }

  /** The one way an install starts, from the form too: never two at once, and its step is known. */
  async install(input: AddVpsInput): Promise<void> {
    if (this.step !== null) throw new LocalizedError('homebase.setup.running')
    this.step = ''
    this.changed()
    try {
      await this.d.addVps(input, (k) => {
        this.step = k
        this.changed()
      })
    } finally {
      this.step = null
      this.changed()
    }
  }

  // ---- the bot's half ----

  hasVps(): boolean {
    return this.d.hasVps()
  }

  async key(): Promise<VpsKey & { created: boolean }> {
    this.open()
    return this.d.ensureKey()
  }

  /** Asks the owner. Changes nothing on the server and runs nothing there: only its public host key is read. */
  async propose(by: string, sessionId: string, input: ProposeInput): Promise<void> {
    this.open()
    const want = parse(input)
    this.expire()
    const idle = (): void => {
      if (this.step !== null || this.req?.stage === 'installing') throw new LocalizedError('homebase.setup.running')
    }
    idle()
    const waits = (): Live | null => (this.req && !FINAL.has(this.req.stage) ? this.req : null)
    if (this.proposing || (waits() && waits()?.by !== by)) throw new LocalizedError('homebase.setup.otherPending')
    this.proposing = true
    try {
      const key = await this.d.findKey()
      if (!key) throw new LocalizedError('homebase.setup.noKey')
      // The owner may have pressed in the meantime.
      idle()
      const old = waits()
      // Asked again for the very same thing: the card stays as it is.
      if (old && old.host === want.host && old.user === want.user && old.domain === want.domain && old.name === want.name && old.keyFile === key.path && old.publicKey === key.publicKey) return
      if (this.proposals.full('all')) throw new LocalizedError('homebase.setup.tooMany')
      this.proposals.hit('all')
      // Another server (or user, domain, name, key): what was confirmed before is gone, also if the next step fails.
      if (old) this.end(old, 'cancelled')
      const hostKey = await this.d.hostKey(want.host)
      idle()
      this.req = {
        id: randomUUID(),
        by,
        sessionId,
        stage: 'confirm',
        ...want,
        keyFile: key.path,
        publicKey: key.publicKey,
        fingerprint: hostKey.fingerprint,
        hostKey: hostKey.state,
        bots: this.d.bots(),
        probe: null,
        error: null,
        expiresAt: this.now() + PROPOSAL_TTL_MS
      }
      if (this.expiry) clearTimeout(this.expiry)
      this.expiry = setTimeout(() => this.expire(), PROPOSAL_TTL_MS + 100)
      this.expiry.unref?.()
      this.changed()
    } finally {
      this.proposing = false
    }
  }

  /** The read-only look again (the owner opened a port, put the key on the server). Only after the owner's confirm. */
  async check(by: string): Promise<void> {
    this.open()
    this.expire()
    const r = this.req
    if (!r || r.by !== by || FINAL.has(r.stage)) throw new LocalizedError('homebase.setup.nothing')
    if (r.stage === 'confirm') throw new LocalizedError('homebase.setup.notConfirmed')
    if (r.stage !== 'ready' && r.stage !== 'checkFailed') throw new LocalizedError('homebase.setup.running')
    if (this.checks.full('all')) throw new LocalizedError('homebase.setup.tooMany')
    this.checks.hit('all')
    await this.probe(r)
  }

  // ---- the owner's half: presses in the Mac window ----

  /** "It matches": the fingerprint the card shows. Then the server is looked at. */
  async confirm(shown: unknown): Promise<void> {
    const r = this.pressed(shown)
    if (r.stage !== 'confirm') throw new LocalizedError('homebase.setup.changed')
    // A key that replaced an accepted one is never accepted on a bot's proposal.
    if (r.hostKey === 'changed') throw new LocalizedError('homebase.setup.keyChanged')
    await this.probe(r)
    if (this.req !== r || stageOf(r) === 'cancelled' || stageOf(r) === 'expired') return
    this.tell(r, stageOf(r) === 'ready' ? 'checked' : 'checkFailed')
  }

  /** "Install": once. `keep` only as the answer to the question that the VPS's own bots raised. */
  async start(shown: unknown, keep?: unknown, fresh?: unknown): Promise<void> {
    const r = this.pressed(shown)
    const choice = keep === 'mac' || keep === 'vps' ? keep : undefined
    if (r.stage !== (choice ? 'keep' : 'ready')) throw new LocalizedError('homebase.setup.changed')
    if (this.step !== null) throw new LocalizedError('homebase.setup.running')
    if (this.d.hasVps()) throw new LocalizedError('homebase.setup.hasVps')
    const bots = this.d.bots()
    if (JSON.stringify(bots) !== JSON.stringify(r.bots)) {
      r.bots = bots
      this.changed()
      throw new LocalizedError('homebase.setup.changed')
    }
    const back = r.stage
    // Before the first await: a second press finds another stage.
    r.stage = 'installing'
    r.error = null
    this.changed()
    try {
      await this.sameKey(r)
      await this.install({ host: r.host, user: r.user, keyFile: r.keyFile, name: r.name, transport: 'https', hostKey: r.fingerprint, ...(r.domain ? { domain: r.domain } : {}), ...(choice ? { keep: choice } : {}), ...(fresh === true && !choice ? { fresh: true } : {}) })
      this.end(r, 'done')
    } catch (e) {
      const code = decodeError(e)?.code
      if (code === 'homebase.setup.running') {
        r.stage = back
        this.changed()
        throw e
      }
      // The VPS holds bots already (nothing was changed there): the owner says whose stay.
      if (code === 'homebase.vpsHasBots' && !choice) {
        r.stage = 'keep'
        r.expiresAt = this.now() + PROPOSAL_TTL_MS
        this.changed()
        return
      }
      r.error = safeError(e)
      // Installed and recorded; only its public address does not answer yet.
      this.end(r, code === 'homebase.edge.noCertYet' || code === 'homebase.edge.unreachable' ? 'done' : 'failed')
    }
    this.tell(r, stageOf(r) === 'done' ? 'done' : 'failed')
  }

  /** Cancels what waits; puts a finished card away. A running install goes on. */
  cancel(id: unknown): void {
    const r = this.req
    if (!r || r.id !== id || r.stage === 'installing') return
    if (FINAL.has(r.stage)) {
      r.away = true
      return this.changed()
    }
    this.end(r, 'cancelled')
    this.tell(r, 'cancelled')
  }

  // ---- inside ----

  private open(): void {
    if (!this.d.builtin) throw new LocalizedError('homebase.externalRefused')
    if (this.d.hasVps()) throw new LocalizedError('homebase.setup.hasVps')
  }

  /** A press counts only for exactly what is asked now, and only when no bot is working the screen. */
  private pressed(shown: unknown): Live {
    this.expire()
    if (!this.d.builtin) throw new LocalizedError('homebase.externalRefused')
    const r = this.req
    const x = (shown && typeof shown === 'object' ? shown : {}) as Record<string, unknown>
    if (!r || FINAL.has(r.stage) || SHOWN.some((k) => x[k] !== r[k]) || JSON.stringify(x.bots) !== JSON.stringify(r.bots)) throw new LocalizedError('homebase.setup.changed')
    this.refuseBotPress()
    return r
  }

  private async sameKey(r: Live): Promise<void> {
    if ((await this.d.publicKeyOf(r.keyFile)) !== r.publicKey) throw new LocalizedError('homebase.setup.keyFileChanged')
  }

  private async probe(r: Live): Promise<void> {
    r.stage = 'checking'
    r.error = null
    r.probe = null
    this.changed()
    try {
      await this.sameKey(r)
      const probe = await this.d.probeVps({ host: r.host, user: r.user, keyFile: r.keyFile, hostKey: r.fingerprint, ...(r.domain ? { domain: r.domain } : {}) })
      if (this.req !== r || r.stage !== 'checking') return // cancelled, expired or replaced meanwhile
      r.probe = probe
      r.stage = 'ready'
    } catch (e) {
      if (this.req !== r || r.stage !== 'checking') return
      r.error = safeError(e)
      // Another host key or another key file: the confirmation is void, a new proposal is needed.
      if (r.error.code === 'homebase.setup.keyChanged' || r.error.code === 'homebase.setup.keyFileChanged') return this.end(r, 'failed')
      r.stage = 'checkFailed'
    }
    this.changed()
  }

  private expire(): void {
    const r = this.req
    if (r && !FINAL.has(r.stage) && r.stage !== 'installing' && this.now() >= r.expiresAt) this.end(r, 'expired')
  }

  private end(r: Live, stage: 'done' | 'failed' | 'cancelled' | 'expired'): void {
    r.stage = stage
    if (this.req === r) this.changed()
  }

  private changed(): void {
    this.d.onChange?.(this.state())
  }

  private tell(r: Live, event: VpsSetupEvent): void {
    this.d.tell?.(r.sessionId, event)
  }
}
