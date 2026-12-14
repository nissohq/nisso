// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { join } from 'node:path'
import { discoverBaseUrl } from '../engine-api/discovery'
import { listProfiles } from '../vault/service'
import { readHindsightConfig } from '../hindsight/client'
import { currentEngine, resetCurrentEngineForTests, setCurrentEngine } from './current'
import { createExternalEngine } from './external'
import { fixtureEngineHome, isolateHome, snapshotTree } from './fixtures'
import { tildify } from './paths'
import { guardedEngineHomes } from './current'
import { isSensitive } from '../files/sensitive'
import { assertNotEngineHome } from '../engine-home-guard'
import type { Engine } from './types'

const builtinAt = (home: string): Engine => ({ ...createExternalEngine({ home }), mode: 'builtin', owned: true })

describe('currentEngine', () => {
  let HOME: string
  beforeEach(() => {
    HOME = isolateHome()
    resetCurrentEngineForTests()
  })
  afterEach(() => resetCurrentEngineForTests())

  it('unset engine is external on the real home', () => {
    expect(currentEngine().mode).toBe('external')
    expect(currentEngine().home()).toBe(join(HOME, '.hermes'))
  })

  it('unset engine follows an absolute HERMES_HOME', () => {
    process.env.HERMES_HOME = join(HOME, 'elsewhere')
    expect(currentEngine().home()).toBe(join(HOME, 'elsewhere'))
  })

  it('setCurrentEngine wins until reset', () => {
    const e = createExternalEngine({ home: '/x/home' })
    setCurrentEngine(e)
    expect(currentEngine()).toBe(e)
    resetCurrentEngineForTests()
    expect(currentEngine().home()).toBe(join(HOME, '.hermes'))
  })

  it('external wiring reads the same ledger and writes nothing', async () => {
    const home = fixtureEngineHome(HOME, 9555)
    const before = snapshotTree(home)
    expect(await discoverBaseUrl()).toBe('http://127.0.0.1:9555')
    expect(await currentEngine().baseUrl()).toBe('http://127.0.0.1:9555')
    expect(await currentEngine().hindsight()).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'b' })
    expect(await readHindsightConfig('ember')).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'e' })
    expect(listProfiles()).toEqual(['default', 'ember'])
    expect(snapshotTree(home)).toEqual(before)
  })

  it('tildify replaces the home prefix only', () => {
    expect(tildify('/Users/u/.x/profiles/ember', '/Users/u')).toBe('~/.x/profiles/ember')
    expect(tildify('/Users/u', '/Users/u')).toBe('~')
    expect(tildify('/Users/uu/a', '/Users/u')).toBe('/Users/uu/a')
    expect(tildify('/opt/a', '/Users/u')).toBe('/opt/a')
  })

  it('protective checks cover ~/.hermes, HERMES_HOME and, in built-in mode, the engine home', () => {
    const own = join(HOME, '.hermes')
    expect(guardedEngineHomes(HOME)).toEqual([own])
    process.env.HERMES_HOME = join(HOME, 'hh')
    expect(guardedEngineHomes(HOME)).toEqual([own, join(HOME, 'hh')])
    delete process.env.HERMES_HOME
    const engineHome = join(HOME, 'ud', 'engine', 'home')
    expect(() => assertNotEngineHome(join(engineHome, 'x'), HOME)).not.toThrow()
    setCurrentEngine(builtinAt(engineHome))
    expect(guardedEngineHomes(HOME)).toEqual([own, engineHome])
    expect(() => assertNotEngineHome(join(engineHome, 'x'), HOME)).toThrow()
    expect(() => assertNotEngineHome(join(own, 'x'), HOME)).toThrow()
  })

  it('sensitive paths include the built-in home secrets only in built-in mode', () => {
    const engineHome = join(HOME, 'ud', 'engine', 'home')
    const probes = [join(engineHome, 'auth.json'), join(engineHome, 'secrets', 'k'), join(engineHome, 'vault', 'v'), join(engineHome, 'profiles', 'ember', 'auth.json')]
    for (const p of probes) expect(isSensitive(p, HOME)).toBe(false)
    setCurrentEngine(builtinAt(engineHome))
    for (const p of probes) expect(isSensitive(p, HOME)).toBe(true)
    expect(isSensitive(join(engineHome, 'config.yaml'), HOME)).toBe(false)
    // The real home's secrets stay protected in both modes.
    expect(isSensitive(join(HOME, '.hermes', 'auth.json'), HOME)).toBe(true)
  })
})
