// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { builtinLayout } from '../../main/engine/paths'
import { defaultEngineState } from '../../main/engine/state'
import { decodeError } from '../../shared/i18n/errors'
import type { Exec } from '../exec'
import { pgToolsFromPack } from './pg'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('pgToolsFromPack', () => {
  it('finds pg_dump and pg_restore in the memory pack and calls them on 127.0.0.1 with -Fc and --no-owner', async () => {
    const ud = fs.mkdtempSync(join(os.tmpdir(), 'pg-'))
    dirs.push(ud)
    const layout = builtinLayout(ud)
    const bin = join(layout.runtime('memory-1'), 'pg0', 'pgsql', 'bin')
    fs.mkdirSync(bin, { recursive: true })
    for (const t of ['pg_dump', 'pg_restore']) fs.writeFileSync(join(bin, t), '#!/bin/sh\n', { mode: 0o755 })
    const calls: string[][] = []
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args])
      return { code: 0, stdout: '', stderr: '' }
    }
    const pg = pgToolsFromPack(layout, { ...defaultEngineState(), memory: { active: 'memory-1' } }, exec)
    await pg.dump({ port: 5544, db: 'hindsight', out: '/x/hindsight.dump' })
    await pg.restore({ port: 5544, db: 'hindsight', file: '/x/hindsight.dump' })
    expect(calls).toEqual([
      [join(bin, 'pg_dump'), '-h', '127.0.0.1', '-p', '5544', '-Fc', '--no-owner', '-f', '/x/hindsight.dump', 'hindsight'],
      [join(bin, 'pg_restore'), '-h', '127.0.0.1', '-p', '5544', '--no-owner', '--clean', '--if-exists', '-d', 'hindsight', '/x/hindsight.dump']
    ])
  })

  it('a missing pack or tool is a localized error; a failing tool throws', async () => {
    const ud = fs.mkdtempSync(join(os.tmpdir(), 'pg-'))
    dirs.push(ud)
    const layout = builtinLayout(ud)
    const ok: Exec = async () => ({ code: 0, stdout: '', stderr: '' })
    let err: unknown
    try {
      pgToolsFromPack(layout, defaultEngineState(), ok)
    } catch (e) {
      err = e
    }
    expect(decodeError(err)?.code).toBe('homebase.pgToolsMissing')
    const bin = join(layout.runtime('m'), 'bin')
    fs.mkdirSync(bin, { recursive: true })
    for (const t of ['pg_dump', 'pg_restore']) fs.writeFileSync(join(bin, t), '')
    const pg = pgToolsFromPack(layout, { ...defaultEngineState(), memory: { active: 'm' } }, async () => ({ code: 1, stdout: '', stderr: 'boom' }))
    await expect(pg.dump({ port: 1, db: 'd', out: '/o' })).rejects.toThrow(/boom/)
  })
})

describe('pg0Conn (I5)', () => {
  it('reads the port from the running cluster\'s postmaster.pid, falls back to the env, else pgToolsMissing', async () => {
    const fsm = (await import('node:fs')).default
    const os = (await import('node:os')).default
    const { join: j } = await import('node:path')
    const { pg0Conn } = await import('./pg')
    const d = fsm.mkdtempSync(j(os.tmpdir(), 'pg0-'))
    try {
      expect(() => pg0Conn(d, {})).toThrow(/homebase\.pgToolsMissing/)
      expect(pg0Conn(d, { HERMESAPP_PG_PORT: '5999' })).toEqual({ port: 5999, db: 'hindsight' })
      fsm.mkdirSync(j(d, 'instances', 'hindsight', 'data'), { recursive: true })
      fsm.writeFileSync(j(d, 'instances', 'hindsight', 'data', 'postmaster.pid'), '4242\n/x/data\n1700000000\n5544\n/tmp\n127.0.0.1\n')
      expect(pg0Conn(d, { HERMESAPP_PG_PORT: '5999' })).toEqual({ port: 5544, db: 'hindsight' })
    } finally {
      fsm.rmSync(d, { recursive: true, force: true })
    }
  })
})
