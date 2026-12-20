// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BACK_HOLD_REASON } from '../core/sync/cron-back-hold'
import { backHoldRelease } from './back-hold-release'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('M-B7e: the brain without its sync side', () => {
  it('releases the held jobs under the engine lock, trying again until none is left', async () => {
    const home = fs.mkdtempSync(join(os.tmpdir(), 'bhr-'))
    dirs.push(home)
    fs.mkdirSync(join(home, 'cron'))
    const file = join(home, 'cron', 'jobs.json')
    fs.writeFileSync(file, JSON.stringify({ jobs: [{ id: 'v1', enabled: false, state: 'paused', paused_reason: BACK_HOLD_REASON }] }))
    let tries = 0
    // The lock is taken elsewhere the first time (flock gives up), free the second.
    const lock = async <T>(_d: string, fn: () => T | Promise<T>): Promise<T> => {
      if (++tries === 1) throw new Error('flock timeout')
      return fn()
    }
    const r = backHoldRelease({ home, profiles: () => ['default'], lock, everyMs: 5, log: () => undefined })
    await r.done
    expect(tries).toBe(2)
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).jobs[0]).toMatchObject({ enabled: true, paused_reason: null })
    r.stop()
  })
})
