import { registerAppMcp, type Runner } from '../main/mcp/register'
import { ownProfiles } from '../shared/sharing'

/** How often bots whose registration failed are tried again. */
export const RETRY_MS = 3600_000

export interface VpsBotsMcp {
  /** A bot here (at start every own one), one that came by sync, or one with a new name: its entry is (re)written by `flush`. */
  changed(bot: string): void
  /** The bots whose registration failed go into the next `flush` again (hourly). */
  retryFailed(): Promise<void>
  /**
   * Writes what `changed` collected, after the sync pass that wrote the bots' files. Waits (keeps it) while the server
   * is not up. An entry with another url (a new profile copies the main bot's file) is rewritten.
   */
  flush(): Promise<void>
}

/**
 * The VPS's bots and the VPS's own app MCP server. A removed bot needs nothing: its home (and its entry) is gone. Shares
 * are never registered. One registration at a time.
 */
export function vpsBotsMcp(o: { urlFor: () => ((profile: string) => string) | null; profiles: () => string[]; run: Runner }): VpsBotsMcp {
  const pending = new Set<string>()
  const failed = new Set<string>()
  /** The profiles seen at the last flush: one that appears in between (the pairing's seed lays bots down) is new. */
  let seen: Set<string> | null = null
  let chain: Promise<void> = Promise.resolve()
  const flush = (): Promise<void> => {
    const urlFor = o.urlFor()
    if (!urlFor) return chain
    const list = o.profiles()
    const here = new Set(list)
    if (seen) for (const p of list) if (!seen.has(p)) pending.add(p)
    seen = here
    if (!pending.size) return chain
    const bots = ownProfiles([...pending].filter((b) => here.has(b)))
    pending.clear()
    if (!bots.length) return chain
    chain = chain
      .then(() => registerAppMcp(urlFor, bots, o.run))
      .then((r) => {
        // A failed one is tried again by the hourly retry, not on every 15 s pass.
        for (const b of r.failed) failed.add(b)
        for (const b of r.changed) failed.delete(b)
        if (r.changed.length || r.failed.length) console.info(`App MCP registered in ${r.changed.length} VPS profile(s), ${r.failed.length} failed`)
      })
      .catch(() => undefined)
    return chain
  }
  return {
    changed: (bot) => void pending.add(bot),
    retryFailed() {
      for (const b of failed) pending.add(b)
      failed.clear()
      return flush()
    },
    flush
  }
}
