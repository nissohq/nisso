// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeHomeState } from '../core/homebase/state'
import { machineId } from '../core/homebase/machine-id'
import { newPairSecrets, writeHubPair } from '../core/sync/pair'
import { fileSecretBox } from '../core/secret-box'
import { cronSyncOn } from './cron-sync-on'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('N-R8: does this VPS run the cron sync with a Mac (the start step and the brain ask the same)', () => {
  it('only in shared mode with a pairing whose key opens; a sync side that fails to set up does not change it', () => {
    const d = fs.mkdtempSync(join(os.tmpdir(), 'cso-'))
    dirs.push(d)
    expect(cronSyncOn(d)).toBe(false)
    writeHubPair(d, fileSecretBox(join(d, 'secret.key')), { macId: 'mac-1', ...newPairSecrets() })
    expect(cronSyncOn(d)).toBe(false)
    writeHomeState(join(d, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: machineId(d), since: 0, peers: [] })
    expect(cronSyncOn(d)).toBe(true)
  })
})
