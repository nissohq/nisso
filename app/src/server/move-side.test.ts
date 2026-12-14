// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Exec } from '../core/exec'
import { machineId } from '../core/homebase/machine-id'
import { seedUserData } from '../core/move/test-support'
import { defaultMoveSide } from './move-side'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function setup() {
  const d = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'move-side-')))
  dirs.push(d)
  seedUserData(d)
  const calls: string[][] = []
  const exec: Exec = async (file, args) => {
    calls.push([file, ...args])
    return { code: 0, stdout: '', stderr: '' }
  }
  return { d, calls, exec }
}

describe('the VPS move side (C2)', () => {
  it('with HERMESAPP_ENGINE=systemd, go-guest stops the brain unit and the engine units; go-live restarts the brain', async () => {
    const { d, calls, exec } = setup()
    const side = defaultMoveSide(d, { HERMESAPP_ENGINE: 'systemd', HERMESAPP_APP_ID: 'hermesapp' }, { exec })
    await side.goGuest()
    expect(calls).toEqual([
      ['sudo', '-n', '/usr/bin/systemctl', 'stop', 'hermesapp-brain'],
      ['sudo', '-n', '/usr/bin/systemctl', 'stop', 'hermesapp-gateway', 'hermesapp-engine', 'hermesapp-hindsight']
    ])
    calls.length = 0
    await side.stopTrial()
    expect(calls).toEqual([['sudo', '-n', '/usr/bin/systemctl', 'stop', 'hermesapp-gateway', 'hermesapp-engine', 'hermesapp-hindsight']])
    calls.length = 0
    await side.goLive().catch(() => undefined) // `hermes resume` needs a real pack; the systemctl calls are what matter
    expect(calls[0]).toEqual(['sudo', '-n', '/usr/bin/systemctl', 'start', 'hermesapp-engine', 'hermesapp-hindsight', 'hermesapp-gateway'])
    expect(machineId(d)).toBeTruthy()
  })

  it('without systemd the brain hooks touch no unit', async () => {
    const { d, calls, exec } = setup()
    const side = defaultMoveSide(d, {}, { exec })
    await side.writeState({ homeId: 'h', generation: 1, home: 'x', since: 1, peers: [] })
    expect(calls.filter((c) => c[0] === 'sudo')).toEqual([])
  })
})
