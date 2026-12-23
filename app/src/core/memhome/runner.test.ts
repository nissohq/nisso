// @vitest-environment node
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { childEnv } from '../../main/engine/env'
import { builtinLayout } from '../../main/engine/paths'
import { SMALL_SERVER } from '../../server/memory-daemon'
import { MemoryRunner } from './runner'
import { writeMemoryHome, type MemoryHome } from './state'

const dir = fs.mkdtempSync(join(os.tmpdir(), 'memrunner-'))
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))
const freePort = () => new Promise<number>((d) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => d(p)) }) })

it('waiting for a copy, Hindsight is off but the database runs: the copy is laid down in it', async () => {
  const log: string[] = []
  const st = (copying: boolean): MemoryHome => ({ version: 1, epoch: 2, self: 'mac', home: 'vps', copying, hold: false })
  const r = new MemoryRunner({
    dataDir: dir, layout: builtinLayout(dir), gatePort: await freePort(), local: () => 'http://127.0.0.1:1', peer: () => 'http://127.0.0.1:1',
    start: async (quiet) => void log.push(`start ${quiet ? 'quiet' : 'working'}`), stop: async () => void log.push('stop'), database: async () => void log.push('database')
  })
  writeMemoryHome(dir, st(false))
  await r.follow()
  writeMemoryHome(dir, st(true))
  await r.follow()
  await r.bounce(async () => void log.push('between'))
  writeMemoryHome(dir, st(false))
  await r.follow()
  await r.close()
  expect(log).toEqual(['start quiet', 'stop', 'database', 'between', 'database', 'start quiet'])
})

it('a server searches with smaller numbers, unless its own file says otherwise', () => {
  const env = (own: Record<string, string>) => childEnv('hindsight', builtinLayout(dir), {}, { ...SMALL_SERVER, ...own })
  expect(env({}).HINDSIGHT_API_RERANKER_MAX_CANDIDATES).toBe('40')
  expect(env({ HINDSIGHT_API_RERANKER_MAX_CANDIDATES: '90' }).HINDSIGHT_API_RERANKER_MAX_CANDIDATES).toBe('90')
})

it('a quiet Hindsight queues nothing by itself', () => {
  const env = childEnv('hindsight', builtinLayout(dir), {}, {}, { quiet: true })
  expect(env).toMatchObject({ HINDSIGHT_API_WORKER_ENABLED: 'false', HINDSIGHT_API_CONSOLIDATION_RECONCILE_INTERVAL_SECONDS: '0', HINDSIGHT_API_MENTAL_MODEL_REFRESH_TICK_SECONDS: '0' })
})
