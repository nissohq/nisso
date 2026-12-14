import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { loadRelayConfig, relayProfile, saveRelayConfig } from './relay-config'

const dirs: string[] = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'relaycfg-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

it('creates a 0600 file, keeps secrets stable across loads, drops broken entries', () => {
  const d = tmp()
  const c = loadRelayConfig(d, 9178)
  expect(c).toEqual({ port: 9178, profiles: {} })
  const { entry, created } = relayProfile(c, 'mira')
  expect(created).toBe(true)
  expect(entry.secret).toMatch(/^[0-9a-f]{64}$/)
  expect(entry.browserId).toMatch(/^[0-9a-f]{32}$/)
  saveRelayConfig(d, c)
  const again = loadRelayConfig(d, 1)
  expect(again.port).toBe(9178)
  expect(again.profiles.mira).toEqual(entry)
  expect(relayProfile(again, 'mira').created).toBe(false)
  expect(fs.statSync(path.join(d, 'browser-relay.json')).mode & 0o777).toBe(0o600)
  fs.writeFileSync(path.join(d, 'browser-relay.json'), JSON.stringify({ port: 'x', profiles: { bad: { secret: 'short', browserId: 'x' }, mira: entry } }))
  const fixed = loadRelayConfig(d, 9188)
  expect(fixed).toEqual({ port: 9188, profiles: { mira: entry } })
})
