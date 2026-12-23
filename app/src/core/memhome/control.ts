import { LocalizedError } from '../../shared/i18n/errors'
import type { MemoryEnd } from './end'
import { differences } from './pg'
import { otherSide, type MemoryHome, type Side } from './state'

/** The steps the owner sees, in this order. */
export type MemoryStep = 'check' | 'copy' | 'send' | 'restore' | 'follow' | 'hold' | 'level' | 'turn' | 'done'

export interface ControlDeps {
  ends: Record<Side, MemoryEnd>
  /** The tunnel between the two is up (both directions). */
  tunnel: () => Promise<void>
  /** Brings a dump from one machine to the other; returns its path there. Both files are removed afterwards. */
  carry: { fileOn(side: Side): Promise<string>; send(from: Side, fromFile: string, to: Side, toFile: string): Promise<void>; clean(side: Side, file: string): Promise<void> }
  onStep?: (s: MemoryStep) => void
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const LEVEL_MS = 10 * 60_000
const POLL_MS = 1_000
/** Refused rows are tried again every few seconds; this many in STUCK_MS without getting on: it never will. */
const STUCK_ERRORS = 3
const STUCK_MS = 45_000

export function memoryControl(d: ControlDeps) {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = d.now ?? Date.now
  const step = (s: MemoryStep): void => d.onStep?.(s)

  /** Until the copy has everything the home had when asked. */
  const level = async (home: MemoryEnd, ms = LEVEL_MS): Promise<void> => {
    const at = await home.position()
    const end = now() + ms
    while (!(await home.reached(at))) {
      if (now() > end) throw new LocalizedError('memhome.notLevel')
      await sleep(POLL_MS)
    }
  }

  const sameVersion = async (from: Side): Promise<void> => {
    const [a, b] = await Promise.all([d.ends[from].info(), d.ends[otherSide(from)].info()])
    if (a.version !== b.version) throw new LocalizedError('memhome.versions', { mac: from === 'mac' ? a.version : b.version, vps: from === 'mac' ? b.version : a.version })
    // The dump, the restored database beside the old one, and room to live.
    if (b.freeBytes < a.databaseBytes * 2.5) throw new LocalizedError('memhome.noRoom', { gb: Math.ceil((a.databaseBytes * 2.5) / 1e9) })
  }

  /** A full copy from the home to the other machine, which then follows it. The home's memories are only read. */
  const copy = async (home: Side): Promise<void> => {
    const to = otherSide(home)
    const [h, c] = [d.ends[home], d.ends[to]]
    step('check')
    await d.tunnel()
    await sameVersion(home)
    await h.configure()
    await c.configure()
    await h.publish()
    const [src, dst] = [await d.carry.fileOn(home), await d.carry.fileOn(to)]
    try {
      await c.unsubscribe().catch(() => undefined)
      // From when it was a home itself: it would hold back its disk for nobody.
      await c.dropSlot().catch(() => undefined)
      step('copy')
      await h.exportTo(src)
      step('send')
      await d.carry.send(home, src, to, dst)
      step('restore')
      await c.restoreFrom(dst)
      step('follow')
      await c.subscribe(await h.conn())
      await level(h)
    } catch (e) {
      // Without a follower the slot would only pile up the home's disk.
      await h.dropSlot().catch(() => undefined)
      throw e
    } finally {
      await d.carry.clean(home, src).catch(() => undefined)
      await d.carry.clean(to, dst).catch(() => undefined)
    }
  }

  /** `home`'s memory over the other machine's. */
  const again = async (home: Side, epoch: number): Promise<'copied'> => {
    const to = otherSide(home)
    await d.ends[to].apply({ version: 1, epoch, self: to, home, copying: true, hold: false })
    await copy(home)
    await d.ends[to].apply({ version: 1, epoch, self: to, home, copying: false, hold: false })
    step('done')
    return 'copied'
  }

  /** The copy cannot write something that came over, and so nothing after it either. */
  const stuck = async (home: MemoryEnd, to: MemoryEnd): Promise<boolean> => {
    const before = await to.applyErrors()
    if (!before) return false
    const at = await home.position()
    const end = now() + STUCK_MS
    while (now() < end) {
      if (await home.reached(at)) return false
      await sleep(POLL_MS * 5)
    }
    return !(await home.reached(at)) && (await to.applyErrors()) - before >= STUCK_ERRORS
  }

  return {
    /**
     * The first time: `from` holds the memory now, the other machine gets it. `from` stays the home. A machine that
     * already is a memory's home is never written over: an empty `from` becomes its copy, otherwise the owner is told.
     */
    async connect(from: Side): Promise<void> {
      const to = otherSide(from)
      const st = (self: Side, copying: boolean): MemoryHome => ({ version: 1, epoch: 1, self, home: from, copying, hold: false })
      const before = await d.ends[from].info()
      if (before.state) throw new LocalizedError('memhome.already')
      const there = (await d.ends[to].info()).state
      if (there && there.home === to && !there.copying) {
        if ((await d.ends[from].counts()).memory_units !== 0) throw new LocalizedError('memhome.twoMemories')
        await again(to, there.epoch)
        return
      }
      await d.ends[to].apply(st(to, true))
      await d.ends[from].apply(st(from, false))
      try {
        await copy(from)
        await d.ends[to].apply(st(to, false))
      } catch (e) {
        // The home is as it was before; the other machine keeps answering from the home once it is reachable.
        await d.ends[from].apply(null).catch(() => undefined)
        throw e
      }
      step('done')
    },

    /** Again, when the copy was away for too long or the versions had differed. */
    async copyAgain(): Promise<void> {
      const s = (await d.ends.mac.info()).state
      if (!s) throw new LocalizedError('memhome.notTwo')
      await copy(s.home)
      const to = otherSide(s.home)
      await d.ends[to].apply({ ...s, self: to, copying: false, hold: false })
      step('done')
    },

    /**
     * The memory's home becomes `to`. Nothing is lost: both hold their writes, the old home stops working on the memory,
     * the copy catches up and is compared; only then does the direction turn. Until the new home is written down
     * (`turned`) every failure puts the old order back.
     */
    async moveTo(to: Side): Promise<void> {
      const from = otherSide(to)
      const [old, fresh] = [d.ends[from], d.ends[to]]
      step('check')
      const [a, b] = await Promise.all([old.info(), fresh.info()])
      if (!a.state || !b.state) throw new LocalizedError('memhome.notTwo')
      if (a.state.home === to && b.state.home === to) return
      if (a.state.home !== from || b.state.home !== from || b.state.copying) throw new LocalizedError('memhome.notReady')
      await d.tunnel()
      await sameVersion(from)
      if (!(await fresh.modelWorks())) throw new LocalizedError('memhome.noModel', { machine: to === 'mac' ? 'Mac' : 'VPS' })
      await fresh.configure()
      // Not while the copy is far behind: the bots would wait for all of it.
      await level(old)
      const epoch = Math.max(a.state.epoch, b.state.epoch)
      const st = (self: Side, home: Side, hold: boolean, e: number): MemoryHome => ({ version: 1, epoch: e, self, home, copying: false, hold })
      let turned = false
      try {
        step('hold')
        await fresh.apply(st(to, from, true, epoch))
        await old.apply(st(from, from, true, epoch))
        step('level')
        await level(old)
        const diff = differences(await old.counts(), await fresh.counts())
        if (diff.length) throw new LocalizedError('memhome.differs', { tables: diff.join(', ') })
        await fresh.raiseSequences(await old.sequences())
        await fresh.addIndexes(await old.indexes())
        step('turn')
        await fresh.unsubscribe()
        await old.dropSlot()
        await fresh.publish()
        await fresh.makeSlot()
        await old.subscribe(await fresh.conn())
        turned = true
        await fresh.apply(st(to, to, false, epoch + 1))
        await old.apply(st(from, to, false, epoch + 1))
      } catch (e) {
        if (!turned) {
          await old.unsubscribe().catch(() => undefined)
          // Both databases are equal and nothing was written since: a new slot goes on exactly from here.
          const back = async (): Promise<void> => {
            await fresh.dropSlot().catch(() => undefined)
            if (!(await fresh.subscribed())) {
              await old.makeSlot()
              await fresh.subscribe(await old.conn())
            }
          }
          await back().catch((x) => console.error('Memory: the copy must be made again:', x instanceof Error ? x.message : x))
          await old.apply(st(from, from, false, epoch)).catch(() => undefined)
          await fresh.apply(st(to, from, false, epoch)).catch(() => undefined)
        }
        throw e
      }
      step('done')
    },

    /**
     * Puts right what a crash, a long absence or an update left: called now and then, and before a switch. Changes
     * nothing when all is well. Returns what it did.
     */
    async heal(): Promise<'nothing' | 'followed' | 'released' | 'copied' | 'update'> {
      const [m, v] = await Promise.all([d.ends.mac.info(), d.ends.vps.info()])
      const s = m.state
      if (!s) return 'nothing'
      if (m.version !== v.version) return 'update'
      // A VPS installed anew.
      if (!v.state) {
        if (s.home !== 'mac') throw new LocalizedError('memhome.homeGone')
        return again('mac', s.epoch)
      }
      const newer = v.state.epoch > s.epoch ? v.state : s
      const epoch = newer.epoch
      const home = newer.home
      const to = otherSide(home)
      const infos = { mac: m, vps: v }
      // Installed anew: it waits for a copy itself. Its empty memory must never go over the one that is left.
      if (infos[home].state?.copying) throw new LocalizedError('memhome.homeGone')
      let did: 'nothing' | 'followed' | 'released' = 'nothing'
      // The home first: it takes the waiting writes as soon as it may.
      if (infos[home].state?.epoch !== epoch || infos[home].state?.home !== home || infos[home].state?.hold) {
        await d.ends[home].apply({ version: 1, epoch, self: home, home, copying: false, hold: false })
        did = 'released'
      }
      const link = await d.ends[home].link()
      const follows = await d.ends[to].subscribed()
      const present = infos[to].state
      if (!link || link.lost || !follows || !present || present.copying || m.schema !== v.schema) return again(home, epoch)
      if (await stuck(d.ends[home], d.ends[to])) return again(home, epoch)
      if (present.epoch !== epoch || present.home !== home || present.hold) {
        await d.ends[to].apply({ version: 1, epoch, self: to, home, copying: false, hold: false })
        did = 'followed'
      }
      await d.ends[to].reconnect(await d.ends[home].conn())
      await d.ends[to].addIndexes(await d.ends[home].indexes())
      return did
    },

    /**
     * The home cannot be reached and the owner takes the copy as it is: what the old home had not sent is lost, and the
     * old home becomes a copy (made again) when it is back. Also for a home that a broken-off switch left held.
     */
    async takeOver(to: Side): Promise<void> {
      const fresh = d.ends[to]
      const s = (await fresh.info()).state
      if (!s || s.copying) throw new LocalizedError('memhome.notReady')
      if (s.home === to && !s.hold) return
      if (!(await fresh.modelWorks())) throw new LocalizedError('memhome.noModel', { machine: to === 'mac' ? 'Mac' : 'VPS' })
      await fresh.unsubscribe()
      // Two up: the other machine may have turned already in a switch whose end this one never heard.
      await fresh.raiseSequences(Object.fromEntries(Object.entries(await fresh.sequences()).map(([n, v]) => [n, v + 100_000])))
      await fresh.publish()
      await fresh.apply({ ...s, home: to, hold: false, epoch: s.epoch + 2 })
      step('done')
    }
  }
}
export type MemoryControl = ReturnType<typeof memoryControl>
