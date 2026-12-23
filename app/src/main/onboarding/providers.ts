import type { BrandCard, BrandId, DeviceCodeStart, DeviceCodeStatus, ProviderCard, ProviderChoices } from '../../shared/onboarding'
import { CLAUDE_SUBSCRIPTION_PROVIDER } from '../../shared/admin'
import { LocalizedError } from '../../shared/i18n/errors'
import { AuthRequiredError } from '../engine-api/auth'
import { EngineHttpError, type EngineHttp } from '../engine-api/http'
import { createAdmin } from '../admin/admin'
import { writeHindsightEnv } from '../engine/builtin-config'
import type { BuiltinLayout } from '../engine/paths'
import { CHEAPEST_MODEL } from '../engine/cheap-models'
import { PROVIDER_KEY_ENV } from '../engine/main-model'
import { llmBridgeAvailable } from '../engine/llm-bridge'

type Http = Pick<EngineHttp, 'get' | 'send'>
type Admin = Pick<ReturnType<typeof createAdmin>, 'modelOptions' | 'setModel' | 'setEnvKey'>

/** Own decision (spec §4; open question 1): the three cards shown first. */
export const RECOMMENDED_PROVIDERS = ['anthropic', 'openai', 'openrouter'] as const

export { PROVIDER_KEY_ENV }

export const PROVIDER_KEY_URL: Record<string, string> = {
  anthropic: 'https://console.anthropic.com/settings/keys',
  openai: 'https://platform.openai.com/api-keys',
  'openai-api': 'https://platform.openai.com/api-keys',
  openrouter: 'https://openrouter.ai/keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
  'kimi-coding': 'https://platform.kimi.ai/console/api-keys',
  gemini: 'https://aistudio.google.com/apikey'
}

/** The engine's ChatGPT / Codex subscription (device-code sign-in). */
export const CODEX_PROVIDER = 'openai-codex'
/** Own decision: the Claude subscription's model; Opus burns the plan's allowance much faster. */
export const CLAUDE_SUBSCRIPTION_MODEL = 'claude-sonnet-5-5'

const BRANDS: { brand: BrandId; subscription: BrandCard['subscription']; key: string }[] = [
  { brand: 'claude', subscription: { provider: CLAUDE_SUBSCRIPTION_PROVIDER, flow: 'claude-cli' }, key: 'anthropic' },
  { brand: 'openai', subscription: { provider: CODEX_PROVIDER, flow: 'device' }, key: 'openai-api' },
  { brand: 'openrouter', subscription: null, key: 'openrouter' },
  { brand: 'gemini', subscription: null, key: 'gemini' },
  { brand: 'deepseek', subscription: null, key: 'deepseek' },
  { brand: 'kimi', subscription: null, key: 'kimi-coding' }
]
/** Engine cards that a brand card already covers (Anthropic's own external sign-ins are not offered: spec §Approaches C). */
const COVERED = new Set(['anthropic', 'claude-code', 'openai', 'openai-api', CODEX_PROVIDER, 'openrouter', CLAUDE_SUBSCRIPTION_PROVIDER, 'gemini', 'deepseek', 'kimi-coding'])

/** The cheapest recommended model for the built-in Hindsight's LLM (shared with nisso_memory's side tasks). */
export const HINDSIGHT_LLM_DEFAULTS: Record<string, string> = CHEAPEST_MODEL

type Fetcher = typeof fetch
/** How long one key check may take. */
const CHECK_TIMEOUT_MS = 15_000

/** The engine has no check of its own for these: the app asks the provider for its model list with the key. */
const KEY_CHECKS: Record<string, (key: string) => { url: string; headers: Record<string, string> }> = {
  anthropic: (k) => ({ url: 'https://api.anthropic.com/v1/models', headers: { 'x-api-key': k, 'anthropic-version': '2023-06-01' } }),
  deepseek: (k) => ({ url: 'https://api.deepseek.com/models', headers: { authorization: `Bearer ${k}` } }),
  // A Kimi Code key (`sk-kimi-`) works only on Kimi Code's address, as the engine routes it too.
  'kimi-coding': (k) => ({ url: k.startsWith('sk-kimi-') ? 'https://api.kimi.com/coding/v1/models' : 'https://api.moonshot.ai/v1/models', headers: { authorization: `Bearer ${k}` } })
}

const has = (o: Record<string, string>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
const rank = (slug: string): number => {
  const i = (RECOMMENDED_PROVIDERS as readonly string[]).indexOf(slug)
  return i < 0 ? RECOMMENDED_PROVIDERS.length : i
}

/** OAuth sign-ins the engine offers; a missing endpoint (404) is an empty list. */
async function oauthProviders(http: Http): Promise<{ slug: string; name: string }[]> {
  try {
    const r = await http.get<{ providers?: unknown }>('/api/providers/oauth')
    const list = Array.isArray(r?.providers) ? r.providers : []
    return list
      .map((p) => (p && typeof p === 'object' ? (p as { id?: unknown; slug?: unknown; name?: unknown }) : {}))
      .map((p) => ({ slug: typeof p.id === 'string' ? p.id : typeof p.slug === 'string' ? p.slug : '', name: p.name }))
      .filter((p) => !!p.slug)
      .map((p) => ({ slug: p.slug, name: typeof p.name === 'string' && p.name ? p.name : p.slug }))
  } catch (e) {
    if (e instanceof EngineHttpError && e.status === 404) return []
    throw e
  }
}

/** Key cards for the providers whose key env var the app knows, plus the engine's OAuth cards. Recommended first, then by name. */
export async function listProviders(http: Http, admin?: Pick<Admin, 'modelOptions'>): Promise<ProviderCard[]> {
  const a = admin ?? createAdmin(http)
  // A fresh engine has no provider set up yet: without the unconfigured ones the list would be empty.
  const [options, oauth] = await Promise.all([a.modelOptions('default', { includeUnconfigured: true }), oauthProviders(http)])
  const cards = new Map<string, ProviderCard>()
  for (const p of options.providers) {
    if (!has(PROVIDER_KEY_ENV, p.slug) || cards.has(p.slug)) continue
    cards.set(p.slug, { slug: p.slug, name: p.name || p.slug, auth: 'key', recommended: rank(p.slug) < RECOMMENDED_PROVIDERS.length, keyUrl: has(PROVIDER_KEY_URL, p.slug) ? PROVIDER_KEY_URL[p.slug] : null })
  }
  for (const p of oauth) {
    if (cards.has(p.slug)) continue
    cards.set(p.slug, { slug: p.slug, name: p.name, auth: 'oauth', recommended: false, keyUrl: null })
  }
  return [...cards.values()].sort((x, y) => rank(x.slug) - rank(y.slug) || x.name.localeCompare(y.name))
}

/** The model step's offer: the three brand cards (each method only when the engine lists its provider), then every
 * other key or sign-in card not covered by a brand. */
export async function listProviderChoices(http: Http, admin?: Pick<Admin, 'modelOptions'>): Promise<ProviderChoices> {
  const a = admin ?? createAdmin(http)
  const [options, oauth] = await Promise.all([a.modelOptions('default', { includeUnconfigured: true }), oauthProviders(http)])
  const offered = new Set(options.providers.map((p) => p.slug))
  const brands: BrandCard[] = []
  for (const b of BRANDS) {
    const subscription = b.subscription && offered.has(b.subscription.provider) ? b.subscription : null
    const key = offered.has(b.key) ? { provider: b.key, keyUrl: has(PROVIDER_KEY_URL, b.key) ? PROVIDER_KEY_URL[b.key] : null } : null
    if (subscription || key) brands.push({ brand: b.brand, subscription, key })
  }
  const others = new Map<string, ProviderCard>()
  for (const p of options.providers) {
    if (COVERED.has(p.slug) || !has(PROVIDER_KEY_ENV, p.slug) || others.has(p.slug)) continue
    others.set(p.slug, { slug: p.slug, name: p.name || p.slug, auth: 'key', recommended: false, keyUrl: has(PROVIDER_KEY_URL, p.slug) ? PROVIDER_KEY_URL[p.slug] : null })
  }
  for (const p of oauth) {
    if (COVERED.has(p.slug) || others.has(p.slug)) continue
    others.set(p.slug, { slug: p.slug, name: p.name, auth: 'oauth', recommended: false, keyUrl: null })
  }
  return { brands, others: [...others.values()].sort((x, y) => x.name.localeCompare(y.name)) }
}

const SUBSCRIPTIONS = new Set([CLAUDE_SUBSCRIPTION_PROVIDER, CODEX_PROVIDER])

/** A signed-in subscription provider becomes the bot's model (by default the main bot's) (new sessions). Claude: Sonnet 5.5 when
 * the plugin lists it; ChatGPT: the engine's recommended default; else the provider's first option model. */
export async function useSubscription(d: { http: Http; admin: Pick<Admin, 'modelOptions' | 'setModel'> }, provider: string, profile = 'default'): Promise<{ provider: string; model: string }> {
  if (!SUBSCRIPTIONS.has(provider)) throw new LocalizedError('onboarding.providerUnknown')
  const opt = (await d.admin.modelOptions(profile, { includeUnconfigured: true })).providers.find((p) => p.slug === provider)
  let model = ''
  if (provider === CLAUDE_SUBSCRIPTION_PROVIDER) model = opt?.models.includes(CLAUDE_SUBSCRIPTION_MODEL) ? CLAUDE_SUBSCRIPTION_MODEL : ''
  else {
    try {
      const r = await d.http.get<{ model?: unknown }>('/api/model/recommended-default', { provider })
      if (typeof r?.model === 'string') model = r.model.trim()
    } catch (e) {
      if (e instanceof AuthRequiredError) throw e
    }
  }
  model ||= opt?.models[0] ?? (provider === CLAUDE_SUBSCRIPTION_PROVIDER ? CLAUDE_SUBSCRIPTION_MODEL : '')
  if (!model) throw new LocalizedError('onboarding.modelUnavailable')
  await d.admin.setModel(provider, model, true, profile)
  return { provider, model }
}

const DEVICE_PROVIDERS = new Set([CODEX_PROVIDER])
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const DEVICE_STATUSES = new Set<DeviceCodeStatus>(['pending', 'approved', 'expired', 'error', 'cancelled'])
/** Seconds one poll waits on the engine for a change (its HTTP timeout is 30 s). */
const POLL_WAIT_S = 10

/** The engine's device-code sign-in (ChatGPT): the code and the page to enter it on. */
export async function deviceStart(http: Http, provider: string): Promise<DeviceCodeStart> {
  if (!DEVICE_PROVIDERS.has(provider)) throw new LocalizedError('onboarding.providerUnknown')
  const r = await http.send<{ session_id?: unknown; user_code?: unknown; verification_url?: unknown; expires_in?: unknown }>('POST', `/api/providers/oauth/${provider}/start`, {})
  const sessionId = typeof r?.session_id === 'string' ? r.session_id : ''
  const userCode = typeof r?.user_code === 'string' ? r.user_code : ''
  const verificationUrl = typeof r?.verification_url === 'string' && /^https:\/\//.test(r.verification_url) ? r.verification_url : ''
  if (!SESSION_ID.test(sessionId) || !userCode || !verificationUrl) throw new LocalizedError('onboarding.signInFailed')
  return { sessionId, userCode, verificationUrl, expiresIn: typeof r?.expires_in === 'number' ? r.expires_in : 900 }
}

/** One long poll: the session's status once it leaves `pending` (or after POLL_WAIT_S). */
export async function devicePoll(http: Http, provider: string, sessionId: string): Promise<DeviceCodeStatus> {
  if (!DEVICE_PROVIDERS.has(provider) || !SESSION_ID.test(sessionId)) throw new LocalizedError('onboarding.providerUnknown')
  const r = await http.get<{ status?: unknown }>(`/api/providers/oauth/${provider}/poll/${sessionId}`, { wait: POLL_WAIT_S })
  const st = typeof r?.status === 'string' ? (r.status as DeviceCodeStatus) : 'error'
  return DEVICE_STATUSES.has(st) ? st : 'error'
}

export async function deviceCancel(http: Http, sessionId: string): Promise<void> {
  if (!SESSION_ID.test(sessionId)) return
  try {
    await http.send('DELETE', `/api/providers/oauth/sessions/${sessionId}`)
  } catch {
    // An expired or finished session is gone already.
  }
}

/** Checks a key with the provider: through the engine, or directly where the engine has no check (KEY_CHECKS). The key is
 * trimmed and only passes through. A key that could not be checked is an error too: nothing is saved unchecked. */
export async function validateKey(http: Http, provider: string, key: string, fetcher: Fetcher = fetch): Promise<void> {
  const k = typeof key === 'string' ? key.trim() : ''
  if (!k) throw new LocalizedError('onboarding.keyEmpty')
  if (!has(PROVIDER_KEY_ENV, provider)) throw new LocalizedError('onboarding.providerUnknown')
  if (Object.prototype.hasOwnProperty.call(KEY_CHECKS, provider)) {
    let status: number
    try {
      const { url, headers } = KEY_CHECKS[provider](k)
      const r = await fetcher(url, { headers, redirect: 'error', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
      status = r.status
      void r.body?.cancel().catch(() => undefined)
    } catch {
      // Never pass the error on as-is: a header error could echo the key.
      throw new LocalizedError('onboarding.providerUnreachable')
    }
    if (status === 401 || status === 403) throw new LocalizedError('onboarding.keyInvalid')
    if (status === 402) throw new LocalizedError('onboarding.noCredit')
    if (status >= 500) throw new LocalizedError('onboarding.providerUnreachable')
    // 429: the key is good, the account is only busy.
    if (status >= 400 && status !== 429) throw new LocalizedError('onboarding.keyRejected')
    return
  }
  let r: { ok?: unknown; reachable?: unknown } | undefined
  try {
    r = await http.send<{ ok?: unknown; reachable?: unknown }>('POST', '/api/providers/validate', { key: PROVIDER_KEY_ENV[provider], value: k })
  } catch (e) {
    if (e instanceof AuthRequiredError) throw e
    // Never pass the error on as-is: a server error body could echo the request.
    throw new LocalizedError('onboarding.providerUnreachable')
  }
  if (r?.reachable === false) throw new LocalizedError('onboarding.providerUnreachable')
  if (r?.ok !== true) throw new LocalizedError('onboarding.keyRejected')
}

/** Own decision: where the engine's recommendation is the provider's dearest model, a good everyday one instead. */
const EVERYDAY_MODEL: Record<string, string> = { gemini: 'gemini-3.8-flash' }

async function recommendedModel(http: Http, admin: Admin, provider: string, profile: string): Promise<string> {
  const everyday = has(EVERYDAY_MODEL, provider) ? EVERYDAY_MODEL[provider] : null
  if (everyday && (await admin.modelOptions(profile)).providers.find((p) => p.slug === provider)?.models.includes(everyday)) return everyday
  try {
    const r = await http.get<{ model?: unknown }>('/api/model/recommended-default', profile === 'default' ? { provider } : { provider, profile })
    if (typeof r?.model === 'string' && r.model.trim()) return r.model.trim()
  } catch (e) {
    if (e instanceof AuthRequiredError) throw e
  }
  const opt = (await admin.modelOptions(profile)).providers.find((p) => p.slug === provider)
  const first = opt?.models[0]
  if (!first) throw new LocalizedError('onboarding.modelUnavailable')
  return first
}

/** Built-in only: validate the key, save it into the bot's `.env`, pick the recommended model and, for the main bot with
 * memory on and an older core (no LLM bridge), give the built-in Hindsight the same provider (0600 hindsight.env).
 * Returns no key. */
export async function saveKeyAndModel(
  d: { http: Http; admin: Admin; layout: BuiltinLayout | null; memory: boolean; fetcher?: Fetcher },
  provider: string,
  key: string,
  profile = 'default'
): Promise<{ provider: string; model: string }> {
  await validateKey(d.http, provider, key, d.fetcher)
  const k = key.trim()
  await d.admin.setEnvKey(PROVIDER_KEY_ENV[provider], k, profile)
  const model = await recommendedModel(d.http, d.admin, provider, profile)
  await d.admin.setModel(provider, model, true, profile)
  // A core with the LLM bridge: Hindsight runs on the engine's own sign-in, never on a copy of the key (spec 2026-12-11).
  if (profile === 'default' && d.memory && d.layout && !llmBridgeAvailable(d.layout)) writeHindsightEnv(d.layout, { provider, model: HINDSIGHT_LLM_DEFAULTS[provider] ?? model, apiKey: k })
  return { provider, model }
}
