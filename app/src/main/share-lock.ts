import { decodeError, LocalizedError } from '../shared/i18n/errors'
import type { Share } from '../shared/sharing'

// What the owner may not do while bots are lent out: delete or rename a bot that has shares, and move the home. It
// reads the stored shares (every one counts, a stopped one too) through a lookup the process sets once, because the
// delete and rename paths (this app, the phone, the server) are built in several places. Nothing wired: refuse.

let lookup: (() => Share[]) | null = null
let guests: () => string[] = () => []

/** `guestNames`: of all the guests, also those who have no share. */
export function setShareLookup(fn: (() => Share[]) | null, guestNames: () => string[] = () => []): void {
  lookup = fn
  guests = guestNames
}

/** A list that cannot be read refuses with its own reason (never "none"). */
function read<T>(list: () => T[]): T[] {
  try {
    return list()
  } catch (e) {
    if (decodeError(e)) throw e
    throw new LocalizedError('sharing.storeBroken')
  }
}

/** The stored shares. */
function stored(): Share[] {
  // Not wired: refuse, so a forgotten wiring never lets a delete through.
  if (!lookup) throw new LocalizedError('sharing.storeBroken')
  return read(lookup)
}

/** Throws while a share was made from this bot. */
export function assertBotNotShared(profile: string): void {
  const mine = stored().filter((s) => s.sourceProfile === profile)
  if (mine.length > 0) throw new LocalizedError('sharing.botShared', { guests: mine.map((s) => s.guestName || s.id).join(', ') })
}

/** Throws while there is any share or guest. */
export function assertNoShares(): void {
  const names = new Set([...stored().map((s) => s.guestName || s.id), ...read(guests)])
  if (names.size > 0) throw new LocalizedError('sharing.homeShared', { guests: [...names].join(', ') })
}
