// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StateFile } from '../state-file'
import { macBrain, setBackgroundStop } from './brain-control'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  setBackgroundStop(null)
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('the Mac brain hooks of a move (I5)', () => {
  it('stop ends the background once; read-only freezes the brain files; start asks for a relaunch', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const ud = fs.mkdtempSync(join(os.tmpdir(), 'brain-control-'))
    dirs.push(ud)
    const stop = vi.fn()
    const relaunchLater = vi.fn()
    setBackgroundStop(stop)
    const b = macBrain(ud, { relaunchLater })
    b.startTimers()
    expect(relaunchLater).not.toHaveBeenCalled() // nothing was stopped
    b.stopTimers()
    b.stopTimers()
    expect(stop).toHaveBeenCalledTimes(1)
    const asks = new StateFile(join(ud, 'asks.json'))
    const doc = new StateFile(join(ud, 'doc-history', 'd', 'v.json'))
    const home = new StateFile(join(ud, 'homebase', 'home.json'))
    b.setReadOnly(true)
    asks.write({ asks: [1] })
    doc.write({})
    home.write({ ok: 1 })
    expect(asks.exists()).toBe(false)
    expect(doc.exists()).toBe(false)
    expect(home.exists()).toBe(true) // the homebase state is not a brain file
    b.setReadOnly(false)
    asks.write({ asks: [1] })
    expect(asks.exists()).toBe(true)
    b.startTimers()
    expect(relaunchLater).toHaveBeenCalledTimes(1)
  })
})
