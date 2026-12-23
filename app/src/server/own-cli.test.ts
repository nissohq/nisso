// @vitest-environment node
import fs from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { newPairSecrets, writeHubPair } from '../core/sync/pair'
import { isolateHome, tempUserData } from '../main/engine/fixtures'
import { decodeError } from '../shared/i18n/errors'
import { ownCommand } from './own-cli'

beforeEach(() => void isolateHome())
const run = (dataDir: string, op: string, arg: unknown, args: string[] = []) => ownCommand({ dataDir, env: {}, stdin: async () => JSON.stringify(arg), waitMs: 0 }, op, args)
const prefs = (d: string) => JSON.parse(fs.readFileSync(join(d, 'prefs.json'), 'utf8'))

describe('own init', () => {
  it('takes the owner, the language and the memory from the Mac', async () => {
    const d = tempUserData()
    expect(await run(d, 'init', { owner: ' Anna ', language: 'hu', memory: 'hindsight' })).toEqual({ first: true })
    expect(prefs(d)).toMatchObject({ ownerName: 'Anna', language: 'hu', engine: { memory: 'hindsight' } })
  })

  it('the same server added again keeps its owner and language; the memory follows the pack', async () => {
    const d = tempUserData()
    await run(d, 'init', { owner: 'Anna', language: 'hu', memory: 'nisso' })
    expect(await run(d, 'init', { owner: 'Bea', language: 'en', memory: 'hindsight' })).toEqual({ first: false })
    expect(prefs(d)).toMatchObject({ ownerName: 'Anna', language: 'hu', engine: { memory: 'hindsight' } })
  })

  it('nothing here works on a VPS that shares its bots with a Mac', async () => {
    const d = tempUserData()
    writeHub(d)
    for (const op of ['init', 'state', 'bot', 'key']) expect(decodeError(await run(d, op, {}).catch((e) => e))?.code, op).toBe('homebase.ownVpsPaired')
    expect(fs.existsSync(join(d, 'own-setup.json'))).toBe(false)
  })
})

it('an unknown step is no step', async () => {
  const d = tempUserData()
  expect(await run(d, 'frobnicate', {})).toBeNull()
  expect(await run(d, 'state', {}, ['more'])).toBeNull()
})

function writeHub(d: string) {
  writeHubPair(d, { seal: (s) => Buffer.from(s), open: (b) => b.toString() }, { macId: 'mac', ...newPairSecrets() })
}
