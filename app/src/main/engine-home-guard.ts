import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { encodeError } from '../shared/i18n/errors'
import { guardedEngineHomes } from './engine/current'

export const ENGINE_HOME_MSG = encodeError('common.engineHome')

const real = (p: string): string => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }

/** Throws for the engine home itself or anything under it (also through symlinks): ~/.hermes, an absolute HERMES_HOME
 * and, in built-in mode, the engine's home. `home` is injectable for tests. */
export function assertNotEngineHome(p: string, home: string = os.homedir()): string {
  const roots = guardedEngineHomes(home).flatMap((root) => [path.resolve(root), real(root)])
  for (const c of [path.resolve(p), real(p)]) {
    for (const r of roots) {
      const rel = path.relative(r, c)
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) throw new Error(ENGINE_HOME_MSG)
    }
  }
  return p
}
