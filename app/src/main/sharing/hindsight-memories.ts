import { LocalizedError } from '../../shared/i18n/errors'
import type { GuestMemory } from '../../shared/sharing-host'
import type { HindsightClient } from '../hindsight/client'

// What a guest taught the owner's bot when its memory is Hindsight: the documents of the guest's conversations in the
// bot's bank, tagged with the share by the engine (nisso_memory/hindsight_share.py). A document is what can be taken
// back as one: the facts learnt from one conversation.

export type GuestBanks = Pick<HindsightClient, 'taggedDocuments' | 'documentFacts' | 'forgetDocument'>

const tagOf = (share: string): string => `share-${share}`
const PREFIX = 'h'

/** Newest first, one per conversation. A Hindsight that does not answer is an error, never "nothing". */
export async function hindsightGuestMemories(client: GuestBanks, banks: string[], share: string): Promise<GuestMemory[]> {
  try {
    const out: (GuestMemory & { at: string })[] = []
    for (const bank of banks) {
      for (const d of await client.taggedDocuments(bank, tagOf(share))) {
        const facts = await client.documentFacts(bank, d.id)
        if (facts.length === 0) continue // still being read by Hindsight, or nothing in it was worth keeping
        out.push({ id: `${PREFIX}${d.id}`, text: facts.map((f) => f.text).join('\n'), date: d.date?.slice(0, 10) ?? null, kind: 'memory', at: d.date ?? '' })
      }
    }
    return out.sort((a, b) => b.at.localeCompare(a.at)).map(({ at: _at, ...m }) => m)
  } catch (e) {
    console.error('[sharing] a Hindsight memory cannot be read:', e instanceof Error ? e.message : e)
    throw new LocalizedError('sharing.memoryUnreadable')
  }
}

export const isHindsightMemory = (id: string): boolean => id.startsWith(PREFIX)

/** `id`: one from hindsightGuestMemories, or 'all'. */
export async function forgetHindsight(client: GuestBanks, banks: string[], share: string, id: string): Promise<void> {
  try {
    for (const bank of banks) {
      const docs = await client.taggedDocuments(bank, tagOf(share))
      for (const d of docs) if (id === 'all' || `${PREFIX}${d.id}` === id) await client.forgetDocument(bank, d.id)
    }
  } catch (e) {
    console.error('[sharing] a Hindsight memory could not be forgotten:', e instanceof Error ? e.message : e)
    throw new LocalizedError('sharing.forgetFailed')
  }
}
