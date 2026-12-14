// @vitest-environment node
// Spec §11 (external mode is untouched): with the user's own engine, the memory work changes nothing in ~/.hermes,
// keeps the user's Hindsight config, never installs a pack and never selects a memory provider.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { IPC } from '../../shared/ipc'
import { InboxStore } from '../inbox/store'
import { StateFile } from '../state-file'
import { createExternalEngine } from './external'
import { engineHandlers } from './ipc'
import { builtinLayout } from './paths'
import type { EngineLock } from './lock'
import { fixtureEngineHome, isolateHome, snapshotTree, tempUserData } from './fixtures'

vi.mock('../i18n', () => ({ tMain: (k: string) => k }))

const REF = (id: string) => ({ id, url: `https://example.invalid/${id}.tar`, sha256: 'a'.repeat(64), size: 10 })
const LOCK: EngineLock = {
  schema: 1,
  hermes: { tag: 'v0.23.6', commit: 'fe1a921' },
  hindsight: { version: '0.9.1' },
  python: { hermes: '3.14', hindsight: '3.12' },
  external: { tested: { min: '0.23.0', maxExclusive: '0.25.0' } },
  packs: { 'darwin-arm64': { core: REF('e-0.23.6-1'), memory: REF('e-hs-0.9.1-1'), 'memory-local': REF('e-ml-1') } }
}

/** Every file under `dir` whose text names a memory provider. */
function providerMentions(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/provider:\s*(nisso_memory|hindsight|builtin)|nisso_memory/.test(fs.readFileSync(p, 'utf8'))) out.push(p)
    }
  }
  walk(dir)
  return out
}

describe('external mode memory invariants', () => {
  let HOME: string
  let home: string
  beforeEach(() => {
    HOME = isolateHome()
    home = fixtureEngineHome(HOME)
  })

  const handlers = () => {
    const ud = tempUserData()
    const install = vi.fn(async () => ({ packId: 'x', dir: '/d' }))
    const engine = createExternalEngine({
      home,
      fetch: (async () => new Response(JSON.stringify({ version: '0.23.6' }), { status: 200 })) as unknown as typeof fetch,
      restart: async () => undefined
    })
    const h = engineHandlers({
      engine,
      prefs: { get: () => ({ engine: { memory: 'nisso' as const } }) },
      layout: builtinLayout(ud),
      lock: LOCK,
      inbox: new InboxStore(new StateFile(join(ud, 'state.json')), () => 1_800_000_000),
      openPath: vi.fn(async () => ''),
      send: () => undefined,
      platform: { platform: 'darwin', arch: 'arm64' },
      install
    })
    return { engine, h, install }
  }

  it('the user engine home is unchanged after start/stop/info/view calls', async () => {
    const before = snapshotTree(home)
    const { engine, h } = handlers()
    await engine.start()
    await h[IPC.engineInfo]()
    await engine.version()
    await engine.hindsight('ember')
    engine.profileDir('ember')
    await engine.stop({ graceMs: 1 })
    expect(snapshotTree(home)).toEqual(before)
  })

  it('hindsight() returns the user config', async () => {
    const { engine } = handlers()
    expect(await engine.hindsight()).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'b' })
    expect(await engine.hindsight('ember')).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'e' })
  })

  it('no install is requested, memory-local included', async () => {
    const { h, install } = handlers()
    for (const kinds of [['memory'], ['memory-local'], ['core', 'memory', 'memory-local']]) {
      let code: string | null = null
      try {
        await h[IPC.engineInstall](kinds)
      } catch (e) {
        code = decodeError(e)?.code ?? null
      }
      expect(code).toBe('engine.notBuiltin')
    }
    expect(install).not.toHaveBeenCalled()
  })

  it('no memory.provider is written anywhere', async () => {
    const { engine, h } = handlers()
    await engine.start()
    await h[IPC.engineInfo]()
    await engine.stop({ graceMs: 1 })
    expect(providerMentions(HOME)).toEqual([])
  })
})
