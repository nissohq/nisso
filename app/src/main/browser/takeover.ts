// "Take over": a bot's request_takeover (app MCP tool). One pending request per profile; it becomes a inbox item
// (kind `takeover`) and opens the bot's Browser tab in the conversation. Outcomes: done, skipped, vault (fill from
// the Vault) or expired (30 min). The bot hears the outcome in its conversation when the app sees it (session.steer
// during a turn, a short marked message when idle), and can always ask takeover_status.
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { TAKEOVER_TTL_MS, type TakeoverAnswer, type TakeoverKind, type TakeoverOutcome, type TakeoverRequest } from '../../shared/browser'
import type { InboxItem } from '../../shared/inbox'
import type { InboxStore } from '../inbox/store'
import type { StateFile } from '../state-file'
import { LocalizedError } from '../../shared/i18n/errors'
import { tMain } from '../i18n'
import { currentOwnerName } from '../prefs'
import { withReplyLanguage } from '../reply-language'
import { IDENTITY } from '../../shared/identity'

export interface TakeoverInput {
  instruction: string
  kind: TakeoverKind
  site?: string
}

export interface TakeoverView {
  request_id: string
  status: TakeoverRequest['status']
  kind: TakeoverKind
  instruction: string
  site?: string
  created_at: string
  expires_at: string
  note: string
}

/** Where the outcome goes: the conversation, if the app sees it. Returns how it was delivered. */
export type Deliver = (req: TakeoverRequest, outcome: TakeoverOutcome, text: string) => Promise<'steer' | 'message' | 'none'>

export interface TakeoverDeps {
  file: StateFile
  inbox: Pick<InboxStore, 'upsertExternal' | 'close' | 'resolve' | 'items'>
  /** The conversation the request belongs to (the one whose stream runs request_takeover now, else the profile's latest). */
  pickSession(profile: string): Promise<string | undefined>
  deliver: Deliver
  /** New inbox items (notification path). */
  notify?(items: InboxItem[]): void
  now?: () => number
  newId?: () => string
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

interface State {
  v: 1
  requests: TakeoverRequest[]
}

/** Bot-facing (English) words for a request kind. */
const KIND_TITLE: Record<TakeoverKind, string> = {
  sign_in: 'a sign-in is needed',
  captcha: 'a verification code (captcha) is needed',
  payment: 'a payment is needed',
  other: 'help is needed'
}
/** The inbox title of a request, per kind (app-made item: the UI translates `titleKey`). */
const TAKEOVER_TITLE_KEY: Record<TakeoverKind, string> = {
  sign_in: 'inbox.title.takeover.signIn',
  captcha: 'inbox.title.takeover.captcha',
  payment: 'inbox.title.takeover.payment',
  other: 'inbox.title.takeover.other'
}
const KEEP_MS = 7 * 24 * 3600 * 1000
const PREFIX = `[${IDENTITY.productName}]`

/** The text the bot gets for an outcome (English, marked as the app's), ending with the reply-language line. */
export function outcomeText(req: TakeoverRequest, outcome: TakeoverOutcome): string {
  const owner = currentOwnerName()
  switch (outcome) {
    case 'done':
      return withReplyLanguage(`${PREFIX} ${owner} handed the browser back (done). Re-read the page before you continue.`)
    case 'skipped':
      return withReplyLanguage(`${PREFIX} ${owner} skipped the takeover (${KIND_TITLE[req.kind]}). Do not wait for it: continue without it, or ask how to go on.`)
    case 'vault':
      return withReplyLanguage(
        `${PREFIX} ${owner} asks you to fill it from the Vault: call your browser_vault fill tool${req.site ? ` for this site: ${req.site}` : ' for the origin of the current page'}. Then re-read the page.`
      )
    case 'expired':
      return withReplyLanguage(`${PREFIX} Your takeover request expired (30 minutes); ${owner} did not answer. Do not wait for them any longer.`)
  }
}

/** takeover_status's note per state (a tool result, so no reply-language line). */
function noteOf(status: TakeoverRequest['status']): string {
  const owner = currentOwnerName()
  switch (status) {
    case 'pending':
      return `${owner} has not answered yet. Do not touch the browser while you wait; you also get the outcome in the conversation.`
    case 'done':
      return 'Done: re-read the page before you continue ("done" is not verified).'
    case 'skipped':
      return 'Skipped: continue without it.'
    case 'vault':
      return 'Call your browser_vault fill tool for this origin, then re-read the page.'
    case 'expired':
      return `Expired: ${owner} did not answer within 30 minutes.`
  }
}

export class TakeoverService extends EventEmitter {
  private requests: TakeoverRequest[]
  private readonly timers = new Map<string, unknown>()
  private readonly now: () => number
  private readonly newId: () => string
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (t: unknown) => void

  constructor(private readonly deps: TakeoverDeps) {
    super()
    this.now = deps.now ?? Date.now
    this.newId = deps.newId ?? (() => 'tk_' + crypto.randomBytes(6).toString('hex'))
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout))
    const st = deps.file.read<State>({ v: 1, requests: [] })
    this.requests = Array.isArray(st?.requests) ? st.requests : []
    // A pending request outlives a restart until its deadline; one whose deadline passed while the app was off expires now.
    for (const r of this.requests) if (r.status === 'pending') this.arm(r)
  }

  /** request_takeover: replaces the profile's previous pending request (that one expires). */
  async request(profile: string, input: TakeoverInput): Promise<TakeoverRequest> {
    for (const old of this.requests.filter((r) => r.profile === profile && r.status === 'pending')) this.finish(old, 'expired', false)
    const sessionId = await this.deps.pickSession(profile).catch(() => undefined)
    const at = this.now()
    const req: TakeoverRequest = {
      id: this.newId(),
      profile,
      ...(sessionId ? { sessionId } : {}),
      kind: input.kind,
      instruction: input.instruction,
      ...(input.site ? { site: input.site } : {}),
      createdAt: at,
      expiresAt: at + TAKEOVER_TTL_MS,
      status: 'pending'
    }
    this.requests.push(req)
    this.save()
    this.arm(req)
    const item = this.itemOf(req)
    if (this.deps.inbox.upsertExternal(item)) this.deps.notify?.([item])
    this.emit('changed', profile)
    this.emit('requested', req)
    return req
  }

  /** takeover_status: one request of this profile, or its latest. */
  status(profile: string, id?: string): TakeoverView {
    const mine = this.requests.filter((r) => r.profile === profile)
    const r = id ? mine.find((x) => x.id === id) : mine.at(-1)
    if (!r) throw new Error(id ? 'No such takeover request (or it is older than 7 days).' : 'You have no takeover request.')
    return {
      request_id: r.id,
      status: r.status,
      kind: r.kind,
      instruction: r.instruction,
      ...(r.site ? { site: r.site } : {}),
      created_at: new Date(r.createdAt).toISOString(),
      expires_at: new Date(r.expiresAt).toISOString(),
      note: noteOf(r.status)
    }
  }

  /** The profile's pending request, for the Browser tab. */
  pending(profile: string): TakeoverRequest | undefined {
    return this.requests.find((r) => r.profile === profile && r.status === 'pending')
  }

  get(id: string): TakeoverRequest | undefined {
    return this.requests.find((r) => r.id === id)
  }

  /** The owner's answer: done (Hand back after Take over), skipped (Skip) or vault (Fill from the Vault). */
  async answer(id: string, answer: TakeoverAnswer): Promise<void> {
    const r = this.requests.find((x) => x.id === id)
    if (!r || r.status !== 'pending') throw new LocalizedError('browser.requestNotPending')
    if (answer !== 'done' && answer !== 'skipped' && answer !== 'vault') throw new LocalizedError('browser.unknownAnswer')
    await this.finish(r, answer, true)
  }

  /** The bot was deleted: its pending request ends (expired, nothing delivered) and leaves inbox. */
  forget(profile: string): void {
    for (const r of this.requests.filter((x) => x.profile === profile && x.status === 'pending')) void this.finish(r, 'expired', false)
  }

  dispose(): void {
    for (const t of this.timers.values()) this.clearTimer(t)
    this.timers.clear()
  }

  private arm(r: TakeoverRequest): void {
    const left = r.expiresAt - this.now()
    if (left <= 0) {
      void this.finish(r, 'expired', true)
      return
    }
    this.timers.set(
      r.id,
      this.setTimer(() => void this.finish(r, 'expired', true).catch(() => undefined), left)
    )
  }

  private async finish(r: TakeoverRequest, outcome: TakeoverOutcome, deliver: boolean): Promise<void> {
    if (r.status !== 'pending') return
    r.status = outcome
    const t = this.timers.get(r.id)
    if (t !== undefined) this.clearTimer(t)
    this.timers.delete(r.id)
    this.save()
    this.deps.inbox.close(this.keyOf(r), outcome === 'expired' ? 'expired' : 'answered')
    this.emit('changed', r.profile)
    if (!deliver) return
    try {
      await this.deps.deliver(r, outcome, outcomeText(r, outcome))
    } catch (e) {
      console.warn('Takeover outcome delivery failed:', e instanceof Error ? e.message : 'unknown error')
    }
  }

  private keyOf(r: TakeoverRequest): string {
    return `takeover:${r.profile}:${r.id}`
  }

  private itemOf(r: TakeoverRequest): InboxItem {
    return {
      key: this.keyOf(r),
      kind: 'takeover',
      title: tMain(TAKEOVER_TITLE_KEY[r.kind], { lng: 'en' }),
      titleKey: TAKEOVER_TITLE_KEY[r.kind],
      summary: r.instruction,
      who: r.profile,
      at: Math.floor(r.createdAt / 1000),
      ...(r.sessionId ? { sessionId: r.sessionId } : {}),
      takeover: { ...r }
    }
  }

  private save(): void {
    const cutoff = this.now() - KEEP_MS
    this.requests = this.requests.filter((r) => r.status === 'pending' || r.createdAt >= cutoff)
    this.deps.file.write({ v: 1, requests: this.requests } satisfies State)
  }
}
