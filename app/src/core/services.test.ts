// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Engine } from '../main/engine/types'
import type { Host } from './host'
import { fileSecretBox } from './secret-box'
import { createCoreServices } from './services'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c()
})

async function fakeServer(): Promise<string> {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/status' || req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ version: '0.0.0-test' }))
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanup.push(() => new Promise<void>((r) => server.close(() => r())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function fakeEngine(base: string, home: string): Engine {
  return {
    mode: 'external',
    owned: false,
    home: () => home,
    profileDir: (p) => join(home, 'profiles', p),
    baseUrl: async () => base,
    hindsight: async () => ({ apiUrl: 'http://127.0.0.1:1', bankId: null }),
    status: () => 'running',
    statusDetail: () => null,
    on: () => () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    restartBackend: async () => undefined,
    version: async () => ({ engine: null, hindsight: null }) as never,
    cli: async () => ({ code: 0, stdout: '', stderr: '' })
  }
}

describe('createCoreServices', () => {
  it('builds against a fake host and a fake engine', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    const notes: { title: string; body: string }[] = []
    const host: Host = {
      kind: 'server',
      notify: (n) => void notes.push(n),
      secretBox: fileSecretBox(join(data, 'secret.key')),
      paths: { data }
    }
    const engine = fakeEngine(await fakeServer(), join(data, 'engine-home'))
    const s = createCoreServices({ host, engine, baseUrl: await engine.baseUrl(), tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })

    for (const k of ['engine', 'baseUrl', 'auth', 'http', 'connection', 'inbox', 'inboxActions', 'asks', 'chat', 'prefs', 'cron', 'discussions'] as const) {
      expect(s[k], k).toBeTruthy()
    }
    expect(s.engine).toBe(engine)
    expect((await s.connection.getState()).server).toBe('up')

    // The state files land under host.paths.data, with today's names.
    s.prefs.set({ briefTime: '07:30' })
    s.inbox.upsertExternal({ key: 'x:1', kind: 'done', title: 't', who: 'w', at: 1 })
    for (const f of ['prefs.json', 'state.json']) expect(fs.existsSync(join(data, f)), f).toBe(true)
  })

  it('the token store seals with the host secret box', async () => {
    const data = fs.mkdtempSync(join(os.tmpdir(), 'core-services-'))
    cleanup.push(() => fs.rmSync(data, { recursive: true, force: true }))
    let sealed = 0
    const box = fileSecretBox(join(data, 'secret.key'))
    const host: Host = {
      kind: 'server',
      notify: () => undefined,
      secretBox: { seal: (p) => (sealed++, box.seal(p)), open: (b) => box.open(b) },
      paths: { data }
    }
    const engine = fakeEngine('http://127.0.0.1:9', data)
    const s = createCoreServices({ host, engine, baseUrl: 'http://127.0.0.1:9', tokenFile: join(data, 'tokens.bin'), isRendererAttentive: () => false })
    s.auth.acceptTokenResponse({ access_token: 'a', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, provider: 'p', user_id: 'u' })
    expect(sealed).toBeGreaterThan(0)
    expect(fs.readFileSync(join(data, 'tokens.bin')).subarray(0, 2).toString()).toBe('v1')
    expect(s.auth.state).toBe('signed-in')
  })
})
