// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { flockLock } from './flock'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'flock-'))
  dirs.push(d)
  return d
}

/** util-linux `flock` as far as the lock needs it: notes its arguments, runs the command (the Mac has none). */
function fakeFlock(log: string): string {
  const bin = tmp()
  fs.writeFileSync(join(bin, 'flock'), `#!/bin/sh\necho "$@" > ${JSON.stringify(log)}\nshift 3\nexec "$@"\n`, { mode: 0o755 })
  return bin
}

describe('B7: the engine cron lock from Node (util-linux flock on <cron dir>/.jobs.lock)', () => {
  it('runs the step while flock holds the engine lock file, and ends it after', async () => {
    const log = join(tmp(), 'args')
    const dir = tmp()
    const ran = await flockLock(dir, () => {
      // Taken by now: flock printed that it holds it.
      expect(fs.readFileSync(log, 'utf8')).toContain(join(dir, '.jobs.lock'))
      return 7
    }, 10, { path: `${fakeFlock(log)}:/bin:/usr/bin` })
    expect(ran).toBe(7)
    expect(fs.readFileSync(log, 'utf8').split(' ').slice(0, 3)).toEqual(['-w', '10', join(dir, '.jobs.lock')])
    // What is left of the step's budget, whole seconds, never under one.
    const log2 = join(tmp(), 'args')
    await flockLock(dir, () => 1, 3.7, { path: `${fakeFlock(log2)}:/bin:/usr/bin` })
    expect(fs.readFileSync(log2, 'utf8').split(' ').slice(0, 2)).toEqual(['-w', '3'])
  })

  it('a step that throws, or a flock that is not there or times out, fails (the engine rule stays)', async () => {
    const dir = tmp()
    await expect(flockLock(dir, () => { throw new Error('boom') }, 10, { path: `${fakeFlock(join(tmp(), 'a'))}:/bin:/usr/bin` })).rejects.toThrow('boom')
    await expect(flockLock(dir, () => 1, 10, { path: tmp() })).rejects.toThrow()
    const bin = tmp()
    fs.writeFileSync(join(bin, 'flock'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    await expect(flockLock(dir, () => 1, 10, { path: `${bin}:/bin:/usr/bin` })).rejects.toThrow(/flock/)
  })
})
