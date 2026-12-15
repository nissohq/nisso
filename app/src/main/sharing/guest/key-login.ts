// This machine at a host's public door: it proves itself with the connection's own key, each time with something new to
// sign, and gets a session for a quarter of an hour.
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { signedText, signWithMacKey } from '../../../core/auth/keys'
import type { KeyJoinAsk, SessionAnswer, SessionAsk } from '../../../shared/sharing-protocol'
import { CHALLENGE, KEY_JOIN, SESSION } from './answers'
import type { Clock } from './clock'
import { failureOf, guestError } from './errors'

/** The part of a session's time after which a new one is asked for. */
const RENEW_AT = 0.8

export interface KeyLoginDeps {
  /** A POST to the host. */
  send(path: string, body: unknown): Promise<unknown>
  /** The host's address as the invite has it: what is signed for one is worth nothing to another. */
  origin: string
  keyId: string
  privateKey: string
  clock: Clock
}

const publicKeyFrom = (privateKey: string): string =>
  String(createPublicKey(createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x)

export class KeyLogin {
  // Private to the language, so that no log or inspection shows them.
  readonly #d: KeyLoginDeps
  /** `ends` by this machine's own clock, from the answer on: the host's may be hours off. */
  #session: { token: string; ends: number } | null = null
  #asking: Promise<SessionAnswer> | null = null
  #stopTimer = (): void => {}
  #closed = false

  constructor(d: KeyLoginDeps) {
    this.#d = d
  }

  /** Uses up the invite, and gives the number to compare. Asked again, the same one. */
  async join(code: string, device: string): Promise<string> {
    const publicKey = publicKeyFrom(this.#d.privateKey)
    const a = await this.#signed((proof) => this.#d.send('/guest/join', { code, device, publicKey, ...proof } satisfies KeyJoinAsk))
    const r = KEY_JOIN.safeParse(a)
    if (!r.success) throw guestError('badAnswer')
    return r.data.number
  }

  /** Asks for a session; however many do at once, the host is asked once. */
  ask(): Promise<SessionAnswer> {
    this.#asking ??= this.#signIn().finally(() => {
      this.#asking = null
    })
    return this.#asking
  }

  /** One that is good, as far as it is known here. Throws what the host said of this key. */
  async token(): Promise<string> {
    if (this.#session && this.#d.clock.now() < this.#session.ends) return this.#session.token
    const a = await this.ask()
    if (a.state !== 'in') throw guestError('unreachable')
    return a.token
  }

  /** The host does not take this one any more. */
  stale(token: string): void {
    if (this.#session?.token !== token) return
    this.#session = null
    this.#stopTimer()
  }

  close(): void {
    this.#closed = true
    this.#session = null
    this.#stopTimer()
  }

  async #signIn(): Promise<SessionAnswer> {
    const asked = this.#d.clock.now()
    const r = SESSION.safeParse(await this.#signed((proof) => this.#d.send('/guest/session', { key: this.#d.keyId, ...proof } satisfies SessionAsk)))
    if (!r.success) throw guestError('badAnswer')
    if (r.data.state === 'in' && !this.#closed) {
      const { token, ttlMs } = r.data
      this.#session = { token, ends: asked + ttlMs }
      this.#stopTimer()
      // One that fails is of no account: the next call asks, when this one has ended.
      this.#stopTimer = this.#d.clock.after(ttlMs * RENEW_AT, () => void this.ask().catch(() => {}))
    }
    return r.data
  }

  /** With something new of the host's, signed; once more when that was not good any more. */
  async #signed(ask: (proof: { nonce: string; origin: string; sig: string }) => Promise<unknown>): Promise<unknown> {
    const { origin, keyId, privateKey } = this.#d
    for (let again = true; ; again = false) {
      const r = CHALLENGE.safeParse(await this.#d.send('/guest/challenge', { key: keyId }))
      if (!r.success) throw guestError('badAnswer')
      const { nonce } = r.data
      try {
        return await ask({ nonce, origin, sig: signWithMacKey(privateKey, signedText(origin, keyId, nonce)) })
      } catch (e) {
        if (failureOf(e) !== 'session') throw e
        if (!again) throw guestError('unreachable')
      }
    }
  }
}
