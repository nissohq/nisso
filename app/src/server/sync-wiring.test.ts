// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { machineId } from '../core/homebase/machine-id'
import { writeHomeState } from '../core/homebase/state'
import { fileSecretBox } from '../core/secret-box'
import { createCoreServices } from '../core/services'
import { openDocStore } from '../core/sync/doc-store'
import { sha256 } from '../core/sync/docs'
import { newPairSecrets, writeHubPair } from '../core/sync/pair'
import type { Engine } from '../main/engine/types'
import { hubSide } from './sync-wiring'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const c of cleanup.splice(0).reverse()) c()
})

it('the questions switch of the Mac reaches the prefs and the engine of the VPS', async () => {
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
  const side = hubSide({ dataDir: data, core, engine, box })!
  side.start()
  cleanup.push(() => side.stop())
  await vi.waitFor(() => expect(core.prefs.get().botsAnswerQuestions).toBe(true), { timeout: 4000 })
  expect(fs.readFileSync(file, 'utf8')).toBe('{"v":1,"enabled":true}')
})
