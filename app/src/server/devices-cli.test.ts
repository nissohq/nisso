// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { main } from './cli'
import { newMacDeviceKey } from '../core/auth/keys'

let dir: string
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

async function run(argv: string[], stdin = ''): Promise<{ code: number; out: unknown; err: string }> {
  let out = ''
  let err = ''
  const code = await main(argv, { stdout: (s) => void (out += s), stderr: (s) => void (err += s), env: { HERMESAPP_DATA: dir }, stdin: async () => stdin })
  return { code, out: out ? JSON.parse(out) : null, err }
}

describe('hermesapp-brain devices (spec https pairing §6.3, §6.5)', () => {
  it('add (a Mac over SSH, stdin only), list, revoke, revoke-all, pair-code', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcli-'))
    const key = newMacDeviceKey()
    const machineId = randomUUID()
    const add = await run(['devices', 'add'], JSON.stringify({ name: "Oscar's MacBook", kind: 'mac', machineId, alg: 'ed25519', publicKey: key.publicKey }))
    expect(add.code).toBe(0)
    const { deviceId } = add.out as { deviceId: string }
    expect(deviceId).toMatch(/^[0-9a-f]{16}$/)
    // The same Mac paired again replaces its old entry ("Repair connection").
    const again = await run(['devices', 'add'], JSON.stringify({ name: "Oscar's MacBook", kind: 'mac', machineId, alg: 'ed25519', publicKey: newMacDeviceKey().publicKey }))
    const list = (await run(['devices', 'list'])).out as { devices: { id: string; kind: string }[] }
    expect(list.devices.map((d) => d.id)).toEqual([(again.out as { deviceId: string }).deviceId])
    expect(list.devices[0].kind).toBe('mac')
    // Only a Mac pairs over SSH; a phone uses a code.
    expect((await run(['devices', 'add'], JSON.stringify({ kind: 'phone', alg: 'ed25519', publicKey: key.publicKey, machineId }))).code).toBe(1)
    const code = (await run(['devices', 'pair-code'])).out as { code: string }
    expect(code.code).toMatch(/^[0-9A-Z]{8}$/)
    expect((await run(['devices', 'revoke', list.devices[0].id])).code).toBe(0)
    expect((await run(['devices', 'revoke', list.devices[0].id])).code).toBe(1)
    await run(['devices', 'add'], JSON.stringify({ kind: 'mac', machineId: randomUUID(), alg: 'ed25519', publicKey: key.publicKey }))
    expect((await run(['devices', 'revoke-all'])).out).toEqual({ revoked: 1 })
    const log = fs.readFileSync(path.join(dir, 'auth-log.jsonl'), 'utf8')
    expect(log).toContain('"event":"revoke"')
    expect(log).not.toContain(code.code)
    expect(log).not.toContain(key.publicKey)
  })

  it('reads a 0.3.0 device file: token phones become kind phone with the remote scope', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcli-'))
    fs.writeFileSync(path.join(dir, 'mobile-devices.json'), JSON.stringify({ devices: [{ id: 'aaaaaaaaaaaaaaaa', name: 'iPhone', tokenHash: 'ab'.repeat(32), createdAt: 1, lastSeenAt: 1 }] }))
    const list = (await run(['devices', 'list'])).out as { devices: { kind: string; legacy: boolean }[] }
    expect(list.devices).toEqual([expect.objectContaining({ kind: 'phone', legacy: true })])
  })
})
