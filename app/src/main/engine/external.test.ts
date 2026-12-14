// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { decodeError } from '../../shared/i18n/errors'
import { restartDashboard } from '../service'
import { createExternalEngine } from './external'
import { fixtureEngineHome, isolateHome, snapshotTree } from './fixtures'

const healthFetch = (version: unknown) =>
  vi.fn(async () => new Response(JSON.stringify({ status: 'ok', version }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch

describe('external engine', () => {
  let HOME: string
  let home: string
  beforeEach(() => {
    HOME = isolateHome()
    home = fixtureEngineHome(HOME)
  })

  it('is external, not owned and always running', async () => {
    const e = createExternalEngine({ home })
    expect(e.mode).toBe('external')
    expect(e.owned).toBe(false)
    expect(e.home()).toBe(home)
    expect(e.status()).toBe('running')
    expect(e.statusDetail()).toBeNull()
    await e.start()
    await e.stop({ graceMs: 1 })
    expect(e.status()).toBe('running')
    const off = e.on('status', () => {})
    off()
  })

  it('baseUrl reads the ledger', async () => {
    expect(await createExternalEngine({ home }).baseUrl()).toBe('http://127.0.0.1:9555')
    fs.rmSync(join(home, 'spawn-ledger.json'))
    expect(await createExternalEngine({ home }).baseUrl()).toBe('http://127.0.0.1:9119')
  })

  it('profileDir', () => {
    const e = createExternalEngine({ home })
    expect(e.profileDir('default')).toBe(home)
    expect(e.profileDir('')).toBe(home)
    expect(e.profileDir('ember')).toBe(join(home, 'profiles', 'ember'))
  })

  it('hindsight per profile', async () => {
    const e = createExternalEngine({ home })
    expect(await e.hindsight()).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'b' })
    expect(await e.hindsight('default')).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'b' })
    expect(await e.hindsight('ember')).toEqual({ apiUrl: 'http://127.0.0.1:8888', bankId: 'e' })
  })

  it('restartBackend runs the dashboard kickstart', async () => {
    const exec = vi.fn((_f: string, _a: string[], cb: (err: Error | null) => void) => cb(null))
    const e = createExternalEngine({ home, restart: () => restartDashboard(exec as never) })
    await e.restartBackend()
    const uid = process.getuid?.() ?? 501
    expect(exec).toHaveBeenCalledWith('launchctl', ['kickstart', '-k', `gui/${uid}/ai.hermes.dashboard`], expect.any(Function))
  })

  it('version comes from /api/health', async () => {
    const f = healthFetch('v0.23.6+1214.gfe1a921')
    expect(await createExternalEngine({ home, fetch: f }).version()).toEqual({ engine: 'v0.23.6+1214.gfe1a921', hindsight: null })
    expect(f).toHaveBeenCalledWith('http://127.0.0.1:9555/api/health', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(await createExternalEngine({ home, fetch: healthFetch(undefined) }).version()).toEqual({ engine: 'unknown', hindsight: null })
    const down = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    expect(await createExternalEngine({ home, fetch: down }).version()).toEqual({ engine: 'unknown', hindsight: null })
  })

  it('cli is refused', async () => {
    const err = await createExternalEngine({ home }).cli(['--version']).catch((e: unknown) => e)
    expect(decodeError(err)?.code).toBe('engine.cliNotAllowed')
  })

  it('external engine writes nothing', async () => {
    const before = snapshotTree(home)
    expect(Object.keys(before).length).toBeGreaterThan(4)
    const restart = vi.fn(async () => {})
    const e = createExternalEngine({ home, restart, fetch: healthFetch('0.23.6') })
    e.home()
    e.profileDir('ember')
    await e.baseUrl()
    await e.hindsight()
    await e.hindsight('ember')
    e.status()
    e.statusDetail()
    e.on('status', () => {})()
    await e.start()
    await e.stop()
    await e.restartBackend()
    await e.version()
    await e.cli(['status']).catch(() => {})
    expect(restart).toHaveBeenCalledTimes(1)
    expect(snapshotTree(home)).toEqual(before)
  })
})
