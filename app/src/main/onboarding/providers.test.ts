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

describe('validateKey', () => {
  it('key is trimmed', async () => {
    const http = fakeHttp({ 'POST /api/providers/validate': { ok: true } })
    await validateKey(http, 'anthropic', '  sk-ant-x\n')
    expect(http.calls).toEqual([{ method: 'POST', path: '/api/providers/validate', body: { provider: 'anthropic', api_key: 'sk-ant-x' }, query: undefined }])
  })

  it('validation reasons map to codes', async () => {
    const cases: [unknown, string][] = [
      [{ ok: false, reason: 'invalid_key' }, 'onboarding.keyInvalid'],
      [{ ok: false, reason: 'insufficient_credit' }, 'onboarding.noCredit'],
      [{ ok: false, reason: 'unreachable' }, 'onboarding.providerUnreachable'],
      [{ ok: false, reason: 'weird' }, 'onboarding.keyRejected'],
      [new TypeError('fetch failed'), 'onboarding.providerUnreachable']
    ]
    for (const [answer, code] of cases) {
      const http = fakeHttp({ 'POST /api/providers/validate': answer })
      expect(await codeOf(validateKey(http, 'openai', 'sk-x'))).toBe(code)
    }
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
    'POST /api/providers/validate': { ok: true },
    'PUT /api/env': undefined,
    'GET /api/model/recommended-default': { model: 'claude-sonnet-5-5' },
    'GET /api/model/options': OPTIONS,
    'POST /api/model/set': { ok: true }
  })

  it('saveKeyAndModel sets env, then model, then hindsight.env only when memory is on', async () => {
    const http = fakeHttp(routes())
    const r = await saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: true }, 'anthropic', '  sk-ant-SECRET \n')
    expect(r).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5-5' })
    expect(http.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/providers/validate',
      'PUT /api/env',
      'GET /api/model/recommended-default',
      'POST /api/model/set'
    ])
    expect(http.calls[1].body).toEqual({ key: PROVIDER_KEY_ENV.anthropic, value: 'sk-ant-SECRET', profile: 'default' })
    expect(http.calls[2].query).toEqual({ provider: 'anthropic' })
    expect(http.calls[3].body).toMatchObject({ scope: 'main', provider: 'anthropic', model: 'claude-sonnet-5-5' })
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
    await saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: true }, 'anthropic', 'sk-ant-SECRET')
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })

  it('memory off writes no hindsight.env; no recommended default falls back to the first option model', async () => {
    const http = fakeHttp({ ...routes(), 'GET /api/model/recommended-default': new EngineHttpError(404, '') })
    const r = await saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: false }, 'openai', 'sk-o')
    expect(r).toEqual({ provider: 'openai', model: 'gpt-5.5' })
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
  })

  it('an invalid key stops before anything is saved', async () => {
    const http = fakeHttp({ ...routes(), 'POST /api/providers/validate': { ok: false, reason: 'invalid_key' } })
    expect(await codeOf(saveKeyAndModel({ http, admin: createAdmin(http), layout, memory: true }, 'anthropic', 'bad'))).toBe('onboarding.keyInvalid')
    expect(http.calls.map((c) => c.path)).toEqual(['/api/providers/validate'])
    expect(fs.existsSync(layout.hindsightEnv)).toBe(false)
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
