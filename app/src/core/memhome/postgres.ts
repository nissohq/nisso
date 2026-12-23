import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { childEnv } from '../../main/engine/env'
import type { BuiltinLayout } from '../../main/engine/paths'
import { LocalizedError } from '../../shared/i18n/errors'
import type { Exec } from '../exec'
import { memoryPg, type MemoryPg } from './pg'

/** `python`: the memory pack's interpreter, relative to `dir`. */
const pg0Bin = (dir: string, python: string): string => {
  const lib = join(dir, python, '..', '..', 'lib')
  const py = fs.readdirSync(lib).find((n) => /^python3\.\d+$/.test(n))
  const bin = join(lib, py ?? '', 'site-packages', 'pg0', 'bin', 'pg0')
  if (!py || !fs.existsSync(bin)) throw new LocalizedError('engine.packInvalid')
  return bin
}

/**
 * This machine's Postgres, started without Hindsight: a copy needs it before there is any memory to answer from. A
 * Hindsight that starts later uses the running one.
 */
export function ownPostgres(o: { layout: BuiltinLayout; packDir: string; python: string; exec: Exec; port: number }): MemoryPg & { start(): Promise<void>; stop(): Promise<void> } {
  const pg = memoryPg({ pg0Dir: o.layout.hindsightPg0, exec: o.exec })
  const env = (password?: string): NodeJS.ProcessEnv => ({ ...childEnv('hindsight', o.layout), ...(password ? { PG0_PASSWORD: password } : {}) })
  const start = async (): Promise<void> => {
    if (fs.existsSync(join(o.layout.hindsightPg0, 'instances', 'hindsight', 'instance.json')) && (await pg.ready())) return
    let password: string
    try {
      password = pg.conn().password
    } catch {
      password = randomBytes(24).toString('hex')
    }
    // `pg0 start` leaves Postgres running and ends; its own output names the password, so only the code is told.
    const code = await new Promise<number | null>((done, fail) => {
      const c = spawn(pg0Bin(o.packDir, o.python), ['start', '--name', 'hindsight', '--port', String(o.port), '-u', 'hindsight', '-n', 'hindsight'], { env: env(password), cwd: o.layout.hindsightHome, stdio: 'ignore' })
      c.on('error', fail)
      c.on('exit', done)
    })
    for (let i = 0; i < 60; i++) {
      if (await pg.ready()) return
      await new Promise((r) => setTimeout(r, 1_000))
    }
    throw new Error(`the memory's database did not start (${code})`)
  }
  const stop = async (): Promise<void> => {
    await o.exec(pg0Bin(o.packDir, o.python), ['stop', '--name', 'hindsight'], { env: env(), timeoutMs: 90_000 })
  }
  return { ...pg, start, stop }
}
