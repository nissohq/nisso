// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Engine } from '../../main/engine/types'
import { applyHands, handsProfileFile, oldHandsBots, oldHandsOn, removeHands, removeOldTerminal } from './profile'

const O = { macHost: 'anna-mac.tail1234.ts.net', macUser: 'anna', keyFile: '/home/hermesapp/.ssh/hands', localCdpPort: 19222, cdpSecretPath: `/cdp/${'a'.repeat(64)}` }

const CONFIG = `# my bot
model:
  default: claude-opus # the good one
terminal:
  timeout: 60 # seconds
browser:
  headless: true
`

/** What 0.4.0 wrote: a terminal on the Mac over SSH. */
const OLD = CONFIG.replace('  timeout: 60 # seconds\n', '  timeout: 60 # seconds\n  backend: ssh\n  ssh:\n    host: anna-mac.tail1234.ts.net\n    user: anna\n    key_file: /home/hermesapp/.ssh/hands\n')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('hands profile patch', () => {
  it('applies and removes hands keys', () => {
    const on = applyHands(CONFIG, O)
    expect(on).toContain('# my bot')
    expect(on).toContain('# the good one')
    expect(on).toContain('timeout: 60 # seconds')
    expect(on).toContain('headless: true')
    // The terminal stays on the VPS: nothing in the config points a shell at the Mac.
    expect(on).not.toMatch(/ssh|backend|anna/)
    expect(on).toContain(`cdp_url: http://127.0.0.1:19222/cdp/${'a'.repeat(64)}`)
    expect(applyHands(on, O)).toBe(on)
    expect(removeHands(on)).toBe(CONFIG)
    expect(removeHands(CONFIG)).toBe(CONFIG)
    expect(removeHands(applyHands('', O)).trim()).toBe('')
  })

  it('the SSH terminal of 0.4.0 goes away, with or without the browser', () => {
    expect(oldHandsOn(OLD)).toBe(true)
    expect(oldHandsOn(CONFIG)).toBe(false)
    expect(removeOldTerminal(OLD)).toBe(CONFIG)
    expect(removeOldTerminal(CONFIG)).toBe(CONFIG)
    expect(applyHands(OLD, O)).toBe(applyHands(CONFIG, O))
    expect(removeHands(OLD)).toBe(CONFIG)
  })

  it('remove keeps a cdp url that is not ours and a non-ssh backend', () => {
    const other = 'terminal:\n  backend: docker\nbrowser:\n  cdp_url: http://10.0.0.5:9222\n'
    expect(removeHands(other)).toBe(other)
  })

  it('rejects unsafe values', () => {
    expect(() => applyHands(CONFIG, { ...O, macHost: 'evil host' })).toThrow()
    expect(() => applyHands(CONFIG, { ...O, macUser: 'root;rm' })).toThrow()
    expect(() => applyHands(CONFIG, { ...O, keyFile: 'relative/key' })).toThrow()
    expect(() => applyHands(CONFIG, { ...O, localCdpPort: 0 })).toThrow()
    expect(() => applyHands(CONFIG, { ...O, cdpSecretPath: '/x' })).toThrow()
  })

  it('refuses a protected profile', () => {
    const home = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'hands-prof-')))
    dirs.push(home)
    const engineHome = join(home, '.hermes')
    fs.mkdirSync(join(engineHome, 'profiles', 'coder'), { recursive: true })
    const engineAt = (h: string): Engine => ({ mode: 'builtin', home: () => h, profileDir: (p: string) => (p === 'default' ? h : join(h, 'profiles', p)) }) as unknown as Engine
    expect(() => handsProfileFile(engineAt(engineHome), 'coder', { platform: 'linux', home, env: {} })).toThrow(/homebase\.protectedHome/)
    const own = join(home, 'brain', 'engine', 'home')
    expect(handsProfileFile(engineAt(own), 'coder', { platform: 'linux', home, env: {} })).toBe(join(own, 'profiles', 'coder', 'config.yaml'))
    // On the Mac in general: never.
    expect(() => handsProfileFile(engineAt(own), 'coder', { platform: 'darwin', home, env: {} })).toThrow(/homebase\.protectedHome/)
    // The external engine: never.
    expect(() => handsProfileFile({ ...engineAt(own), mode: 'external' } as Engine, 'coder', { platform: 'linux', home, env: {} })).toThrow(/homebase\.externalRefused/)
    expect(() => handsProfileFile(engineAt(own), '../x', { platform: 'linux', home, env: {} })).toThrow()
  })
})

describe('oldHandsBots and shares', () => {
  it('lists no share, keeps a bot called share-anna', () => {
    const home = fs.mkdtempSync(join(os.tmpdir(), 'hands-bots-'))
    dirs.push(home)
    for (const n of ['kira', 'share-anna', 'share-0123456789abcdef']) {
      fs.mkdirSync(join(home, 'profiles', n), { recursive: true })
      fs.writeFileSync(join(home, 'profiles', n, 'config.yaml'), OLD)
    }
    expect(oldHandsBots(home).sort()).toEqual(['kira', 'share-anna'])
  })
})
