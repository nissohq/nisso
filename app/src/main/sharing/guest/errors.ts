import { decodeError, LocalizedError } from '../../../shared/i18n/errors'
import type { GuestErrorCode } from '../../../shared/sharing-protocol'

/** What this side adds to the host's errors. */
type OwnFailure =
  | 'unreachable' // no answer; whether the host did it is not known
  | 'badAnswer' // an answer that is none
  | 'badInvite' | 'inviteRefused' | 'cannotStore' | 'storeBroken' | 'cannotSave' | 'unknown'
  | 'notHere' // not for a bot of another machine
  | 'mcpStart' // one of the guest's own MCP servers did not start; `name`
  | 'mcpBroken' // guest-mcp.json cannot be read
  | 'mcpUnknown' // not one of the servers that can be lent
export type Failure = GuestErrorCode | OwnFailure

/** Their texts are in `errors.guest` of the locales. */
const HOST_CODES: Record<GuestErrorCode, string> = {
  refused: 'guest.refused', suspended: 'guest.suspended', expired: 'guest.expired', notReady: 'guest.notReady', limit: 'guest.limit',
  badText: 'guest.badText', tooBig: 'guest.tooBig', readOnlyFolder: 'guest.readOnlyFolder', oldConversation: 'guest.oldConversation',
  notFound: 'guest.notFound', busy: 'guest.busy', failed: 'guest.failed', protocol: 'guest.protocol', session: 'guest.session', stranger: 'guest.stranger'
}
const CODES: Record<Failure, string> = {
  ...HOST_CODES,
  unreachable: 'guest.unreachable', badAnswer: 'guest.badAnswer', badInvite: 'guest.badInvite', inviteRefused: 'guest.inviteRefused',
  cannotStore: 'guest.cannotStore', storeBroken: 'guest.storeBroken', cannotSave: 'guest.cannotSave', unknown: 'guest.unknown', notHere: 'guest.notHere',
  mcpStart: 'guest.mcpStart', mcpBroken: 'guest.mcpBroken', mcpUnknown: 'guest.mcpUnknown'
}

export const guestError = (f: Failure, params?: Record<string, string>): LocalizedError => new LocalizedError(CODES[f], params)

/** What the host called it; one that the protocol does not know is `failed`. */
export const hostError = (said: string): LocalizedError => guestError(Object.hasOwn(HOST_CODES, said) ? (said as GuestErrorCode) : 'failed')

/** Null for an error that is not of this kind. */
export function failureOf(e: unknown): Failure | null {
  const code = decodeError(e)?.code
  return (Object.keys(CODES) as Failure[]).find((f) => CODES[f] === code) ?? null
}
