// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { machineId } from '../core/homebase/machine-id'
import { writeHomeState } from '../core/homebase/state'
import { fileSecretBox } from '../core/secret-box'
import { createCoreServices } from '../core/services'
import { openDocStore } from '../core/sync/doc-store'
import { sha256 } from '../core/sync/docs'
import { newPairSecrets, writeHubPair } from '../core/sync/pair'
import type { Engine } from '../main/engine/types'
import { tellBotRenamed } from '../core/sync/guard'
import { hubSide, vpsSelection } from './sync-wiring'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const c of cleanup.splice(0).reverse()) c()
})

it("the questions switch of the Mac reaches the prefs and the engine of the VPS; the VPS's gateway is never gated by an old owner table", async () => {
  const data = fs.mkdtempSync(join(os.tmpdir(), 'hub-side-'))
  cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
  const home = join(data, 'engine-home')
  fs.mkdirSync(join(home, 'profiles'), { recursive: true })
  const engine = {
    ...{ mode: 'builtin', owned: true, home: () => home, profileDir: (p: string) => join(home, 'profiles', p), status: () => 'running', statusDetail: () => null, on: () => () => undefined },
    ...{ hindsight: async () => ({ apiUrl: 'http://127.0.0.1:9', bankId: null }), cli: async () => ({ code: 0, stdout: '', stderr: '' }) }
  } as unknown as Engine
  const box = fileSecretBox(join(data, 'secret.key'))
  writeHubPair(data, box, { macId: 'mac-1', ...newPairSecrets() })
  writeHomeState(join(data, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: machineId(data), since: 0, peers: [] })
  const core = createCoreServices({ host: { kind: 'server', notify: () => undefined, secretBox: box, paths: { data } }, engine, baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })
  const file = join(home, 'nisso-questions.json')
  expect(fs.readFileSync(file, 'utf8')).toBe('{"v":1,"enabled":false}')

  const hub = openDocStore(data)
  cleanup.push(() => hub.close())
  const text = '{"enabled":true}'
  hub.push('mac-1', Date.now(), [{ path: 'bot/default/projects/questions.json', baseRev: 0, sha256: sha256(text), content: Buffer.from(text).toString('base64') }])
  // An older Nisso's hub.db: the Mac owned this bot's Telegram, and the Mac is selected.
  fs.mkdirSync(join(home, 'profiles', 'finder'), { recursive: true })
  const config = 'platforms:\n  telegram:\n    enabled: true\n'
  fs.writeFileSync(join(home, 'profiles', 'finder', 'config.yaml'), config)
  const old = new DatabaseSync(join(data, 'sync', 'hub.db'))
  old.exec(`
    CREATE TABLE machines (id TEXT PRIMARY KEY, kind TEXT NOT NULL, last_seen INTEGER NOT NULL);
    CREATE TABLE gateway (profile TEXT NOT NULL, platform TEXT NOT NULL, owner TEXT NOT NULL, epoch INTEGER NOT NULL, pending_to TEXT, pending_at INTEGER, PRIMARY KEY (profile, platform));
    CREATE TABLE active (id INTEGER PRIMARY KEY CHECK (id = 1), machine TEXT NOT NULL, epoch INTEGER NOT NULL);
    INSERT INTO gateway VALUES ('finder', 'telegram', 'mac-1', 2, NULL, NULL);
    INSERT INTO active VALUES (1, 'mac-1', 3);
    PRAGMA user_version = 1;
  `)
  old.close()
  const side = hubSide({ dataDir: data, core, engine, box })!
  expect('gate' in side).toBe(false)
  side.start()
  cleanup.push(() => side.stop())
  await vi.waitFor(() => expect(core.prefs.get().botsAnswerQuestions).toBe(true), { timeout: 4000 })
  expect(fs.readFileSync(file, 'utf8')).toBe('{"v":1,"enabled":true}')
  // The config sync may write the file in its own form; the platform is still on.
  expect(parse(fs.readFileSync(join(home, 'profiles', 'finder', 'config.yaml'), 'utf8'))).toEqual({ platforms: { telegram: { enabled: true } } })
})

it("the VPS's selection for jobs without a home decides nothing while the Mac's last request was skewed, or the Mac has not talked to it since its update", () => {
  const sel = { machine: 'vps-1', epoch: 4 }
  expect(vpsSelection(sel, 'vps-1', null)).toEqual({ self: true, epoch: 4 })
  expect(vpsSelection({ machine: 'mac-1', epoch: 5 }, 'vps-1', null)).toEqual({ self: false, epoch: 5 })
  expect(vpsSelection({ machine: null, epoch: null }, 'vps-1', null)).toEqual({ self: false, epoch: null })
  for (const skew of ['protocol', 'core', undefined] as const) expect(vpsSelection(sel, 'vps-1', skew)).toEqual({ self: true, epoch: 4, frozen: true })
})

it("the VPS's app MCP entries: a bot that came by sync or got a new name here is told, and flushed after the pass that wrote it", async () => {
  const data = fs.mkdtempSync(join(os.tmpdir(), 'hub-side-'))
  cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
  const home = join(data, 'engine-home')
  fs.mkdirSync(join(home, 'profiles'), { recursive: true })
  const log: string[] = []
  const engine = {
    ...{ mode: 'builtin', owned: true, home: () => home, profileDir: (p: string) => join(home, 'profiles', p), status: () => 'running', statusDetail: () => null, on: () => () => undefined },
    hindsight: async () => ({ apiUrl: 'http://127.0.0.1:9', bankId: null }),
    cli: async (args: string[]) => {
      if (args[0] === 'profile' && args[1] === 'create') fs.mkdirSync(join(home, 'profiles', args[2]))
      return { code: 0, stdout: '', stderr: '' }
    }
  } as unknown as Engine
  const box = fileSecretBox(join(data, 'secret.key'))
  writeHubPair(data, box, { macId: 'mac-1', ...newPairSecrets() })
  writeHomeState(join(data, 'homebase'), { mode: 'shared', homeId: 'h', generation: 1, home: machineId(data), since: 0, peers: [] })
  const core = createCoreServices({ host: { kind: 'server', notify: () => undefined, secretBox: box, paths: { data } }, engine, baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })
  const hub = openDocStore(data)
  cleanup.push(() => hub.close())
  const soul = 'Nova'
  hub.push('mac-1', Date.now(), [{ path: 'bot/nova/SOUL.md', baseRev: 0, sha256: sha256(soul), content: Buffer.from(soul).toString('base64') }])
  const bots = { changed: (b: string) => void log.push(`+ ${b}`), flush: vi.fn(async () => void log.push('flush')) }
  const side = hubSide({ dataDir: data, core, engine, box, bots })!
  side.start()
  cleanup.push(() => side.stop())
  await vi.waitFor(() => expect(log).toContain('+ nova'), { timeout: 4000 })
  await vi.waitFor(() => expect(log.indexOf('flush', log.indexOf('+ nova'))).toBeGreaterThan(0))
  tellBotRenamed('nova', 'nova2')
  expect(log.at(-1)).toBe('+ nova2')
})
