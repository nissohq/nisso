import type { InboxItem } from '../../shared/inbox'
import type { VaultKeySubmit } from './VaultKeyDialog'

export const MAIN_PROFILE = 'default'

/** Profiles a key requested by a bot goes to: default, plus the requesting bot when it is a known profile. */
export function requestProfiles(who: string, known: readonly string[]): string[] {
  return who && who !== MAIN_PROFILE && known.includes(who) ? [MAIN_PROFILE, who] : [MAIN_PROFILE]
}

/** Adds the key for a bot's "vault-key" request, then lets the bot continue. Throws on failure. */
export async function addRequestedKey(item: InboxItem, v: VaultKeySubmit, known: readonly string[]): Promise<void> {
  await window.nisso.vaultAdd(v.input, requestProfiles(item.who, known))
  await window.nisso.inboxUnblock(item.key, `Key added: ${v.input.origin}`)
}
