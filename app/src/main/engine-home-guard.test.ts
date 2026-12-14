// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { assertNotEngineHome, ENGINE_HOME_MSG } from './engine-home-guard'

it('rejects ~/.hermes, its children and symlinks into it; allows others', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-')))
  fs.mkdirSync(path.join(home, '.hermes/x'), { recursive: true })
  fs.mkdirSync(path.join(home, 'DEV/p'), { recursive: true })
  fs.symlinkSync(path.join(home, '.hermes/x'), path.join(home, 'DEV/link'))
  for (const p of [path.join(home, '.hermes'), path.join(home, '.hermes/x'), path.join(home, '.hermes/nope/deep'), path.join(home, 'DEV/link')]) {
    expect(() => assertNotEngineHome(p, home)).toThrow(ENGINE_HOME_MSG)
  }
  expect(assertNotEngineHome(path.join(home, 'DEV/p'), home)).toBe(path.join(home, 'DEV/p'))
  expect(() => assertNotEngineHome(path.join(home, '.hermesx'), home)).not.toThrow()
  fs.rmSync(home, { recursive: true, force: true })
})
