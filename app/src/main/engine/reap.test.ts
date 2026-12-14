// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { psCommand, processAlive, reapOrphans, type ChildRecord } from './reap'
import { isolateHome } from './fixtures'

let home: string
const started: ChildProcess[] = []
beforeEach(() => {
  home = isolateHome()
})
afterEach(() => {
  for (const c of started.splice(0)) {
    try {
      process.kill(-c.pid!, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
})

const rec = (o: Partial<ChildRecord> & { pgid: number }): ChildRecord => ({ name: 'serve', startedAt: 1, cmd: '/e/bin/hermes serve --port 51001', ...o })

describe('reapOrphans', () => {
  it('signals only an alive group whose command line matches, TERM then KILL', async () => {
    const kills: [number, string][] = []
    const alive = new Set([101, 202])
    const reaped = await reapOrphans([rec({ pgid: 101 }), rec({ pgid: 202 }), rec({ pgid: 303 })], {
      commandOf: (pid) => (pid === 101 ? '/py/python3 /e/bin/hermes serve --port 51001' : pid === 202 ? '/usr/bin/vim notes.txt' : null),
      alive: (pid) => alive.has(pid),
      kill: (pid, sig) => void kills.push([pid, sig]),
      waitMs: 300,
      sleep: async () => undefined
    })
    expect(kills).toEqual([[101, 'SIGTERM'], [101, 'SIGKILL']])
    expect(reaped).toEqual([101])
  })

  it('no SIGKILL when the group ends after SIGTERM', async () => {
    const kills: [number, string][] = []
    let up = true
    await reapOrphans([rec({ pgid: 101 })], {
      commandOf: () => '/e/bin/hermes serve --port 51001',
      alive: () => up,
      kill: (pid, sig) => {
        kills.push([pid, sig])
        up = false
      },
      sleep: async () => undefined
    })
    expect(kills).toEqual([[101, 'SIGTERM']])
  })

  it('never signals an invalid pgid', async () => {
    const kills: unknown[] = []
    await reapOrphans([rec({ pgid: 0 }), rec({ pgid: 1 }), rec({ pgid: process.pid }), rec({ pgid: -5 })], {
      commandOf: () => '/e/bin/hermes serve --port 51001',
      alive: () => true,
      kill: (...a) => void kills.push(a),
      sleep: async () => undefined
    })
    expect(kills).toEqual([])
  })

  it('reaps a real orphan group and leaves an unrelated process alone', async () => {
    const script = join(home, 'sleeper.js')
    fs.writeFileSync(script, 'setInterval(() => {}, 1000)\n')
    const other = join(home, 'other.js')
    fs.writeFileSync(other, 'setInterval(() => {}, 1000)\n')
    const orphan = spawn(process.execPath, [script, '--port', '51001'], { detached: true, stdio: 'ignore' })
    const unrelated = spawn(process.execPath, [other], { detached: true, stdio: 'ignore' })
    started.push(orphan, unrelated)
    await new Promise((r) => setTimeout(r, 300))
    expect(psCommand(orphan.pid!)).toContain(script)
    const reaped = await reapOrphans([
      rec({ pgid: orphan.pid!, cmd: `${process.execPath} ${script} --port 51001` }),
      // A recorded pgid now used by a different command (pid reuse): never signalled.
      rec({ pgid: unrelated.pid!, cmd: `${process.execPath} ${script} --port 51001` })
    ])
    expect(reaped).toEqual([orphan.pid])
    await new Promise((r) => setTimeout(r, 200))
    expect(processAlive(orphan.pid!)).toBe(false)
    expect(processAlive(unrelated.pid!)).toBe(true)
  })
})
