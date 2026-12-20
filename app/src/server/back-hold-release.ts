import { releaseBackHolds, type CronLock } from '../core/sync/cron-back-hold'

/**
 * B7 (M-B7e): the brain runs without its sync side, so the jobs the gateway's start step held would stay paused. Tried at
 * once and then every `everyMs` until none is left or `tries` are used up (a lock held elsewhere).
 */
export function backHoldRelease(o: {
  home: string
  profiles: () => string[]
  lock: CronLock
  everyMs?: number
  tries?: number
  log?: (m: string) => void
}): { stop(): void; done: Promise<void> } {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const log = o.log ?? ((m: string) => console.info(`[sync] ${m}`))
  const done = new Promise<void>((resolve) => {
    let n = 0
    const once = async () => {
      if (stopped) return resolve()
      n++
      const r = await releaseBackHolds({ home: o.home, profiles: o.profiles(), lock: o.lock, log }).catch(() => ({ released: 0, left: 1 }))
      if (!r.left || n >= (o.tries ?? 60) || stopped) return resolve()
      timer = setTimeout(() => void once(), o.everyMs ?? 60_000)
      timer.unref?.()
    }
    void once()
  })
  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
    },
    done
  }
}
