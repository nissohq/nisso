// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { assertBuiltinPath, builtinLayout, realEngineHome } from './paths'
import { isolateHome, tempUserData } from './fixtures'

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn()
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

describe('engine paths', () => {
  let HOME: string
  beforeEach(() => {
    HOME = isolateHome()
  })

  it('realEngineHome honours an absolute HERMES_HOME only', () => {
    expect(realEngineHome('/h', { HERMES_HOME: '/x' })).toBe('/x')
    expect(realEngineHome('/h', { HERMES_HOME: 'rel' })).toBe('/h/.hermes')
    expect(realEngineHome('/h', {})).toBe('/h/.hermes')
  })

  it('layout under a path with spaces', () => {
    const l = builtinLayout(tempUserData())
    expect(l.home.endsWith('engine/home')).toBe(true)
    expect(l.runtime('e-1').endsWith('engine/runtime/e-1')).toBe(true)
    const all = [l.root, l.runtimeDir, l.runtime('e-1'), l.home, l.hindsightPg0, l.hindsightHome, l.hindsightEnv, l.logs, l.stateFile, l.downloadDir, l.backups, l.binDir]
    for (const p of all) expect(p).toContain('Application Support')
    expect(l.hindsightPg0.endsWith('engine/hindsight/pg0')).toBe(true)
    expect(l.stateFile.endsWith('engine/state.json')).toBe(true)
    expect(l.downloadDir.endsWith('engine/.download')).toBe(true)
  })

  it('assertBuiltinPath refuses the real engine, pg0 and LaunchAgents', () => {
    expect(HOME).toBe(process.env.HOME)
    const hostile = builtinLayout(join(HOME, '.hermes', 'x'))
    expect(codeOf(() => assertBuiltinPath(hostile.home, hostile))).toBe('engine.pathOutside')

    const ok = builtinLayout(tempUserData())
    expect(codeOf(() => assertBuiltinPath(ok.home, ok))).toBeNull()
    expect(assertBuiltinPath(join(ok.home, 'a', 'b'), ok).endsWith(join('engine', 'home', 'a', 'b'))).toBe(true)

    fs.mkdirSync(ok.root, { recursive: true })
    fs.mkdirSync(join(HOME, '.pg0'), { recursive: true })
    fs.symlinkSync(join(HOME, '.pg0'), join(ok.root, 'evil'))
    expect(codeOf(() => assertBuiltinPath(join(ok.root, 'evil', 'data'), ok))).toBe('engine.pathOutside')

    // A pg0 / LaunchAgents path or a path outside the root is refused too.
    expect(codeOf(() => assertBuiltinPath(join(HOME, 'Library', 'LaunchAgents', 'x.plist'), ok))).toBe('engine.pathOutside')
    expect(codeOf(() => assertBuiltinPath(join(ok.root, '..', 'other'), ok))).toBe('engine.pathOutside')
  })

  it('assertBuiltinPath refuses an inherited absolute HERMES_HOME, even inside the engine root', () => {
    const ok = builtinLayout(tempUserData())
    const inherited = join(ok.root, 'inherited-engine')
    process.env.HERMES_HOME = inherited
    expect(codeOf(() => assertBuiltinPath(join(inherited, 'config.yaml'), ok))).toBe('engine.pathOutside')
    expect(codeOf(() => assertBuiltinPath(ok.home, ok))).toBeNull()
    // With HERMES_HOME set elsewhere, ~/.hermes is still refused (a userData under it is hostile).
    process.env.HERMES_HOME = join(HOME, 'elsewhere')
    const hostile = builtinLayout(join(HOME, '.hermes', 'ud'))
    expect(codeOf(() => assertBuiltinPath(hostile.home, hostile))).toBe('engine.pathOutside')
  })

  it('the layout has a snapshots dir inside the root', () => {
    const l = builtinLayout(tempUserData())
    expect(l.snapshots.endsWith('engine/snapshots')).toBe(true)
  })
})
