// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import { decodeError } from '../../shared/i18n/errors'
import { createAdmin } from '../admin/admin'
import { EngineHttpError } from '../engine-api/http'
import { readHindsightEnv } from '../engine/builtin-config'
import { builtinLayout, type BuiltinLayout } from '../engine/paths'
import { isolateHome, tempUserData } from '../engine/fixtures'
import { deviceCancel, devicePoll, deviceStart, listProviderChoices, listProviders, saveKeyAndModel, useSubscription, validateKey, PROVIDER_KEY_ENV, RECOMMENDED_PROVIDERS } from './providers'

interface Call {
  method: string
  path: string
  body?: unknown
  query?: Record<string, unknown>
}

/** A fake EngineHttp: routes by `METHOD path`, records every call. A route may be a value, a function or an Error to throw. */
function fakeHttp(routes: Record<string, unknown>) {
  const calls: Call[] = []
  const answer = async (key: string, body?: unknown, query?: Record<string, unknown>) => {
    if (!(key in routes)) throw new EngineHttpError(404, '{"detail":"not found"}')
    const r = routes[key]
    if (r instanceof Error) throw r
    return typeof r === 'function' ? (r as (b: unknown, q: unknown) => unknown)(body, query) : r
  }
  const http = {
    calls,
    get: async <T,>(path: string, query?: Record<string, unknown>): Promise<T> => {
      calls.push({ method: 'GET', path, query })
      return (await answer(`GET ${path}`, undefined, query)) as T
    },
    send: async <T,>(method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<T> => {
      calls.push({ method, path, body, query })
      return (await answer(`${method} ${path}`, body, query)) as T
    }
  }
  return http
}

const OPTIONS = {
  model: '',
  provider: '',
  providers: [
    { slug: 'zai', name: 'Z.ai', models: ['glm-5'] },
    { slug: 'openrouter', name: 'OpenRouter', models: ['openai/gpt-5.5'] },
    { slug: 'anthropic', name: 'Anthropic', models: ['claude-sonnet-5-5', 'claude-haiku-4-5'] },
    { slug: 'openai', name: 'OpenAI', models: ['gpt-5.5'] }
  ]
}

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p
  } catch (e) {
    return decodeError(e)?.code ?? null
  }
  return null
}

describe('listProviders', () => {
  it('recommended first in fixed order, oauth cards included, 404 oauth tolerated', async () => {
    const http = fakeHttp({
      'GET /api/model/options': OPTIONS,
      'GET /api/providers/oauth': { providers: [{ slug: 'nous', name: 'Nous Portal' }, { slug: 'claude-sub', name: 'Claude subscription' }] }
    })
    const cards = await listProviders(http)
    expect(cards.map((c) => c.slug)).toEqual(['anthropic', 'openai', 'openrouter', 'claude-sub', 'nous'])
    expect(cards[0]).toEqual({ slug: 'anthropic', name: 'Anthropic', auth: 'key', recommended: true, keyUrl: 'https://console.anthropic.com/settings/keys' })
    expect(cards.find((c) => c.slug === 'nous')).toEqual({ slug: 'nous', name: 'Nous Portal', auth: 'oauth', recommended: false, keyUrl: null })
    // A provider without a known key env var gets no key card.
    expect(cards.some((c) => c.slug === 'zai')).toBe(false)

    const no = fakeHttp({ 'GET /api/model/options': OPTIONS })
    expect((await listProviders(no)).map((c) => c.slug)).toEqual([...RECOMMENDED_PROVIDERS])
  })

  it('a fresh engine (no provider set up yet) still lists the providers: the unconfigured ones are asked for', async () => {
    // The engine lists only authenticated providers unless include_unconfigured is set.
    const http = fakeHttp({
      'GET /api/model/options': (_b: unknown, q: Record<string, unknown> | undefined) =>
        q?.include_unconfigured === true || q?.include_unconfigured === 'true' ? OPTIONS : { model: '', provider: '', providers: [] }
    })
    expect((await listProviders(http)).map((c) => c.slug)).toEqual([...RECOMMENDED_PROVIDERS])
  })
})

/** A provider that answers every key check with `status`; records what it was asked. */
const provider = (status: number | Error) => {
  const asked: { url: string; headers: Record<string, string> }[] = []
  const fetcher = (async (url: string, init: { headers: Record<string, string> }) => {
    asked.push({ url, headers: init.headers })
    if (status instanceof Error) throw status
    return new Response('{}', { status })
  }) as unknown as typeof fetch
  return { asked, fetcher }
}

describe('validateKey', () => {
  it("the engine's own request shape (EnvVarUpdate: key, value), with the key trimmed", async () => {
    const http = fakeHttp({ 'POST /api/providers/validate': { ok: true, reachable: true, message: '' } })
    await validateKey(http, 'openai-api', '  sk-x\n')
    expect(http.calls).toEqual([{ method: 'POST', path: '/api/providers/validate', body: { key: 'OPENAI_API_KEY', value: 'sk-x' }, query: undefined }])
  })

  it("the engine's answers map to codes; a key it could not check is not accepted", async () => {
    const cases: [unknown, string][] = [
      [{ ok: false, reachable: true, message: 'That API key was rejected.' }, 'onboarding.keyRejected'],
      [{ ok: false, reachable: false, message: 'Could not reach' }, 'onboarding.providerUnreachable'],
      [{ ok: true, reachable: false, message: '' }, 'onboarding.providerUnreachable'],
      [new EngineHttpError(422, '{"input":"sk-x"}'), 'onboarding.providerUnreachable'],
      [new TypeError('fetch failed'), 'onboarding.providerUnreachable']
    ]
    for (const [answer, code] of cases) {
      const http = fakeHttp({ 'POST /api/providers/validate': answer })
      expect(await codeOf(validateKey(http, 'gemini', 'sk-x'))).toBe(code)
    }
  })

  it('providers the engine cannot check are asked directly, each at its own address', async () => {
    const http = fakeHttp({})
    const p = provider(200)
    await validateKey(http, 'anthropic', 'a', p.fetcher)
    await validateKey(http, 'deepseek', 'd', p.fetcher)
    await validateKey(http, 'kimi-coding', 'sk-m', p.fetcher)
    await validateKey(http, 'kimi-coding', ' sk-kimi-c\n', p.fetcher)
    expect(p.asked).toEqual([
      { url: 'https://api.anthropic.com/v1/models', headers: { 'x-api-key': 'a', 'anthropic-version': '2023-06-01' } },
      { url: 'https://api.deepseek.com/models', headers: { authorization: 'Bearer d' } },
      { url: 'https://api.moonshot.ai/v1/models', headers: { authorization: 'Bearer sk-m' } },
      { url: 'https://api.kimi.com/coding/v1/models', headers: { authorization: 'Bearer sk-kimi-c' } }
    ])
    expect(http.calls).toEqual([])
  })

  it('direct answers map to codes', async () => {
    const cases: [number | Error, string | null][] = [
      [401, 'onboarding.keyInvalid'],
      [403, 'onboarding.keyInvalid'],
      [402, 'onboarding.noCredit'],
      [404, 'onboarding.keyRejected'],
      [503, 'onboarding.providerUnreachable'],
      [new TypeError('bad header sk-x'), 'onboarding.providerUnreachable'],
      [429, null]
    ]
    for (const [status, code] of cases) expect(await codeOf(validateKey(fakeHttp({}), 'deepseek', 'sk-x', provider(status).fetcher))).toBe(code)
  })

  it('empty key is refused before any request', async () => {
    const http = fakeHttp({ 'POST /api/providers/validate': { ok: true } })
    expect(await codeOf(validateKey(http, 'openai', ' \n\t'))).toBe('onboarding.keyEmpty')
    expect(http.calls).toEqual([])
  })
})

describe('saveKeyAndModel', () => {
  let layout: BuiltinLayout
  beforeEach(() => {
    isolateHome()
    layout = builtinLayout(tempUserData())
  })

  const routes = () => ({
    'POST /api/providers/validate': { ok: true, reachable: true },
    'PUT /api/env': undefined,
    'GET /api/model/recommended-default': { model: 'claude-sonnet-5-5' },
    'GET /api/model/options': OPTIONS,
    'POST /api/model/set': { ok: true }
  })

  it('saveKeyAndModel sets env, then model, then hindsight.env only when memory is on', async () => {
    const http = fakeHttp(routes())
    const r = await saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: true, fetcher: provider(200).fetcher }, 'anthropic', '  sk-ant-SECRET \n')
    expect(r).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5' })
    expect(http.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'PUT /api/env',
      'GET /api/model/recommended-default',
      'POST /api/model/set'
    ])
    expect(http.calls[0].body).toEqual({ key: PROVIDER_KEY_ENV.anthropic, value: 'sk-ant-SECRET', profile: 'default' })
    expect(http.calls[1].query).toEqual({ provider: 'anthropic' })
    expect(http.calls[2].body).toMatchObject({ scope: 'main', provider: 'anthropic', model: 'claude-sonnet-5-5' })
    expect(fs.statSync(layout.hindsightEnv).mode & 0o777).toBe(0o600)
    expect(readHindsightEnv(layout)).toEqual({ HINDSIGHT_API_LLM_PROVIDER: 'anthropic', HINDSIGHT_API_LLM_MODEL: 'claude-haiku-5-5', HINDSIGHT_API_LLM_API_KEY: 'sk-ant-SECRET' })
    expect(JSON.stringify(r)).not.toContain('SECRET')
  })

  it('LLM bridge core: memory on writes no hindsight.env (Hindsight runs on the engine\' own sign-in)', async () => {
    const { writeEngineState, defaultEngineState } = await import('../engine/state')
    const { join } = await import('node:path')
    const st = defaultEngineState()
    st.core.active = 'e-core-b'
    writeEngineState(layout, st)
    fs.mkdirSync(layout.runtime('e-core-b'), { recursive: true })
    fs.writeFileSync(join(layout.runtime('e-core-b'), 'pack.json'), JSON.stringify({
      id: 'e-core-b', kind: 'core', hermes: { version: '0.23.6', commit: 'fe1a921', entry: 'hermes/bin/hermes', python: 'hermes/venv/bin/python3' },
      plugins: { nissoMemory: 'hermes/hermes-agent/plugins/memory/nisso_memory', llmBridge: true }, audit: { gatewayFleetIsolated: false }, updateMechanism: 'external'
    }))
    const http = fakeHttp(routes())
    await saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: true, fetcher: provider(200).fetcher }, 'anthropic', 'sk-ant-SECRET')
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })

  it('memory off writes no hindsight.env; no recommended default falls back to the first option model', async () => {
    const http = fakeHttp({ ...routes(), 'GET /api/model/recommended-default': new EngineHttpError(404, '') })
    const r = await saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: false }, 'openai', 'sk-o')
    expect(r).toEqual({ provider: 'openai', model: 'gpt-5.5' })
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })

  it('an invalid key stops before anything is saved', async () => {
    const http = fakeHttp({ ...routes(), 'POST /api/providers/validate': { ok: false, reachable: true } })
    expect(await codeOf(saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: true }, 'openai', 'bad'))).toBe('onboarding.keyRejected')
    expect(http.calls.map((c) => c.path)).toEqual(['/api/providers/validate'])
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })

  it("another bot: its own .env, recommendation and model; the main bot's Hindsight is left alone", async () => {
    const http = fakeHttp({ ...routes(), 'GET /api/model/recommended-default': { model: 'deepseek-flash' } })
    const r = await saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: true, fetcher: provider(200).fetcher }, 'deepseek', 'sk-d', 'writer')
    expect(r).toEqual({ provider: 'deepseek', model: 'deepseek-flash' })
    expect(http.calls.map((c) => c.path)).toEqual(['/api/env', '/api/model/recommended-default', '/api/model/set'])
    expect(http.calls[0].body).toEqual({ key: 'DEEPSEEK_API_KEY', value: 'sk-d', profile: 'writer' })
    for (const c of http.calls) expect(c.query?.profile).toBe('writer')
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })

  it("Gemini: an everyday model, not the engine's flagship; the engine's pick when that one is not listed", async () => {
    const withModels = (models: string[]) => fakeHttp({ ...routes(), 'GET /api/model/recommended-default': { model: 'gemini-4-argon' }, 'GET /api/model/options': { model: '', provider: '', providers: [{ slug: 'gemini', name: 'G', models }] } })
    const pick = async (http: ReturnType<typeof fakeHttp>) => (await saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: false }, 'gemini', 'k')).model
    expect(await pick(withModels(['gemini-4-argon', 'gemini-3.8-flash']))).toBe('gemini-3.8-flash')
    expect(await pick(withModels(['gemini-4-argon']))).toBe('gemini-4-argon')
  })

  it('a provider without a key env var is refused', async () => {
    const http = fakeHttp(routes())
    expect(await codeOf(saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: true }, 'nous', 'k'))).toBe('onboarding.providerUnknown')
    expect(http.calls).toEqual([])
  })
})

describe('listProviderChoices (brand cards)', () => {
  const ALL = {
    model: '',
    provider: '',
    providers: [
      { slug: 'anthropic', name: 'Anthropic', models: [] },
      { slug: 'openai-api', name: 'OpenAI API', models: [] },
      { slug: 'openai-codex', name: 'ChatGPT or Codex Subscription', models: [] },
      { slug: 'openrouter', name: 'OpenRouter', models: [] },
      { slug: 'claude-subscription-directsdk-experimental', name: 'Claude Subscription DirectSDK', models: ['claude-sonnet-5-5'] },
      { slug: 'zai', name: 'Z.ai', models: [] }
    ]
  }

  it('three brand cards with the methods the engine offers; the rest under others', async () => {
    const http = fakeHttp({
      'GET /api/model/options': ALL,
      'GET /api/providers/oauth': {
        providers: [
          { id: 'openai-codex', name: 'ChatGPT', flow: 'device_code' },
          { id: 'anthropic', name: 'Anthropic Account', flow: 'external' },
          { id: 'claude-code', name: 'Anthropic OAuth', flow: 'external' },
          { id: 'nous', name: 'Nous Portal', flow: 'device_code' }
        ]
      }
    })
    const r = await listProviderChoices(http)
    expect(r.brands).toEqual([
      { brand: 'claude', subscription: { provider: 'claude-subscription-directsdk-experimental', flow: 'claude-cli' }, key: { provider: 'anthropic', keyUrl: 'https://console.anthropic.com/settings/keys' } },
      { brand: 'openai', subscription: { provider: 'openai-codex', flow: 'device' }, key: { provider: 'openai-api', keyUrl: 'https://platform.openai.com/api-keys' } },
      { brand: 'openrouter', subscription: null, key: { provider: 'openrouter', keyUrl: 'https://openrouter.ai/keys' } }
    ])
    // Brand slugs and Anthropic's own external cards are not repeated below.
    expect(r.others.map((c) => c.slug)).toEqual(['nous'])
    const opt = http.calls.find((c) => c.path === '/api/model/options')!
    expect(opt.query?.include_unconfigured).toBe(true)
  })

  it('Gemini, DeepSeek and Kimi are cards of their own, not repeated below', async () => {
    const http = fakeHttp({ 'GET /api/model/options': { model: '', provider: '', providers: [{ slug: 'kimi-coding', name: 'Kimi', models: [] }, { slug: 'deepseek', name: 'DeepSeek', models: [] }, { slug: 'gemini', name: 'Google', models: [] }] } })
    const r = await listProviderChoices(http)
    expect(r.brands.map((b) => [b.brand, b.subscription, b.key?.provider])).toEqual([
      ['gemini', null, 'gemini'],
      ['deepseek', null, 'deepseek'],
      ['kimi', null, 'kimi-coding']
    ])
    expect(r.others).toEqual([])
  })

  it('a method the engine does not list is not offered; a brand with none is left out', async () => {
    const http = fakeHttp({ 'GET /api/model/options': { model: '', provider: '', providers: [{ slug: 'anthropic', name: 'Anthropic', models: [] }] } })
    const r = await listProviderChoices(http)
    expect(r.brands).toEqual([{ brand: 'claude', subscription: null, key: { provider: 'anthropic', keyUrl: 'https://console.anthropic.com/settings/keys' } }])
  })
})

describe('useSubscription', () => {
  const admin = (calls: unknown[]) => ({
    modelOptions: async () => ({
      model: '',
      provider: '',
      providers: [
        { slug: 'claude-subscription-directsdk-experimental', name: 'C', isCurrent: false, models: ['claude-opus-5-5', 'claude-sonnet-5-5'], usage: [] },
        { slug: 'openai-codex', name: 'O', isCurrent: false, models: ['gpt-5.5-codex'], usage: [] }
      ]
    }),
    setModel: async (...a: unknown[]) => {
      calls.push(a)
      return { ok: true as const }
    },
    setEnvKey: async () => undefined
  })

  it('Claude subscription: Sonnet 5.5 when the plugin lists it, confirmed, on the default profile', async () => {
    const calls: unknown[] = []
    const http = fakeHttp({})
    const r = await useSubscription({ http, admin: admin(calls) as never }, 'claude-subscription-directsdk-experimental')
    expect(r).toEqual({ provider: 'claude-subscription-directsdk-experimental', model: 'claude-sonnet-5-5' })
    expect(calls).toEqual([['claude-subscription-directsdk-experimental', 'claude-sonnet-5-5', true, 'default']])
  })

  it('ChatGPT: the engine recommended default, else the first option model', async () => {
    const calls: unknown[] = []
    const http = fakeHttp({ 'GET /api/model/recommended-default': { model: 'gpt-5.5' } })
    expect(await useSubscription({ http, admin: admin(calls) as never }, 'openai-codex')).toEqual({ provider: 'openai-codex', model: 'gpt-5.5' })
    const none = fakeHttp({})
    expect((await useSubscription({ http: none, admin: admin([]) as never }, 'openai-codex')).model).toBe('gpt-5.5-codex')
  })

  it('any other provider is refused', async () => {
    expect(await codeOf(useSubscription({ http: fakeHttp({}), admin: admin([]) as never }, 'anthropic'))).toBe('onboarding.providerUnknown')
  })
})

describe('device code sign-in', () => {
  it('start, poll and cancel hit the engine endpoints', async () => {
    const http = fakeHttp({
      'POST /api/providers/oauth/openai-codex/start': { session_id: 's1', flow: 'device_code', user_code: 'ABCD-1234', verification_url: 'https://auth.openai.com/codex/device', expires_in: 900 },
      'GET /api/providers/oauth/openai-codex/poll/s1': { session_id: 's1', status: 'approved' },
      'DELETE /api/providers/oauth/sessions/s1': { ok: true }
    })
    expect(await deviceStart(http, 'openai-codex')).toEqual({ sessionId: 's1', userCode: 'ABCD-1234', verificationUrl: 'https://auth.openai.com/codex/device', expiresIn: 900 })
    expect(await devicePoll(http, 'openai-codex', 's1')).toBe('approved')
    expect(http.calls.find((c) => c.path.includes('/poll/'))!.query).toEqual({ wait: 10 })
    await deviceCancel(http, 's1')
    expect(http.calls.some((c) => c.method === 'DELETE')).toBe(true)
  })

  it('only openai-codex; an unknown status reads as error; a session id is a plain token', async () => {
    const http = fakeHttp({ 'GET /api/providers/oauth/openai-codex/poll/s1': { status: 'weird' } })
    expect(await devicePoll(http, 'openai-codex', 's1')).toBe('error')
    expect(await codeOf(deviceStart(http, 'nous'))).toBe('onboarding.providerUnknown')
    expect(await codeOf(devicePoll(http, 'openai-codex', '../x'))).toBe('onboarding.providerUnknown')
  })
})
