import { envKeys } from '../../core/sync/docs'
// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { decodeError } from '../../shared/i18n/errors'
import { findLocalServers, probeLocalServer, useLocalModel } from './local-models'

type Answer = (body: Record<string, unknown>, req: http.IncomingMessage) => unknown
const running: http.Server[] = []
afterEach(() => running.splice(0).forEach((s) => s.close()))

/** A real server on this machine; `[status, body]` for anything but a 200. Unknown paths answer as given. */
async function serve(routes: Record<string, Answer>, unknown: [number, unknown] = [404, {}]) {
  const calls: { path: string; body: Record<string, unknown> }[] = []
  const s = http.createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = raw ? JSON.parse(raw) : {}
    calls.push({ path: `${req.method} ${req.url}`, body })
    const r = routes[`${req.method} ${req.url}`]?.(body, req) ?? unknown
    const [status, out] = Array.isArray(r) ? r : [200, r]
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out))
  })
  running.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, calls }
}

const SHOW: Record<string, unknown> = {
  'llama3.2:1b': { capabilities: ['completion', 'tools'], model_info: { 'llama.context_length': 131072 } },
  'big:8b': { capabilities: ['completion', 'tools'], parameters: 'stop "x"\nnum_ctx                        80000', model_info: { 'q.context_length': 262144 } },
  'small:1b': { capabilities: ['completion', 'tools'], model_info: { 'q.context_length': 40960 } },
  'plain:1b': { capabilities: ['completion'], model_info: { 'q.context_length': 131072 } },
  'nomic-embed-text:latest': { capabilities: ['embedding'], model_info: { 'nomic-bert.context_length': 2048 } }
}
const ollama = (names = Object.keys(SHOW), create: unknown = { status: 'success' }) =>
  serve({
    'GET /api/tags': () => ({ models: names.map((name) => ({ name })) }),
    'POST /api/show': (b) => SHOW[String(b.model)] ?? [404, { error: 'not found' }],
    'POST /api/create': () => create
  })

const lmStudio = (loaded: unknown[] = [], load: unknown = { status: 'loaded' }) =>
  serve(
    {
      'GET /api/v1/models': () => ({
        models: [
          { type: 'llm', key: 'qwen/qwen3-8b', max_context_length: 131072, loaded_instances: loaded },
          { type: 'embedding', key: 'nomic', max_context_length: 2048, loaded_instances: [] }
        ]
      }),
      'POST /api/v1/models/load': () => load
    },
    [200, { error: 'Unexpected endpoint or method.' }]
  )

/** The engine's side: what the app sends to it. */
function engine() {
  const sent: unknown[][] = []
  return {
    sent,
    http: { send: async <T,>(...a: unknown[]) => (sent.push(a), { ok: true, id: (a[2] as { id?: string }).id } as T) },
    admin: {
      setModel: async (...a: unknown[]) => (sent.push(['model', ...a]), { ok: true as const }),
      setEnvKey: async (...a: unknown[]) => void sent.push(['env', ...a])
    }
  }
}

const codeOf = async (p: Promise<unknown>): Promise<string | null> => p.then(() => null, (e) => decodeError(e)?.code ?? String(e))

describe('probeLocalServer', () => {
  it('Ollama: chat models with their largest window; the unusable ones say why; embeddings and own variants are left out', async () => {
    const s = await ollama([...Object.keys(SHOW), 'llama3.2:1b-nisso-64k'])
    for (const typed of [s.url, `${s.url}/`, `${s.url}/v1`, `${s.url}/api`, s.url.replace('http://127.0.0.1', 'localhost')])
      expect(await probeLocalServer(typed)).toEqual({
        kind: 'ollama',
        baseUrl: s.url,
        models: [
          { id: 'llama3.2:1b', context: 131072, problem: null },
          { id: 'big:8b', context: 262144, problem: null },
          { id: 'small:1b', context: 40960, problem: 'context' },
          { id: 'plain:1b', context: 131072, problem: 'tools' }
        ]
      })
  })

  it('LM Studio, which answers 200 for unknown paths too', async () => {
    const s = await lmStudio()
    expect(await probeLocalServer(s.url)).toEqual({ kind: 'lmstudio', baseUrl: s.url, models: [{ id: 'qwen/qwen3-8b', context: 131072, problem: null }] })
  })

  it('any other OpenAI-style server, with a key; an unknown window is no problem', async () => {
    const s = await serve({
      'GET /v1/models': (_b, req) => (req.headers.authorization === 'Bearer k' ? { data: [{ id: 'a', max_model_len: 32768 }, { id: 'b', meta: { n_ctx: 70000, n_ctx_train: 131072 } }, { id: 'c' }] } : [401, {}])
    })
    expect(await probeLocalServer(s.url, ' k\n')).toEqual({
      kind: 'other',
      baseUrl: `${s.url}/v1`,
      models: [{ id: 'a', context: 32768, problem: 'context' }, { id: 'b', context: 70000, problem: null }, { id: 'c', context: null, problem: null }]
    })
    expect(await codeOf(probeLocalServer(s.url))).toBe('onboarding.localKey')
  })

  it('a bad address, and one where nothing answers', async () => {
    for (const bad of ['', '   ', 'file:///etc/passwd', 'http://', 'http://u:p@127.0.0.1:1']) expect(await codeOf(probeLocalServer(bad))).toBe('onboarding.localAddress')
    expect(await codeOf(probeLocalServer('http://127.0.0.1:1'))).toBe('onboarding.localUnreachable')
  })
})

it('findLocalServers: only those that answer', async () => {
  const s = await ollama(['llama3.2:1b'])
  expect((await findLocalServers(fetch, ['http://127.0.0.1:1', s.url])).map((x) => x.baseUrl)).toEqual([s.url])
  expect(await findLocalServers(fetch, ['http://127.0.0.1:1'])).toEqual([])
})

describe('useLocalModel', () => {
  it('Ollama: a variant with a window of 65,536 is made, and that is what the bot uses', async () => {
    const s = await ollama()
    const e = engine()
    expect(await useLocalModel(e, { baseUrl: s.url, key: '', model: 'llama3.2:1b' }, 'writer')).toEqual({ provider: `mac-server-${new URL(s.url).host.replace(/[.:]/g, '-')}`, model: 'llama3.2:1b-nisso-64k' })
    expect(s.calls.find((c) => c.path === 'POST /api/create')!.body).toEqual({ model: 'llama3.2:1b-nisso-64k', from: 'llama3.2:1b', parameters: { num_ctx: 65536 }, stream: false })
    expect(e.sent).toEqual([
      ['POST', '/api/providers/custom-endpoints', { id: `mac-server-${new URL(s.url).host.replace(/[.:]/g, '-')}`, name: new URL(s.url).host, base_url: `${s.url}/v1`, model: 'llama3.2:1b-nisso-64k', api_key: '', context_length: 65536, discover_models: false, make_default: true }, { profile: 'writer' }]
    ])
  })

  it("Ollama: a model with a large enough window of its own is used as it is", async () => {
    const s = await ollama()
    const e = engine()
    expect((await useLocalModel(e, { baseUrl: s.url, key: '', model: 'big:8b' })).model).toBe('big:8b')
    expect(s.calls.some((c) => c.path === 'POST /api/create')).toBe(false)
    expect(e.sent[0][2]).toMatchObject({ context_length: 80000 })
  })

  it('nothing is saved when the model cannot be used or prepared', async () => {
    const e = engine()
    const s = await ollama()
    expect(await codeOf(useLocalModel(e, { baseUrl: s.url, key: '', model: 'small:1b' }))).toBe('onboarding.localContext')
    expect(await codeOf(useLocalModel(e, { baseUrl: s.url, key: '', model: 'plain:1b' }))).toBe('onboarding.localTools')
    expect(await codeOf(useLocalModel(e, { baseUrl: s.url, key: '', model: 'gone' }))).toBe('onboarding.localModelGone')
    const old = await ollama(['llama3.2:1b'], [400, { error: 'unsupported' }])
    expect(await codeOf(useLocalModel(e, { baseUrl: old.url, key: '', model: 'llama3.2:1b' }))).toBe('onboarding.localVariantFailed')
    expect(e.sent).toEqual([])
  })

  it('LM Studio: loaded with 65,536 tokens, which the engine keeps for the next load', async () => {
    const s = await lmStudio()
    const e = engine()
    expect(await useLocalModel(e, { baseUrl: s.url, key: 'k', model: 'qwen/qwen3-8b' }, 'writer')).toEqual({ provider: 'lmstudio', model: 'qwen/qwen3-8b' })
    expect(s.calls.find((c) => c.path === 'POST /api/v1/models/load')!.body).toEqual({ model: 'qwen/qwen3-8b', context_length: 65536 })
    expect(e.sent).toEqual([
      ['env', 'LM_BASE_URL', `${s.url}/v1`, 'writer'],
      ['env', 'LM_API_KEY', 'k', 'writer'],
      ['model', 'lmstudio', 'qwen/qwen3-8b', true, 'writer']
    ])
  })

  it('LM Studio: a model the user loaded is not loaded again; with too small a window nothing is saved', async () => {
    const ok = await lmStudio([{ id: 'i', config: { context_length: 100000 } }])
    const e = engine()
    await useLocalModel(e, { baseUrl: ok.url, key: '', model: 'qwen/qwen3-8b' })
    expect(ok.calls.some((c) => c.path.includes('/load'))).toBe(false)
    expect(e.sent.at(-1)![2]).toEqual({ config: { model_context_length: 100000 } })
    const small = await lmStudio([{ id: 'i', config: { context_length: 4096 } }])
    const e2 = engine()
    expect(await codeOf(useLocalModel(e2, { baseUrl: small.url, key: '', model: 'qwen/qwen3-8b' }))).toBe('onboarding.localLoadedSmall')
    const full = await lmStudio([], [500, { error: { message: 'no memory' } }])
    expect(await codeOf(useLocalModel(e2, { baseUrl: full.url, key: '', model: 'qwen/qwen3-8b' }))).toBe('onboarding.localLoadFailed')
    expect(e2.sent).toEqual([])
  })

  it('a server on this machine and one elsewhere get different names: only the first is out of a VPS\'s reach', async () => {
    const s = await serve({ 'GET /v1/models': () => ({ data: [{ id: 'm' }] }) })
    const e = engine()
    expect((await useLocalModel(e, { baseUrl: s.url, key: '', model: 'm' })).provider).toBe(`mac-server-${new URL(s.url).host.replace(/[.:]/g, '-')}-v1`)
    expect(e.sent[0][2]).not.toHaveProperty('context_length')
    const lan = ((url: string, init: RequestInit) => fetch(url.replace('http://10.0.0.5:8000', s.url), init)) as typeof fetch
    expect((await useLocalModel({ ...e, fetcher: lan }, { baseUrl: 'http://10.0.0.5:8000', key: 'k', model: 'm' })).provider).toBe('own-server-10-0-0-5-8000-v1')
    // The key goes under a name that the two machines share.
    const entry = (e.sent.at(-2)![2] as { config: { providers: Record<string, { key_env: string }> } }).config.providers['own-server-10-0-0-5-8000-v1']
    expect(entry.key_env).toBe('HERMES_CUSTOM_OWN_SERVER_10_0_0_5_8000_V1_API_KEY')
    expect([...envKeys(`${entry.key_env}=k`).keys()]).toEqual([entry.key_env])
    expect(e.sent.at(-1)![2]).toMatchObject({ id: 'own-server-10-0-0-5-8000-v1', api_key: 'k' })
  })

  it("Ollama at its usual address keeps the plain name", async () => {
    const answers: Record<string, unknown> = { '/api/tags': { models: [{ name: 'm' }] }, '/api/show': { parameters: 'num_ctx 70000', model_info: { 'x.context_length': 131072 } } }
    const f = (async (url: string) => Response.json(answers[new URL(url).pathname] ?? {})) as unknown as typeof fetch
    const e = engine()
    expect((await useLocalModel({ ...e, fetcher: f }, { baseUrl: 'localhost:11434', key: '', model: 'm' })).provider).toBe('ollama')
    expect(e.sent[0][2]).toMatchObject({ id: 'ollama', name: 'Ollama', context_length: 70000 })
  })

  it('a server that wants a key is found, not reported as missing', async () => {
    const s = await serve({ 'GET /v1/models': () => [401, {}], 'GET /api/v1/models': () => [401, {}], 'GET /api/tags': () => [401, {}] })
    expect(await findLocalServers(fetch, [s.url])).toEqual([{ kind: 'other', baseUrl: s.url, models: [], locked: true }])
  })
})
