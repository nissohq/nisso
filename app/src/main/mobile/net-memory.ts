// How much of its network memory the Mac has in use. All its programs share it, and strangers can fill it behind Funnel: of
// a download that nobody reads tailscaled keeps up to 0.5 MB, for as long as the stranger stays and long after we are done
// with it. No count of ours sees that, and the system's list of connections does not either: it loses the closed ones after a
// minute, and below an app without a developer's signature it is empty. The total is told to everybody.
import type { Exec } from './tailscale'

const NETSTAT = '/usr/sbin/netstat'
const SYSCTL = '/usr/sbin/sysctl'
/** Whoever asks for a file waits at most so long. */
export const NET_MEMORY_TIMEOUT_MS = 2000
/**
 * What a Mac can have, for each of `kern.ipc.nmbclusters`. Not 2048, the size of one, as there are three sizes of them: full,
 * a Mac with 262 144 had 172 032 of 2 KB, 86 016 of 4 KB and 10 924 of 16 KB, together 884 MB.
 */
const BYTES_PER_CLUSTER = 3370
const FRESH_MS = 1000
/** So many may go by one look: as many as a Room has places, so that what goes out between two looks has a bound too. */
const PER_LOOK = 128
/** Open again below this part of the limit. */
const CLEARLY_BELOW = 2 / 3
const LOG_MS = 60_000

/** The bytes in use, from `netstat -m`; null when it does not say so in the words that we know. */
export function readInUse(out: string): number | null {
  const said = /^(\d+) KB allocated to network \((\d+(?:\.\d+)?)% in use\)$/m.exec(out)
  return said && (Number(said[1]) * 1024 * Number(said[2])) / 100
}

export interface NetMemoryOpts {
  exec: Exec
  /** Full above so many bytes, or above this part of what the Mac can have, if that is less. */
  most: number
  part: number
  /** In milliseconds, never set back. */
  now?: () => number
}

export class NetMemory {
  private full = false
  private lookedAt = -Infinity
  /** How many more may go by the last look. */
  private left = 0
  /** The look under way: whether it told anything. */
  private looking: Promise<boolean> | null = null
  private limit: number | null = null
  private loggedAt = -Infinity
  private readonly now: () => number

  constructor(private readonly o: NetMemoryOpts) {
    this.now = o.now ?? (() => performance.now())
  }

  /**
   * Whether too much is in use. Waits for a look if the last one is not good any more. What cannot be told is not full, for
   * all who waited to hear it. Whoever is `gone` by then gets nothing, and takes no place from the others.
   */
  async isFull(gone: () => boolean = () => false): Promise<boolean> {
    while (this.left === 0 || this.now() - this.lookedAt > FRESH_MS) {
      const told = await (this.looking ??= this.look())
      if (gone()) return true
      if (!told) return false
    }
    this.left--
    return this.full
  }

  private async look(): Promise<boolean> {
    let told = true
    try {
      const [out, limit] = await Promise.all([this.o.exec(NETSTAT, ['-m']), this.limit ?? this.findLimit()])
      const inUse = readInUse(out.stdout)
      if (inUse === null) throw new Error('its output is not known')
      this.full = inUse > limit * (this.full ? CLEARLY_BELOW : 1)
    } catch (e) {
      // Else a Mac that does not tell would keep the page from everybody.
      this.full = false
      told = false
      if (this.now() - this.loggedAt >= LOG_MS) {
        this.loggedAt = this.now()
        console.warn('[mobile] netstat does not say how much network memory is in use:', e instanceof Error ? e.message : 'failed')
      }
    }
    // From its end: whoever waited for it does not wait for another, however long it took.
    this.lookedAt = this.now()
    this.left = PER_LOOK
    this.looking = null
    return told
  }

  private async findLimit(): Promise<number> {
    const clusters = await this.o.exec(SYSCTL, ['-n', 'kern.ipc.nmbclusters']).then((r) => Number(r.stdout), () => 0)
    if (!(clusters > 0)) return this.o.most
    return (this.limit = Math.min(this.o.most, clusters * BYTES_PER_CLUSTER * this.o.part))
  }
}
