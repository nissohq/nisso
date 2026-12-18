import { MAX_PCM, transcribeLimitMs } from '../../shared/dictation'
import { Counter, PUBLIC_LIMITS } from '../public-limits'

/**
 * The phone's public listener behind Tailscale Funnel; on the VPS Caddy sees to slow clients. Every connection comes from
 * the local tailscaled, so what is counted is the requests, by the address it names or by the paired device.
 */
export const FUNNEL_LIMITS = {
  ...PUBLIC_LIMITS,
  /** More than all rooms when they are full: the rest is for paired devices. */
  connections: 4096,
  /** A whole request: as long as a phone waits at most for a transcription, the sound's way here included. */
  requestMs: transcribeLimitMs(MAX_PCM),
  /** The places in each Room, and how many of them one address may have. */
  strangers: 512,
  strangersEach: 256,
  /**
   * The same for the page's files, be it at one address. One that nobody reads holds up to 0.54 MB of the Mac's network
   * memory (see `pace`), so 70 MB in each room. Cutting it gives back 0.13 MB at once; the rest was handed over to tailscaled
   * and is held until that reads it or lets go. So this bounds only what we are sending; `netMemory` is for all that is held.
   */
  files: 128,
  /**
   * Above so many bytes of network memory in use, by whatever program, strangers get no more files (net-memory.ts); or above
   * this part of what the Mac can have, if that is less. What still comes on top, calculated: the 128 files in their room and
   * the 128 that may go by one look, 140 MB. So 440 of the usual 884 MB. The known addresses, which are never refused, are
   * not in this.
   */
  netMemory: 300e6,
  netMemoryPart: 0.35,
  /** Requests of one paired device at the same time. */
  requests: 64
}

/** Somebody's place in a Room. */
export interface Place {
  /** Something of it got on. */
  moved(): void
  /** Works once. */
  leave(): void
}

/**
 * Places for those who have not said who they are. Nobody is refused, as it might be the owner's phone, also at a
 * stranger's address: when it is full, the one goes that has got on with nothing for the longest. So whoever does get on
 * stays, as long as fewer come in between than there are places.
 */
export class Room {
  private readonly by = new Counter()
  /** The one that got on last is the last. */
  private readonly inside = new Map<Place, { who: string; cut: () => void }>()

  constructor(
    private readonly all: number,
    private readonly each: number
  ) {}

  /** `cut` ends it when its place is needed. */
  enter(who: string, cut: () => void): Place {
    if (this.by.of(who) >= this.each) this.makeRoom(who)
    else if (this.by.total >= this.all) this.makeRoom()
    const one = { who, cut }
    const out = this.by.add(who)
    const place: Place = {
      moved: () => {
        if (this.inside.delete(place)) this.inside.set(place, one)
      },
      leave: () => {
        this.inside.delete(place)
        out()
      }
    }
    this.inside.set(place, one)
    return place
  }

  private makeRoom(who?: string): void {
    for (const [place, one] of this.inside) {
      if (who !== undefined && one.who !== who) continue
      place.leave()
      return one.cut()
    }
  }
}
