import { basename, isAbsolute, join } from 'node:path'
import { parse, stringify } from 'yaml'
import { CLAUDE_SUBSCRIPTION_PROVIDER } from '../../shared/admin'
import { APP_NAMES } from '../../shared/coexist'
import { PREDECESSOR_APP_MCP } from '../../shared/legacy-names'
import { LocalizedError } from '../../shared/i18n/errors'
import { SHARE_PROFILE, toolsOf, type Share } from '../../shared/sharing'
import { GUEST_MCP_SERVER, GUEST_MCP_TIMES } from '../../shared/sharing-protocol'

// The files of a share's engine profile. Everything in them is written here by name: of the source bot's settings only
// what is listed below gets in, so a new engine setting stays out until somebody looks at it. Key names: the engine v0.23.6.

export interface RenderedShare {
  config: string
  env: string
  soul: string
  shareJson: string
  /** Null without a folder. */
  jailJson: string | null
}

export interface ShareSource {
  configYaml: string
  env: Record<string, string>
  /** The source bot's home, and its id in the memory. */
  home: string
  agentId: string
  soul: string
  /** The environment variables the model's key is in. Also those the model section names by `${…}` or `key_env`. */
  modelKeyNames: string[]
  /** The id of the source's memory database; null when it has none yet. */
  memoryDbId: string | null
  /** With Hindsight memory: the source's bank, instead of the database. */
  memoryBank?: string | null
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json }
type Obj = { [key: string]: Json }

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const own = (o: Obj, key: string): Json | undefined => (Object.hasOwn(o, key) ? o[key] : undefined)
const obj = (o: Obj, key: string): Obj => {
  const v = own(o, key)
  return isObj(v) ? v : {}
}
/** As the engine reads a name in its config. */
const word = (v: Json | undefined): string => (v === undefined || v === null || isObj(v) ? '' : String(v).trim().toLowerCase())

/** The source's config, as the engine's YAML 1.1 reader sees it (there `off` is a boolean). */
function readConfig(text: string): Obj {
  try {
    const config: unknown = parse(text, { version: '1.1', logLevel: 'error' }) ?? {}
    // A round trip through JSON, so that no date or other object of YAML's gets any further.
    const plain: unknown = JSON.parse(JSON.stringify(config))
    if (!isObj(plain)) throw new Error('not a mapping')
    return plain
  } catch {
    throw new LocalizedError('sharing.sourceConfig')
  }
}

// --- the model

/** The engine's own providers and their other names, one per line. Their turns run in the engine's own tool loop, where the
 * engine's plugin sees every call. Not here, so refused: `copilot-acp` and its kin (an ACP agent runs its own tools),
 * `moa` (it names other models), and what a plugin brings. But for the one that the app ships: it starts Claude Code with no
 * tools of its own (`--tools ''`, and an MCP server that refuses every call), and the engine runs what the model asks for. */
const PROVIDERS = `
actual actual-computer actualcomputer aci
ai-gateway vercel vercel-ai-gateway ai_gateway aigateway
alibaba dashscope alibaba-cloud qwen-dashscope aliyun
alibaba-cn dashscope-cn alibaba-cloud-cn
alibaba-coding-plan alibaba_coding alibaba-coding dashscope-coding
alibaba-coding-plan-cn alibaba-coding-cn dashscope-coding-cn
alibaba-token-plan dashscope-token-plan
alibaba-token-plan-cn
anthropic claude claude-oauth claude-code
arcee arcee-ai arceeai
auto
azure-foundry azure azure-ai-foundry azure-ai
bedrock aws aws-bedrock amazon-bedrock amazon
commandcode commandcode-chat
commandcode-anthropic commandcode-claude
custom ollama local vllm llamacpp llama.cpp llama-cpp
deepinfra deep-infra deepinfra-ai
deepseek deepseek-chat deep-seek
fireworks fireworks-ai fw
gemini google google-gemini google-ai-studio
gmi gmi-cloud gmicloud
huggingface hf hugging-face huggingface-hub
kilocode kilo-code kilo kilo-gateway
kimi-coding kimi kimi-for-coding moonshot
kimi-coding-cn kimi-cn moonshot-cn
lmstudio lm-studio lm_studio
meta-ai meta muse muse-spark model-api msl
minimax mini-max
minimax-cn minimax-china minimax_cn
minimax-oauth minimax_oauth minimax-portal minimax-global minimax-oauth-io
nebius-token-factory nebius
nous nous-portal nousresearch
novita novita-ai novitaai
nvidia nvidia-nim nim build-nvidia nemotron
ollama-cloud ollama_cloud
openai
openai-api
openai-codex codex openai_codex chatgpt chatgpt-codex
opencode-go opencode_go go opencode-go-sub
opencode-zen opencode opencode_zen zen
openrouter or
qwen-oauth qwen qwen-portal qwen-cli
router ramp-router ramp router.com
solstice
stepfun step stepfun-coding-plan
tencent-tokenhub tencent tokenhub tencent-cloud tencentmaas
tencent-tokenplan tokenplan tencent-lkeap
upstage solar
vertex google-vertex vertex-ai gcp-vertex vertexai
xai grok x-ai x.ai
xai-oauth x-ai-oauth grok-oauth xai-grok-oauth
xiaomi mimo xiaomi-mimo
zai glm z-ai z.ai zhipu
${CLAUDE_SUBSCRIPTION_PROVIDER}
`
export const PROVIDER_ID: ReadonlyMap<string, string> = new Map(
  PROVIDERS.trim().split('\n').flatMap((line) => {
    const names = line.split(' ')
    return names.map((n): [string, string] => [n, names[0]])
  })
)
/** The engine's API modes but `codex_app_server`: there Codex runs its own shell and asks nobody. */
const API_MODES = new Set([
  'chat_completions', 'openai', 'openai_chat', 'openai-chat', 'chat-completions', 'chatcompletions',
  'codex_responses', 'responses', 'openai_responses', 'openai-responses',
  'anthropic_messages', 'anthropic', 'anthropic-messages', 'messages',
  'bedrock_converse', 'bedrock', 'bedrock-converse'
])
/** The address that the engine itself gives the Claude subscription; no other provider may have it. */
const CLAUDE_SUBSCRIPTION_URL = `process://${CLAUDE_SUBSCRIPTION_PROVIDER}`
/** What its plugin.yaml lets the owner set (v0.5.0): the login, the way out, and when paid extra usage stops. */
const CLAUDE_SUBSCRIPTION_SETTINGS = [
  'claude_config_dir', 'claude_code_telemetry', 'max_concurrent', 'extra_usage', 'extra_usage_allowed_until', 'extra_usage_reserve_percent',
  'upstream_url', 'upstream_proxy', 'upstream_ca_file'
]
const MODEL_KEYS = [
  'base_url', 'api_mode', 'api_key', 'api', 'key_env', 'api_key_env', 'auth_mode', 'context_length', 'ollama_num_ctx', 'supports_vision', 'streaming'
]

const ENV_REF = /\$\{([^}]+)\}/g
/** The variable of a `${NAME}` or `${env:NAME}`. */
const refName = (ref: string): string => ref.trim().replace(/^env:/, '').trim()
const expand = (text: string, env: Record<string, string>): string =>
  text.replace(ENV_REF, (all, ref: string) => (Object.hasOwn(env, refName(ref)) ? env[refName(ref)] : all))

/** The model section in today's layout, as the engine normalizes it. */
function sourceModel(config: Obj): Obj {
  const section = own(config, 'model') ?? ''
  if (Array.isArray(section)) throw new LocalizedError('sharing.sourceConfig')
  const m: Obj = isObj(section) ? { ...section } : { default: section }
  for (const key of ['provider', 'base_url', 'context_length']) m[key] = own(m, key) || own(config, key) || null
  m.base_url ||= own(config, 'api_base') || own(m, 'api_base') || null
  for (const key of ['default', 'model', 'name']) {
    const v = own(m, key)
    if (!isObj(v)) continue
    if (['', 'auto'].includes(word(m.provider))) m.provider = own(v, 'provider') || m.provider
    m[key] = own(v, 'model') || own(v, 'default') || null
  }
  m.default = own(m, 'default') || own(m, 'model') || own(m, 'name') || null
  return m
}

/** For looking up the model's keys (model-keys.ts). */
export const modelSection = (configYaml: string): Record<string, unknown> => sourceModel(readConfig(configYaml))

const apiModes = (entry: Obj): string[] => ['api_mode', 'transport'].map((k) => word(own(entry, k))).filter(Boolean)
const slug = (v: Json | undefined): string => word(v).replace(/^custom:/, '').replace(/\s+/g, '-')

/** Refuses a model whose turns would run tools outside the engine's own loop, where nothing could stop them. */
function checkModel(config: Obj, model: Obj, env: Record<string, string>): void {
  const unsafe = new LocalizedError('sharing.modelRuntime')
  const provider = word(model.provider)
  const id = PROVIDER_ID.get(provider)

  // Providers set up by hand are not copied. A share without them would use another address, or none.
  const entries: [string, Obj][] = Object.entries(obj(config, 'providers')).flatMap(([name, e]) => (isObj(e) ? [[name, e]] : []))
  const list = own(config, 'custom_providers')
  if (Array.isArray(list)) for (const e of list) if (isObj(e)) entries.push([word(own(e, 'name')), e])
  const isThis = (name: string) => slug(name) === slug(provider) || (id !== undefined && id !== 'custom' && PROVIDER_ID.get(slug(name)) === id)
  const set = entries.some(([name, e]) => isThis(name) && !Object.keys(e).every((k) => k.includes('timeout')))
  if (provider.startsWith('custom:') || (provider && set)) throw new LocalizedError('sharing.modelProvider')

  const runtime = word(own(model, 'openai_runtime'))
  if (!['', 'auto', 'false'].includes(runtime)) throw unsafe
  if (provider && !id) throw unsafe
  const address = (v: Json | undefined) => word(v).replace(/\/+$/, '')
  const baseUrl = typeof model.base_url === 'string' ? model.base_url : ''
  const isClaude = id === CLAUDE_SUBSCRIPTION_PROVIDER
  if (isClaude ? baseUrl && baseUrl !== CLAUDE_SUBSCRIPTION_URL : baseUrl && !/^https?:\/\//i.test(expand(baseUrl, env).trim())) throw unsafe
  // The engine also finds an entry by the address alone.
  const here = entries.filter(([, e]) => baseUrl && ['base_url', 'url', 'api'].some((k) => address(own(e, k)) === address(baseUrl)))
  for (const e of [model, ...here.map(([, e]) => e)]) if (!apiModes(e).every((m) => API_MODES.has(m))) throw unsafe
}

function renderModel(config: Obj, env: Record<string, string>): Obj {
  const model = sourceModel(config)
  checkModel(config, model, env)
  const out: Obj = {}
  for (const key of ['default', 'provider', ...MODEL_KEYS]) {
    const v = own(model, key)
    if (v !== undefined && v !== null && v !== '' && typeof v !== 'object') out[key] = v
  }
  return out
}

/** Whether the turns of this config run on the Claude subscription, whose provider comes from a plugin of the app's. */
export const usesClaudeSubscription = (configYaml: string): boolean => word(sourceModel(readConfig(configYaml)).provider) === CLAUDE_SUBSCRIPTION_PROVIDER

/** The owner's settings of the Claude subscription, which hold for the guest's turns too. */
function renderPlugins(config: Obj, model: Obj): Obj {
  if (word(model.provider) !== CLAUDE_SUBSCRIPTION_PROVIDER) return {}
  const from = obj(obj(obj(obj(config, 'plugins'), 'entries'), CLAUDE_SUBSCRIPTION_PROVIDER), 'settings')
  const settings: Obj = {}
  for (const key of CLAUDE_SUBSCRIPTION_SETTINGS) {
    const v = own(from, key)
    if (v !== undefined && v !== null && typeof v !== 'object') settings[key] = v
  }
  return Object.keys(settings).length ? { plugins: { entries: { [CLAUDE_SUBSCRIPTION_PROVIDER]: { settings } } } } : {}
}

// --- MCP servers and web search

/** The app's own MCP server, which serves the owner's inbox tools and documents, whatever name it is under. */
const APP_MCP_NAMES: string[] = [APP_NAMES.appMcp, PREDECESSOR_APP_MCP]
const APP_MCP_URL = /\/mcp\/[0-9a-f]{64}/i

/** The engine's toolsets: in platform_toolsets such a name would switch those on. Also what starts with `hermes-`. */
const TOOLSETS = new Set(
  `all * no_mcp hermes web search x_search vision video image_gen video_gen computer_use terminal skills browser cronjob file tts stt todo memory
  context_engine session_search connections project bot_room desktop_ui onboarding catalog clarify code_execution delegation kanban discord
  discord_admin debugging safe coding browser-cdp browser-use a2a spotify nisso_memory
  web_tools terminal_tools vision_tools image_tools skills_tools cronjob_tools file_tools tts_tools`.split(/\s+/)
)
/** What an MCP server is started and limited with. Not here, so dropped: `events` (it would start turns by itself). */
const MCP_KEYS = [
  'command', 'args', 'env', 'cwd', 'url', 'headers', 'transport', 'auth', 'oauth', 'client_cert', 'client_key', 'ssl_verify',
  'strict_redirect_headers', 'identity_header', 'timeout', 'connect_timeout', 'skip_preflight', 'lazy', 'single_instance',
  'supports_parallel_tool_calls', 'tools', 'tool_costs', 'spend_limit', 'cost_unit'
]
/** The engine's message channels (its Platform list and plugins/platforms). */
export const CHANNELS = [
  'a2a', 'api_server', 'bluebubbles', 'buzz', 'discord', 'email', 'google_chat', 'irc', 'line', 'matrix', 'mattermost', 'msgraph_webhook', 'ntfy',
  'photon', 'raft', 'relay', 'signal', 'simplex', 'slack', 'sms', 'teams', 'telegram', 'webhook', 'whatsapp', 'whatsapp_cloud'
]
/** A variable that connects one, by the engine's own rule (gateway/platform_activation.py): the channel's name, or one of
 * the others it declares. */
/** A variable of a messaging platform. */
export const CHANNEL_ENV = new RegExp(`^(${[...CHANNELS, 'gateway', 'msgraph', 'twilio'].join('|')})_`, 'i')
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Not keys: they change how the engine or its children run, if a profile's `.env` sets them. */
export const ENV_SETTING = /^(HERMES_(?!CUSTOM_)|TERMINAL_|NISSO_|PYTHON|DYLD_|LD_|NODE_OPTIONS$|BASH_ENV$|PATH$|HOME$)/
/** Whether a share's `.env` may hold this variable. */
const isKey = (name: string): boolean => ENV_NAME.test(name) && !ENV_SETTING.test(name) && !CHANNEL_ENV.test(name)
/** The variables a text uses as `${NAME}` or `${env:NAME}`. */
export const envRefs = (text: string): string[] => [...text.matchAll(ENV_REF)].map((m) => refName(m[1]))

function renderMcp(config: Obj, names: string[], env: Record<string, string>): Obj {
  const servers = obj(config, 'mcp_servers')
  const out: Obj = {}
  for (const name of names) {
    const s = own(servers, name)
    const isOff = (e: Obj) => ['false', '0', 'no', 'off'].includes(word(own(e, 'enabled'))) || ['true', '1', 'yes', 'on'].includes(word(own(e, 'disabled')))
    const text = JSON.stringify(s ?? null)
    if (!isObj(s) || isOff(s) || APP_MCP_NAMES.includes(name) || APP_MCP_URL.test(text) || APP_MCP_URL.test(expand(text, env))) {
      throw new LocalizedError('sharing.mcpMissing', { name })
    }
    // The guest's own tools come under that name (renderGuestTools), and the engine's rules refuse it among the owner's.
    if (TOOLSETS.has(name.toLowerCase()) || /^hermes-/i.test(name) || name.toLowerCase() === GUEST_MCP_SERVER) {
      throw new LocalizedError('sharing.mcpName', { name })
    }
    const entry: Obj = {}
    for (const key of MCP_KEYS) {
      const v = own(s, key)
      if (v !== undefined) entry[key] = v
    }
    const channel = envRefs(JSON.stringify(entry)).find((v) => CHANNEL_ENV.test(v))
    if (channel) throw new LocalizedError('sharing.mcpChannel', { name, variable: channel })
    // Where it would go has to be known now, or it might be the app after all. The engine does not expand an empty one either.
    const unknown = envRefs(typeof entry.url === 'string' ? entry.url : '').find((v) => !Object.hasOwn(env, v) || !env[v] || !isKey(v))
    if (unknown) throw new LocalizedError('sharing.mcpVariable', { name, variable: unknown })
    // A server may ask for a model's answer, or the user's: neither is the guest's to give.
    out[name] = { ...entry, trust: 'untrusted', sampling: { enabled: false }, elicitation: { enabled: false } }
  }
  return out
}

/** Where the share's bot reaches the guest's own tools: the app's endpoint on this Mac, with a secret of this start. */
export interface GuestTools {
  url: string
  secret: string
}

/** The engine's wait for a call, longer than the app's own relay (GUEST_MCP_TIMES), so that the app's answer comes first. */
const GUEST_TOOL_TIMEOUT_S = GUEST_MCP_TIMES.engine / 1000
/** Seconds. A dropped endpoint session is found out at the next keepalive (the engine's floor is 5, its default 180). */
const GUEST_KEEPALIVE_S = 15
const GUEST_SECRET = /^[A-Za-z0-9_-]{32,256}$/

/** The entry of the guest's own tools. Throws unless it is the app's own endpoint: http on the loopback, nothing else
 * in the address; the secret goes only in the header. */
function renderGuestTools(t: GuestTools): Obj {
  let url: URL
  try {
    url = new URL(t.url)
  } catch {
    throw new Error('not the endpoint of the guest tools')
  }
  const local = url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' && !url.username && !url.password && !url.search && !url.hash
  if (!local || url.href !== t.url || !GUEST_SECRET.test(t.secret)) throw new Error('not the endpoint of the guest tools')
  return {
    url: t.url,
    headers: { Authorization: `Bearer ${t.secret}` },
    // The guest's app asks the guest about every call; the engine need not ask the owner as well.
    trust: 'full',
    timeout: GUEST_TOOL_TIMEOUT_S,
    connect_timeout: 10,
    keepalive_interval: GUEST_KEEPALIVE_S,
    sampling: { enabled: false },
    elicitation: { enabled: false }
  }
}

/** Throws when a bot with this config cannot be lent; gives those of its MCP servers that can be. */
export function lendableMcp(configYaml: string, env: Record<string, string>): string[] {
  const config = readConfig(configYaml)
  renderModel(config, env)
  return Object.keys(obj(config, 'mcp_servers')).filter((name) => {
    try {
      renderMcp(config, [name], env)
      return true
    } catch {
      return false
    }
  })
}

/** The environment variables of each search provider, in the order the engine looks when none is chosen. */
const SEARCH_KEYS: [string, string[]][] = [
  ['tavily', ['TAVILY_API_KEY', 'TAVILY_BASE_URL']],
  ['perplexity', ['PERPLEXITY_API_KEY', 'PERPLEXITY_BASE_URL']],
  ['exa', ['EXA_API_KEY']],
  ['parallel', ['PARALLEL_API_KEY']],
  ['keenable', ['KEENABLE_API_KEY']],
  ['firecrawl', ['FIRECRAWL_API_KEY', 'FIRECRAWL_API_URL']],
  ['searxng', ['SEARXNG_URL']],
  ['brave-free', ['BRAVE_SEARCH_API_KEY']],
  ['xai', ['XAI_API_KEY']] // only when chosen
]
const WEB_KEYS = ['search_backend', 'backend', 'use_gateway', 'keyless_fallback', 'keyless_rescue', 'provider_tier']

function renderWeb(config: Obj, on: boolean): Obj {
  const web = obj(config, 'web')
  const out: Obj = {}
  for (const key of on ? WEB_KEYS : []) {
    const v = own(web, key)
    if (v !== undefined && v !== null && typeof v !== 'object') out[key] = v
  }
  if (!on) return { ...out, extract_backend: 'none' }
  // Pages are read by the Nisso page reader, strictly: public addresses only, ports 80 and 443, a daily cap. The flag is
  // written for the packs without the jail, which cannot tell a share by its folder. Never an owner's extract key.
  return { ...out, extract_backend: 'nisso', nisso_fetch: { strict: true } }
}

function searchKeys(web: Obj, env: Record<string, string>): string[] {
  const chosen = word(own(web, 'search_backend')) || (own(web, 'use_gateway') === true ? 'nous' : word(own(web, 'backend')))
  if (chosen) return SEARCH_KEYS.find(([name]) => name === chosen)?.[1] ?? []
  return SEARCH_KEYS.find(([name, keys]) => name !== 'xai' && keys.some((k) => !k.endsWith('_BASE_URL') && env[k]))?.[1] ?? []
}

// --- the environment

/** As the engine quotes a value in `.env`. */
const quoted = (v: string): string => (/[#"'\s]/.test(v) ? `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : v)

function renderEnv(names: string[], env: Record<string, string>): string {
  let out = ''
  for (const name of new Set(names)) {
    const value = Object.hasOwn(env, name) ? env[name] : ''
    if (!value || !isKey(name)) continue
    // A line break would start another setting; `${…}` would bring in another variable's value.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]|\$\{/.test(value)) throw new LocalizedError('sharing.envValue', { name })
    out += `${name}=${quoted(value)}\n`
  }
  return out
}

// --- the config

/** Each of the engine's HOST_FEATURES (tools/context.py), which work on the owner's machine outside the jail. */
const HEADER = `# Written by the app; changes are lost.
# The engine features that work outside the jail, and what closes them here:
# context_files: SOUL.md is ours; the others come only from terminal.cwd, an empty folder.
# subdirectory_hints: only from under terminal.cwd.
# context_references: no key. @file reaches only terminal.cwd; web.extract_backend stops @url. The app must not pass @ on.
# workspace_snapshot: agent.coding_context
# backend_probe: agent.environment_probe; it would run in the jail.
# builtin_memory: memory.memory_enabled, memory.user_profile_enabled
# session_recall: no key; its tool is refused by the nisso_jail plugin.
# background_review: auxiliary.background_review.enabled
# trajectory_export: no key; off unless a command line asks for it.
# file_mutation_bookkeeping: no key; only looks whether a file changed.
# checkpoints: checkpoints.enabled
# media_processing: no key; its tools are refused by the plugin, and a guest sends no files.
# skills: wanted, read only; writing them is refused by the plugin.
# skill_inline_shell: skills.inline_shell
# cron_scripts: no key; a share has no scheduled tasks, and their tool is refused by the plugin.
# shell_hooks: none are set here.
# tool_host_artifacts: agent.verify_on_stop; long outputs are kept in the share's own profile.
# mcp_stdio: wanted, for the servers the owner chose.
# media_delivery: platforms; only for message channels, and all are off.
# transcription: stt.enabled
# delegation: no key; its tool is refused by the plugin. The app must not pass slash commands on.
`

const MEMORY_DB_ID = /^[0-9a-f]{32}$/
/** As nisso_memory/share.py takes a bank. */
const HINDSIGHT_BANK = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

/**
 * The files of a share's profile. `o.home` is that profile's home. `o.guestTools`: the endpoint of the guest's own
 * tools, used only when the share allows them; null while it is down. Throws a LocalizedError when the share cannot be
 * made safely from this source.
 */
export function renderShareProfile(share: Share, src: ShareSource, o: { guestName: string; home: string; guestTools: GuestTools | null }): RenderedShare {
  if (!SHARE_PROFILE.test(share.profile) || basename(o.home) !== share.profile || !isAbsolute(o.home)) throw new Error('not the home of this share')
  const shareId = share.profile.slice('share-'.length)
  const config = readConfig(src.configYaml)
  const mcp = [...new Set(share.mcp)]
  const ownMemory = share.memory === 'own'
  const bank = src.memoryBank ?? null
  const ready = bank !== null ? HINDSIGHT_BANK.test(bank) : !!src.memoryDbId && MEMORY_DB_ID.test(src.memoryDbId)
  if (!ownMemory && !ready) throw new LocalizedError('sharing.memoryNotReady')

  const servers = renderMcp(config, mcp, src.env)
  if (share.guestMcp && !o.guestTools) throw new LocalizedError('sharing.guestToolsDown')
  const guest = share.guestMcp && o.guestTools ? renderGuestTools(o.guestTools) : null
  const web = renderWeb(config, share.webSearch)
  const toolsets = ['clarify', 'skills', 'memory'] // `memory` in every mode: nisso_memory's tools belong to it
  if (share.folder) toolsets.push('file')
  if (share.folder && share.terminal) toolsets.push('terminal')
  if (share.webSearch) toolsets.push('web') // web_search and web_extract, nothing else (tools/toolsets.py)

  const model = renderModel(config, src.env)
  const out = {
    model,
    ...renderPlugins(config, model),
    terminal: { backend: 'nisso_jail', cwd: join(o.home, 'engine-cwd') },
    agent: {
      coding_context: 'off',
      environment_probe: false,
      verify_on_stop: false,
      bot_mode_protocol: false,
      disabled_toolsets: ['project', 'desktop_ui', 'catalog'] // the engine adds these for some clients
    },
    approvals: { mode: 'manual' },
    command_allowlist: [],
    // Without the last word the engine would add every MCP server it knows.
    platform_toolsets: { cli: [...toolsets, ...(mcp.length || guest ? mcp : ['no_mcp']), ...(guest ? [GUEST_MCP_SERVER] : [])] },
    platforms: Object.fromEntries(CHANNELS.map((c) => [c, { enabled: false }])),
    mcp_servers: guest ? { ...servers, [GUEST_MCP_SERVER]: guest } : servers,
    web,
    auth: { adopt_external_logins: false },
    // Or the engine would install the plugins that it wants every bot to have, and switch them on in this file.
    security: { allow_lazy_installs: false },
    // Turns in a process of their own would not run in the one that was found to guard the share.
    dashboard: { turn_isolation: false },
    memory: { memory_enabled: false, user_profile_enabled: false },
    // Or the engine would write into this file at the first message, and have the bot offer to make a profile of the guest.
    onboarding: { profile_build: 'off' },
    checkpoints: { enabled: false },
    skills: { inline_shell: false, project_discovery: false },
    tools: { tool_search: { enabled: 'off' }, connectors: { enabled: false } },
    auxiliary: { background_review: { enabled: false } },
    curator: { enabled: false },
    lsp: { enabled: false },
    stt: { enabled: false }
  }

  const names = [...src.modelKeyNames, ...(share.webSearch ? searchKeys(web, src.env) : []), ...envRefs(JSON.stringify(servers))]
  return {
    // Quoted strings, for the engine's YAML 1.1 reader: there a bare `off` is false.
    config: HEADER + stringify(out, { defaultStringType: 'QUOTE_DOUBLE', defaultKeyType: 'PLAIN', lineWidth: 0, aliasDuplicateObjects: false, version: '1.1' }),
    env: renderEnv(names, src.env),
    soul: src.soul,
    shareJson: JSON.stringify({
      version: 1,
      shareId,
      guestName: o.guestName,
      tools: toolsOf(share),
      mcpServers: mcp,
      // The engine's plugins tell the guest's tools by this, never by `mcpServers` (nisso_jail/rules.py).
      ...(guest ? { guestServer: GUEST_MCP_SERVER } : {}),
      memory: {
        mode: share.memory,
        home: ownMemory ? null : src.home,
        agentId: ownMemory ? null : src.agentId,
        dbId: ownMemory || bank !== null ? null : src.memoryDbId,
        backend: bank !== null ? 'hindsight' : 'nisso',
        bank: ownMemory ? null : bank
      }
    }),
    jailJson: share.folder ? JSON.stringify({ shareId, folder: share.folder.path, write: share.folder.write }) : null
  }
}
