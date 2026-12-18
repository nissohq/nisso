import { createCipheriv, randomBytes } from 'node:crypto'
import type { ExpoPushData } from '../../shared/mobile'
import { cutWhole, wellFormed } from '../../shared/text'
import type { PushPayload } from './push'

/**
 * Notifications for the iPhone app, through Expo's push service (it holds Apple's key). The title, the text and the link
 * are encrypted here with the phone's own key and opened by the app's extension. Readable on the way: the general
 * sentence, the sound and the number on the icon.
 */
const API = 'https://exp.host/--/api/v2/push'
const TIMEOUT_MS = 10_000
/** Apple has answered by then; Expo keeps receipts for a day. Each is asked for once. */
const RECEIPT_AFTER_MS = 15 * 60 * 1000
/** As many as one question may hold; the oldest give way. */
const MAX_PENDING = 1000
/**
 * A push may have 4 KB in all, with what Expo and Apple add to the message. 2500 characters of `enc` were proven with
 * the real service; base64 has 4 characters for 3 bytes, and nonce and tag are 28 bytes.
 */
const MAX_TEXT_BYTES = (2500 / 4) * 3 - 28
/** A longer link and tag leave too little for the text: the notification then opens the list, as a summary does. */
const MAX_LINK_BYTES = 900
/** An answer is read up to this: a ticket or a refusal is a few hundred bytes, and so is each receipt. */
const MAX_ANSWER_BYTES = 16 * 1024
const MAX_RECEIPT_BYTES = 1024

const TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/
/** 32 bytes in base64url. */
const KEY = /^[A-Za-z0-9_-]{43}$/

export function validateExpoPush(v: unknown): ExpoPushData | null {
  const o = v as { token?: unknown; key?: unknown } | null
  if (!o || typeof o.token !== 'string' || !TOKEN.test(o.token) || typeof o.key !== 'string' || !KEY.test(o.key)) return null
  return { kind: 'expo', token: o.token, key: o.key }
}

const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v))
const textBytes = (s: string): number => jsonBytes(s) - 2

/** The payload, cut so that it always fits in a push. */
function fitted(p: PushPayload): PushPayload {
  const short = textBytes(p.url) + textBytes(p.tag) <= MAX_LINK_BYTES
  const rest = { url: short ? wellFormed(p.url) : '/#/inbox', badge: p.badge, tag: short ? wellFormed(p.tag) : 'summary' }
  const room = MAX_TEXT_BYTES - jsonBytes({ title: '', body: '', ...rest })
  const full = wellFormed(p.body)
  // The title may have what the text leaves, and a third in any case.
  const title = cutWhole(wellFormed(p.title), Math.max(room - textBytes(full), Math.floor(room / 3)), textBytes)
  return { title, body: cutWhole(full, room - textBytes(title), textBytes), ...rest }
}

/** base64(nonce 12 ‖ ciphertext ‖ tag 16), AES-256-GCM. */
export function sealPush(key: string, p: PushPayload): string {
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), nonce)
  return Buffer.concat([nonce, c.update(JSON.stringify(fitted(p)), 'utf8'), c.final(), c.getAuthTag()]).toString('base64')
}

export interface PushOwner {
  /** Whether the device still has this very registration. */
  current(): boolean
  /** The receipt says that the app is not on that phone any more. */
  gone(): void
}

export interface ExpoSender {
  /** One try. 'gone': the app is not on that phone any more. With an owner the receipt is asked for later, too. */
  send(t: ExpoPushData, p: PushPayload, general: { title: string; body: string }, owner?: PushOwner): Promise<'ok' | 'gone' | 'failed'>
  /** Forgets the receipts of registrations that are not current any more. */
  prune(): void
  /** Ends requests under way, forgets the receipts and sends nothing more. */
  stop(): void
}

export interface ExpoSenderOpts {
  fetch: (url: string, init: RequestInit) => Promise<Response>
  now: () => number
  /** Gives back what cancels it. */
  setTimer: (fn: () => void, ms: number) => () => void
}

/** A timer that does not keep the process alive. */
export const nodeTimer: ExpoSenderOpts['setTimer'] = (fn, ms) => {
  const t = setTimeout(fn, ms)
  t.unref()
  return () => clearTimeout(t)
}

/** What may be in the log of an answer: its messages have the token in them. */
const KNOWN_ERRORS: ReadonlySet<unknown> = new Set(['DeviceNotRegistered', 'MessageTooBig', 'MessageRateExceeded', 'MismatchSenderId', 'InvalidCredentials'])

/** A ticket or a receipt: 'ok' or the error's name. */
function outcome(v: unknown): string {
  const o = v as { status?: unknown; details?: { error?: unknown } | null } | null | undefined
  if (o?.status === 'ok') return 'ok'
  const error = o?.details?.error
  return KNOWN_ERRORS.has(error) ? (error as string) : 'unknown error'
}

/** The answer's text; throws when it is longer than `max` bytes, without reading the rest. */
async function readUpTo(res: Response, max: number): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  // Leaving the loop early cancels the body.
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength
    if (size > max) throw new Error('too long')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function createExpoSender(o: ExpoSenderOpts): ExpoSender {
  const open = new Set<AbortController>()
  const pending = new Map<string, { due: number; owner: PushOwner }>()
  let cancelTimer: (() => void) | null = null
  let stopped = false

  const complain = (what: string, why: string): void => {
    if (!stopped) console.error(`[push] ${what} the push service of the iPhone app: ${why}`)
  }

  /** The answer's `data`; throws an Error whose message may be logged. */
  async function post(path: string, body: unknown, max = MAX_ANSWER_BYTES): Promise<unknown> {
    const ctl = new AbortController()
    open.add(ctl)
    const cancel = o.setTimer(() => ctl.abort(), TIMEOUT_MS)
    let status = 0
    try {
      const res = await o.fetch(`${API}/${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: ctl.signal
      })
      status = res.status
      if (res.ok) return (JSON.parse(await readUpTo(res, max)) as { data?: unknown } | null)?.data
      void res.body?.cancel().catch(() => undefined)
    } catch {
      // The error itself may name what was sent.
      throw new Error(ctl.signal.aborted ? 'no answer in time' : status ? 'an answer that cannot be read' : 'no connection')
    } finally {
      cancel()
      open.delete(ctl)
    }
    throw new Error(`status ${status}`)
  }

  /** One timer, for the receipt that is due first. */
  function arm(): void {
    cancelTimer?.()
    cancelTimer = null
    const first = pending.values().next().value
    if (first) cancelTimer = o.setTimer(() => void askReceipts(), Math.min(Math.max(first.due - o.now(), 0), RECEIPT_AFTER_MS))
  }

  function prune(): void {
    for (const [id, r] of pending) if (!r.owner.current()) pending.delete(id)
    arm()
  }

  async function askReceipts(): Promise<void> {
    const now = o.now()
    const due = [...pending].filter(([, r]) => r.due <= now)
    for (const [id] of due) pending.delete(id)
    arm()
    const ask = due.filter(([, r]) => r.owner.current())
    if (ask.length === 0) return
    try {
      const receipts = (await post('getReceipts', { ids: ask.map(([id]) => id) }, MAX_ANSWER_BYTES + ask.length * MAX_RECEIPT_BYTES)) as Record<string, unknown> | null | undefined
      for (const [id, { owner }] of ask) {
        const receipt = receipts?.[id]
        if (!receipt) continue
        const r = outcome(receipt)
        if (r === 'DeviceNotRegistered') {
          if (owner.current()) owner.gone()
        } else if (r !== 'ok') complain('a receipt of', r)
      }
    } catch (e) {
      complain('no receipts from', (e as Error).message)
    }
  }

  return {
    async send(t, p, general, owner) {
      if (stopped) return 'failed'
      try {
        const ticket = await post('send', {
          to: t.token,
          title: general.title,
          body: general.body,
          sound: 'default',
          badge: p.badge,
          mutableContent: true,
          priority: 'high',
          data: { v: 1, enc: sealPush(t.key, p) }
        })
        const r = outcome(ticket)
        if (r === 'DeviceNotRegistered') return 'gone'
        if (r !== 'ok') {
          complain('refused by', r)
          return 'failed'
        }
        const id = (ticket as { id?: unknown }).id
        if (owner && !stopped && typeof id === 'string' && id && owner.current()) {
          if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!)
          pending.set(id, { due: o.now() + RECEIPT_AFTER_MS, owner })
          if (!cancelTimer) arm()
        }
        return 'ok'
      } catch (e) {
        complain('not sent to', (e as Error).message)
        return 'failed'
      }
    },
    prune,
    stop() {
      stopped = true
      pending.clear()
      cancelTimer?.()
      cancelTimer = null
      for (const c of open) c.abort()
    }
  }
}

/** The sender with the real service. */
export const expoSender = (): ExpoSender => createExpoSender({ fetch: (url, init) => fetch(url, init), now: Date.now, setTimer: nodeTimer })
