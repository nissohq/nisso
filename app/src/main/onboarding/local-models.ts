import { MIN_CONTEXT, WANTED_CONTEXT, type LocalModel, type LocalModelChoice, type LocalServer } from '../../shared/onboarding'
import { LocalizedError } from '../../shared/i18n/errors'
import type { createAdmin } from '../admin/admin'
import type { EngineHttp } from '../engine-api/http'

type Fetcher = typeof fetch
type Json = Record<string, unknown>

const VARIANT = '-nisso-64k'
const DEFAULT_SERVERS = ['http://127.0.0.1:11434', 'http://127.0.0.1:1234']
/** A search must not wait long for a server that is not there; a model on a slow disk may load for minutes. */
const LOOK_MS = 4_000
const LOAD_MS = 300_000

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : [])
const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null)
const headers = (key: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {})

/** The typed address: http unless it says otherwise, without the API path users copy along ("/v1", "/api"). */
function parseAddress(url: string): { root: string; api: string } {
  const raw = String(url ?? '').trim()
  let u: URL
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`)
  } catch {
    throw new LocalizedError('onboarding.localAddress')
  }
  if (!raw || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) throw new LocalizedError('onboarding.localAddress')
  // Local servers often listen on IPv4 only, where "localhost" may first mean IPv6.
  if (u.hostname === 'localhost') u.hostname = '127.0.0.1'
  const path = u.pathname.replace(/\/+$/, '')
  const root = u.origin + path.replace(/\/(api\/v1|api|v1)$/, '')
  return { root, api: path && !/\/api(\/v1)?$/.test(path) ? u.origin + path : `${root}/v1` }
}

const isLoopback = (baseUrl: string): boolean => /^(127(\.\d+){3}|\[::1\]|localhost)$/.test(new URL(baseUrl).hostname)

/** The JSON body of a 200, or the status; null: nothing answers. */
async function ask(f: Fetcher, url: string, key: string, o: { body?: unknown; ms?: number } = {}): Promise<{ status: number; body: Json } | null> {
  try {
    const r = await f(url, {
      method: o.body === undefined ? 'GET' : 'POST',
      headers: { ...headers(key), ...(o.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(o.ms ?? LOOK_MS)
    })
    return { status: r.status, body: obj(await r.json().catch(() => null)) }
  } catch {
    return null
  }
}

const problemOf = (context: number | null, tools: boolean): LocalModel['problem'] => (context !== null && context < MIN_CONTEXT ? 'context' : tools ? null : 'tools')

/** The window set in the model's own settings (Modelfile `num_ctx`), and the most it can take. */
function ollamaContext(show: Json): { set: number | null; max: number | null } {
  const line = /^\s*num_ctx\s+(\d+)\s*$/m.exec(text(show.parameters))
  const max = Object.entries(obj(show.model_info)).find(([k]) => k.endsWith('.context_length'))
  return { set: line ? count(Number(line[1])) : null, max: max ? count(max[1]) : null }
}

async function ollamaModels(f: Fetcher, root: string, key: string, tags: Json[]): Promise<LocalModel[]> {
  const names = tags.map((m) => text(m.name) || text(m.model)).filter((n) => n && !n.endsWith(VARIANT))
  const models = await Promise.all(
    names.map(async (id): Promise<LocalModel | null> => {
      const show = (await ask(f, `${root}/api/show`, key, { body: { model: id } }))?.body ?? {}
      const caps = Array.isArray(show.capabilities) ? show.capabilities : null
      if (caps && !caps.includes('completion')) return null // embeddings only
      const { max } = ollamaContext(show)
      return { id, context: max, problem: problemOf(max, !caps || caps.includes('tools')) }
    })
  )
  return models.filter((m): m is LocalModel => m !== null)
}

const lmModels = (raw: Json[]): LocalModel[] =>
  raw
    .filter((m) => text(m.key) && m.type !== 'embedding' && m.type !== 'embeddings')
    .map((m) => {
      const context = count(m.max_context_length)
      return { id: text(m.key), context, problem: problemOf(context, true) }
    })

const otherModels = (raw: Json[]): LocalModel[] =>
  raw
    .filter((m) => text(m.id))
    .map((m) => {
      const context = count(obj(m.meta).n_ctx) ?? count(m.n_ctx) ?? count(m.max_model_len) ?? count(m.context_length)
      return { id: text(m.id), context, problem: problemOf(context, true) }
    })

/** Which server answers at an address, and its chat models. */
export async function probeLocalServer(url: string, key = '', f: Fetcher = fetch): Promise<LocalServer> {
  const { root, api } = parseAddress(url)
  const k = String(key ?? '').trim()
  // The answers are told apart by their shape: LM Studio answers 200 also for paths it does not know.
  const [ollama, lm] = await Promise.all([ask(f, `${root}/api/tags`, k), ask(f, `${root}/api/v1/models`, k)])
  if (ollama?.status === 200 && Array.isArray(ollama.body.models)) return { kind: 'ollama', baseUrl: root, models: await ollamaModels(f, root, k, list(ollama.body.models)) }
  if (lm?.status === 200 && Array.isArray(lm.body.models)) return { kind: 'lmstudio', baseUrl: root, models: lmModels(list(lm.body.models)) }
  const other = await ask(f, `${api}/models`, k)
  if (other?.status === 200 && Array.isArray(other.body.data)) return { kind: 'other', baseUrl: api, models: otherModels(list(other.body.data)) }
  if ([ollama, lm, other].some((r) => r?.status === 401 || r?.status === 403)) throw new LocalizedError('onboarding.localKey')
  throw new LocalizedError('onboarding.localUnreachable')
}

/** The model servers running on this Mac at their usual addresses. None is not an error. */
export async function findLocalServers(f: Fetcher = fetch, addresses: readonly string[] = DEFAULT_SERVERS): Promise<LocalServer[]> {
  const found = await Promise.all(
    addresses.map((a) =>
      probeLocalServer(a, '', f).catch((e: unknown): LocalServer | null =>
        e instanceof LocalizedError && e.errorCode === 'onboarding.localKey' ? { kind: 'other', baseUrl: a, models: [], locked: true } : null
      )
    )
  )
  return found.filter((s): s is LocalServer => s !== null)
}

/** Ollama serves as many tokens as fit its own default, often far fewer than the model can take, and drops the start of a
 * longer prompt without a word. Only the model's own `num_ctx` is sure, so a model without a large enough one gets a
 * variant with it: the same weights, a second name. */
async function ollamaReady(f: Fetcher, root: string, key: string, model: string): Promise<{ model: string; context: number }> {
  const show = (await ask(f, `${root}/api/show`, key, { body: { model } }))?.body ?? {}
  const { set, max } = ollamaContext(show)
  if (set !== null && set >= MIN_CONTEXT) return { model, context: set }
  // Runs at Ollama's cloud: the window is not this machine's to set.
  if (text(show.remote_host)) return { model, context: max ?? WANTED_CONTEXT }
  const context = Math.min(max ?? WANTED_CONTEXT, WANTED_CONTEXT)
  const name = `${model.slice(model.lastIndexOf('/') + 1).includes(':') ? model : `${model}:latest`}${VARIANT}`
  const r = await ask(f, `${root}/api/create`, key, { body: { model: name, from: model, parameters: { num_ctx: context }, stream: false }, ms: LOAD_MS })
  if (r?.status !== 200 || r.body.error) throw new LocalizedError('onboarding.localVariantFailed')
  return { model: name, context }
}

/** LM Studio's window is chosen when the model is loaded. One loaded by the user is left as it is. */
async function lmStudioReady(f: Fetcher, root: string, key: string, model: string): Promise<number> {
  const entry = list((await ask(f, `${root}/api/v1/models`, key))?.body.models).find((m) => text(m.key) === model)
  const loaded = list(entry?.loaded_instances)
  if (loaded.length) {
    const context = count(obj(loaded[0].config).context_length)
    if (context !== null && context < MIN_CONTEXT) throw new LocalizedError('onboarding.localLoadedSmall')
    return context ?? WANTED_CONTEXT
  }
  const context = Math.min(count(entry?.max_context_length) ?? WANTED_CONTEXT, WANTED_CONTEXT)
  const r = await ask(f, `${root}/api/v1/models/load`, key, { body: { model, context_length: context }, ms: LOAD_MS })
  if (r?.status !== 200 || r.body.error) throw new LocalizedError('onboarding.localLoadFailed')
  return context
}

/** A local model becomes the bot's model (new sessions). */
export async function useLocalModel(
  d: { http: Pick<EngineHttp, 'send'>; admin: Pick<ReturnType<typeof createAdmin>, 'setModel' | 'setEnvKey'>; fetcher?: Fetcher },
  choice: LocalModelChoice,
  profile = 'default'
): Promise<{ provider: string; model: string }> {
  const f = d.fetcher ?? fetch
  const key = String(choice?.key ?? '').trim()
  const server = await probeLocalServer(choice?.baseUrl, key, f)
  const picked = server.models.find((m) => m.id === choice.model)
  if (!picked) throw new LocalizedError('onboarding.localModelGone')
  if (picked.problem) throw new LocalizedError(picked.problem === 'context' ? 'onboarding.localContext' : 'onboarding.localTools')
  const query = profile === 'default' ? undefined : { profile }

  if (server.kind === 'lmstudio') {
    const context = await lmStudioReady(f, server.baseUrl, key, picked.id)
    await d.admin.setEnvKey('LM_BASE_URL', `${server.baseUrl}/v1`, profile)
    if (key) await d.admin.setEnvKey('LM_API_KEY', key, profile)
    await d.admin.setModel('lmstudio', picked.id, true, profile)
    // setModel stored the usual window for the engine's next load; the user's own larger one is kept too.
    if (context !== WANTED_CONTEXT) await d.http.send('PUT', '/api/config', { config: { model_context_length: context } }, query)
    return { provider: 'lmstudio', model: picked.id }
  }

  const ready = server.kind === 'ollama' ? await ollamaReady(f, server.baseUrl, key, picked.id) : { model: picked.id, context: picked.context }
  const here = isLoopback(server.baseUrl)
  // One entry per address: the engine merges into an entry of the same id, and would offer one server's models under another.
  const address = server.baseUrl.replace(/^https?:\/\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const usual = server.kind === 'ollama' && server.baseUrl === DEFAULT_SERVERS[0]
  const id = usual ? 'ollama' : `${here ? 'mac-server' : 'own-server'}-${address}`
  const name = usual ? 'Ollama' : new URL(server.baseUrl).host
  const base_url = server.kind === 'ollama' ? `${server.baseUrl}/v1` : server.baseUrl
  if (key) {
    // The engine keeps a key under the entry's own variable name. The name it would choose itself is not shared with a
    // VPS (ENV_SETTING), so the entry gets one that is, before the key is sent.
    const key_env = `HERMES_CUSTOM_${id.replace(/-/g, '_').toUpperCase()}_API_KEY`
    await d.http.send('PUT', '/api/config', { config: { providers: { [id]: { name, base_url, model: ready.model, key_env, discover_models: false } } } }, query)
  }
  const r = await d.http.send<{ id?: unknown }>(
    'POST',
    '/api/providers/custom-endpoints',
    {
      id,
      name,
      base_url,
      model: ready.model,
      api_key: key,
      ...(ready.context ? { context_length: ready.context } : {}),
      // Only what was made ready here is offered later: the server's other models may have too small a window.
      discover_models: false,
      make_default: true
    },
    query
  )
  return { provider: text(r?.id) || id, model: ready.model }
}
