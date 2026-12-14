// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { isolateHome } from '../engine/fixtures'
import { OLD_APP_PORTS, isPidAlive, oldAppRunning } from './old-app'

function oldDirWithLock(target: string | null) {
  const dir = join(isolateHome(), 'old')
  fs.mkdirSync(dir, { recursive: true })
  if (target) fs.symlinkSync(target, join(dir, 'SingletonLock'))
  return dir
}

describe('oldAppRunning', () => {
  it('the ports are the old app defaults', () => {
    expect(OLD_APP_PORTS).toEqual([9781, 9131, 9137, 9782])
  })

  it('a live-pid lock → true', async () => {
    const oldDir = oldDirWithLock('my-mac.local-4242')
    const isPidAlive = vi.fn((pid: number) => pid === 4242)
    expect(await oldAppRunning({ oldDir, isPidAlive, portBusy: async () => false, ports: [1], hostname: 'my-mac.local' })).toBe(true)
    expect(isPidAlive).toHaveBeenCalledWith(4242)
  })

  it('a dead pid and free ports → false', async () => {
    const oldDir = oldDirWithLock('my-mac.local-4242')
    const portBusy = vi.fn(async () => false)
    expect(await oldAppRunning({ oldDir, isPidAlive: () => false, portBusy, ports: [9781, 9131] })).toBe(false)
    expect(portBusy).toHaveBeenCalledTimes(2)
  })

  it('no lock and free ports → false; a garbage lock is ignored', async () => {
    expect(await oldAppRunning({ oldDir: oldDirWithLock(null), isPidAlive: () => true, portBusy: async () => false, ports: [] })).toBe(false)
    expect(await oldAppRunning({ oldDir: oldDirWithLock('nonsense'), isPidAlive: () => true, portBusy: async () => false, ports: [] })).toBe(false)
  })

  it('a busy port → true', async () => {
    const oldDir = oldDirWithLock(null)
    expect(await oldAppRunning({ oldDir, isPidAlive: () => false, portBusy: async (p) => p === 9137, ports: [9781, 9137] })).toBe(true)
  })
})

describe('stale locks (review minor 10)', () => {
  it("a lock from another host is not this Mac's old app", async () => {
    const oldDir = oldDirWithLock('other-mac.local-4242')
    expect(await oldAppRunning({ oldDir, isPidAlive: () => true, portBusy: async () => false, ports: [], hostname: 'my-mac.local' })).toBe(false)
    expect(await oldAppRunning({ oldDir, isPidAlive: () => true, portBusy: async () => false, ports: [], hostname: 'other-mac.local' })).toBe(true)
  })

  it("EPERM (another user's process) is not alive", () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('x'), { code: 'EPERM' }) })
    expect(isPidAlive(1)).toBe(false)
    kill.mockRestore()
  })
})
