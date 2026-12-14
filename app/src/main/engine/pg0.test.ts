// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { builtinLayout, type BuiltinLayout } from './paths'
import { enginePgDataDir, enginePostgresRunning, loopbackPortInUse, pickDbPort, readPostmasterPid, stopEnginePostgres } from './pg0'
import { isolateHome, tempUserData } from './fixtures'

let layout: BuiltinLayout
beforeEach(() => {
  isolateHome()
  layout = builtinLayout(tempUserData())
})

/** A postmaster.pid as postgres writes it: pid, data dir, start time, port, ... */
function writePidFile(pid: number): string {
  const dir = enginePgDataDir(layout)
  fs.mkdirSync(dir, { recursive: true })
  const f = join(dir, 'postmaster.pid')
  fs.writeFileSync(f, `${pid}\n${dir}\n1796930000\n51900\n/tmp\n127.0.0.1\n  1234  5678\nready\n`)
  return f
}

const pgCmd = () => `/x/engine/hindsight/pg0/installation/18.7.0/bin/postgres -D ${enginePgDataDir(layout)} -p 51900`

describe('engine pg0 postgres', () => {
  it('enginePostgresRunning: only a live pid whose command holds the engine data dir', () => {
    expect(enginePostgresRunning(layout)).toBe(false)
    writePidFile(4242)
    expect(enginePostgresRunning(layout, { alive: () => true, commandOf: pgCmd })).toBe(true)
    expect(enginePostgresRunning(layout, { alive: () => false, commandOf: pgCmd })).toBe(false)
    expect(enginePostgresRunning(layout, { alive: () => true, commandOf: () => '/usr/bin/postgres -D /other' })).toBe(false)
  })

  it('the data dir is the hindsight instance under the engine PG0_HOME', () => {
    expect(enginePgDataDir(layout)).toBe(join(layout.hindsightPg0, 'instances', 'hindsight', 'data'))
    expect(readPostmasterPid(enginePgDataDir(layout))).toBeNull()
    writePidFile(4242)
    expect(readPostmasterPid(enginePgDataDir(layout))).toBe(4242)
    fs.writeFileSync(join(enginePgDataDir(layout), 'postmaster.pid'), 'garbage\n')
    expect(readPostmasterPid(enginePgDataDir(layout))).toBeNull()
  })

  it('no postmaster.pid: nothing is signalled', async () => {
    const kills: [number, string][] = []
    expect(await stopEnginePostgres(layout, { killPid: (p, s) => void kills.push([p, s]), alive: () => true, commandOf: pgCmd, sleep: async () => undefined })).toBe('none')
    expect(kills).toEqual([])
  })

  it('fast shutdown (SIGINT, as pg_ctl -m fast) and done once postmaster.pid is gone', async () => {
    const f = writePidFile(4242)
    const kills: [number, string][] = []
    const r = await stopEnginePostgres(layout, {
      killPid: (p, s) => {
        kills.push([p, s])
        if (s === 'SIGINT') fs.rmSync(f)
      },
      alive: () => true,
      commandOf: pgCmd,
      sleep: async () => undefined
    })
    expect(r).toBe('stopped')
    expect(kills).toEqual([[4242, 'SIGINT']])
  })

  it('SIGKILL only as a last resort, after the timeout, on the pid the engine postmaster.pid still names', async () => {
    writePidFile(4242)
    const kills: [number, string][] = []
    const r = await stopEnginePostgres(layout, { killPid: (p, s) => void kills.push([p, s]), alive: () => true, commandOf: pgCmd, sleep: async () => undefined, waitMs: 300 })
    expect(r).toBe('killed')
    expect(kills).toEqual([[4242, 'SIGINT'], [4242, 'SIGKILL']])
  })

  it('a stale postmaster.pid (dead pid, or a pid that is not the engine postgres) is never signalled', async () => {
    writePidFile(4242)
    const kills: [number, string][] = []
    const killPid = (p: number, s: NodeJS.Signals) => void kills.push([p, s])
    expect(await stopEnginePostgres(layout, { killPid, alive: () => false, commandOf: pgCmd, sleep: async () => undefined })).toBe('stale')
    // The pid now belongs to someone else's postgres (another data dir), or to anything else.
    const other = () => '/opt/homebrew/opt/postgresql@17/bin/postgres -D /opt/homebrew/var/postgresql@17'
    expect(await stopEnginePostgres(layout, { killPid, alive: () => true, commandOf: other, sleep: async () => undefined })).toBe('stale')
    expect(await stopEnginePostgres(layout, { killPid, alive: () => true, commandOf: () => null, sleep: async () => undefined })).toBe('stale')
    expect(kills).toEqual([])
  })

  it('loopbackPortInUse sees a listener; pickDbPort skips a port something answers on', async () => {
    const s = net.createServer()
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
    const taken = (s.address() as net.AddressInfo).port
    try {
      expect(await loopbackPortInUse(taken)).toBe(true)
      // pick() said the persisted port was free (a wildcard listener can hide from a 127.0.0.1 bind), but it answers.
      const answers = [taken, 51999]
      const pick = async () => answers.shift() as number
      expect(await pickDbPort(taken, { pick, inUse: async (p) => p === taken })).toBe(51999)
    } finally {
      s.close()
    }
    expect(await pickDbPort(51900, { pick: async (p) => p ?? 1, inUse: async () => false })).toBe(51900)
  })
})
