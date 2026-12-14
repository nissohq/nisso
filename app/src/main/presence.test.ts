// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PresenceInfo } from '../shared/ipc'
import { AWAY_S, Presence } from './presence'
import { createPresenceWiring, PRESENCE_TICK_MS } from './presence-wiring'
import { StateFile } from './state-file'

const at = (h: number, m = 0, d = 8) => new Date(2026, 11, d, h, m).getTime() / 1000
const dirs: string[] = []
function file(): StateFile {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-'))
  dirs.push(dir)
  return new StateFile(path.join(dir, 'presence.json'))
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  vi.useRealTimers()
})

function clock(start: number) {
  let t = start
  return { now: () => t, set: (v: number) => void (t = v) }
}

describe('Presence', () => {
  it('the first focus ever is a return', () => {
    const c = clock(at(9))
    expect(new Presence(file(), c.now).focus()).toEqual({ at: at(9), returned: true, since: null })
  })

  it('under 3 h away is no return, 3 h or more is', () => {
    const c = clock(at(9))
    const p = new Presence(file(), c.now)
    p.focus()
    p.seen()
    c.set(at(9) + AWAY_S - 1)
    expect(p.focus().returned).toBe(false)
    p.seen()
    c.set(at(9) + AWAY_S - 1 + AWAY_S)
    expect(p.focus()).toMatchObject({ returned: true, since: at(9) + AWAY_S - 1 })
  })

  it('a new day is a return even after a short break', () => {
    const c = clock(at(23, 50))
    const p = new Presence(file(), c.now)
    p.focus()
    p.seen()
    c.set(at(0, 10, 9))
    expect(p.focus().returned).toBe(true)
  })

  it('lastSeen survives a restart', () => {
    const f = file()
    const c = clock(at(9))
    const a = new Presence(f, c.now)
    a.focus()
    a.seen()
    c.set(at(9, 30))
    const b = new Presence(f, c.now)
    expect(b.focus()).toMatchObject({ returned: false, since: at(9) })
  })

  it('a corrupt lastSeen counts as never seen', () => {
    const f = file()
    f.write({ lastSeen: 'yesterday' })
    expect(new Presence(f, () => at(9)).focus()).toMatchObject({ returned: true, since: null })
  })

  it('I4: the return survives a quick blur/refocus until it is acknowledged', () => {
    const c = clock(at(9))
    const p = new Presence(file(), c.now)
    p.focus()
    p.seen()
    c.set(at(14))
    const ret = p.focus()
    expect(ret.returned).toBe(true)
    p.seen()
    c.set(at(14, 1))
    expect(p.focus().returned).toBe(false) // the push of the refocus
    expect(p.current()).toEqual(ret) // but a freshly mounted card still gets the return
    p.ack(ret.at)
    expect(p.current()?.returned).toBe(false)
  })

  it('an unacknowledged return does not carry over to the next day', () => {
    const c = clock(at(9))
    const p = new Presence(file(), c.now)
    p.focus()
    c.set(at(10))
    p.focus()
    c.set(at(0, 5, 9))
    expect(p.current()?.returned).toBe(false)
  })
})

describe('createPresenceWiring (index.ts glue)', () => {
  function setup(startAt: number, focused = true) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const c = clock(startAt)
    const presence = new Presence(file(), c.now)
    const sent: PresenceInfo[] = []
    const state = { focused, ready: true }
    const w = createPresenceWiring({
      presence: () => (state.ready ? presence : null),
      send: (i) => void sent.push(i),
      windowFocused: () => state.focused
    })
    return { c, presence, sent, w, state }
  }

  it('suspend then resume while focused is a return (no blur event)', () => {
    const { c, sent, w } = setup(at(22))
    w.focus() // the window is in front
    vi.advanceTimersByTime(PRESENCE_TICK_MS) // ticker keeps lastSeen fresh
    w.seen() // suspend
    c.set(at(7, 0, 9)) // wakes 9 h later, window still focused
    w.wake() // resume
    expect(sent.at(-1)).toMatchObject({ returned: true })
  })

  it('unlock right after resume does not close the card (second focus is not a return)', () => {
    const { c, sent, w, presence } = setup(at(22))
    w.focus()
    w.seen()
    c.set(at(7, 0, 9))
    w.wake()
    c.set(at(7, 0, 9) + 5)
    w.wake() // unlock-screen
    expect(sent.at(-1)?.returned).toBe(false)
    expect(presence.current()?.returned).toBe(true) // still pending for the card
  })

  it('wake does nothing while the window is not in front', () => {
    const { sent, w, state } = setup(at(22))
    state.focused = false
    w.wake()
    expect(sent).toEqual([])
  })

  it('the ticker refreshes lastSeen while focused and stops on blur', () => {
    const { c, w, presence } = setup(at(10))
    w.focus()
    c.set(at(10, 1))
    vi.advanceTimersByTime(PRESENCE_TICK_MS)
    w.seen()
    c.set(at(10, 2))
    vi.advanceTimersByTime(5 * PRESENCE_TICK_MS) // stopped: no further seen()
    c.set(at(10, 3))
    expect(presence.focus()).toMatchObject({ since: at(10, 1) })
  })

  it('focus before the services are up is ignored (caught up by wake later)', () => {
    const { sent, w, state } = setup(at(9))
    state.ready = false
    w.focus()
    expect(sent).toEqual([])
    state.ready = true
    w.wake()
    expect(sent).toHaveLength(1)
  })
})
