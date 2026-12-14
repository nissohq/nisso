// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { conflictPolicy, conflictsIn, watchGatewayLog } from './conflict-watch'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('gateway conflict watch', () => {
  it('finds the Telegram 409 lines', () => {
    expect(conflictsIn('2026-12-12 WARNING gateway: [Telegram] Telegram polling conflict (1/5) — previous session still held open')).toEqual(['telegram'])
    expect(conflictsIn('Conflict: terminated by other getUpdates request; make sure that only one bot instance is running')).toEqual(['telegram'])
    expect(conflictsIn('INFO all fine')).toEqual([])
  })

  it('reads only what was appended since the last look, and starts over after a rotation', () => {
    const home = fs.mkdtempSync(join(os.tmpdir(), 'cw-'))
    dirs.push(home)
    fs.mkdirSync(join(home, 'logs'))
    const log = join(home, 'logs', 'gateway.log')
    fs.writeFileSync(log, '[Telegram] Telegram polling conflict (1/5)\n')
    const seen: string[] = []
    const w = watchGatewayLog({ home, onConflict: (p) => seen.push(p), intervalMs: 60_000 })
    w.check()
    expect(seen).toEqual([])
    fs.appendFileSync(log, 'INFO ok\n[Telegram] Telegram polling conflict (2/5)\n')
    w.check()
    expect(seen).toEqual(['telegram'])
    fs.writeFileSync(log, 'x\n')
    w.check()
    fs.appendFileSync(log, 'terminated by other getUpdates request\n')
    w.check()
    expect(seen).toEqual(['telegram', 'telegram'])
    w.stop()
  })

  it('a non-owner runs a pass; an owner that still sees conflicts after a pass tells the owner', () => {
    let t = 0
    const pass = vi.fn(async () => undefined)
    const tell = vi.fn()
    let owns = false
    const on = conflictPolicy({ ownsPlatform: () => owns, pass, tellOwner: tell, now: () => t, graceMs: 100 })
    on('telegram')
    expect(pass).toHaveBeenCalledTimes(1)
    owns = true
    t = 50
    on('telegram')
    expect(tell).not.toHaveBeenCalled()
    t = 200
    on('telegram')
    expect(tell).toHaveBeenCalledWith('telegram')
  })
})
