// What both public doors hold to, the guests' (sharing/guest-server.ts) and the phone's behind Funnel (mobile/server.ts):
// nobody stands in front of them who would deal with slow clients, or with very many.

export const PUBLIC_LIMITS = {
  headersMs: 10_000,
  /** The small body of somebody who is not in yet. */
  strangerBodyMs: 5000,
  /** An answer that nobody reads. Node begins anew whenever the system takes a little more of it, so a download goes after 2 to 3 minutes. */
  idleMs: 60_000,
  /** Sockets of one that is in. */
  sockets: 4
}

/** How many there are, all and of each. */
export class Counter {
  total = 0
  private readonly by = new Map<string, number>()

  keys(): IterableIterator<string> {
    return this.by.keys()
  }

  of(who: string): number {
    return this.by.get(who) ?? 0
  }

  /** Gives what takes it back; that works once. */
  add(who: string): () => void {
    this.total++
    this.by.set(who, this.of(who) + 1)
    let done = false
    return () => {
      if (done) return
      done = true
      this.total--
      const left = this.of(who) - 1
      if (left > 0) this.by.set(who, left)
      else this.by.delete(who)
    }
  }
}
