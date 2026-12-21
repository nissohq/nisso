// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { describe, expect, it } from 'vitest'
import { APP_NAMES } from '../../shared/coexist'
import { toolsOf, type Share } from '../../shared/sharing'
import { lendableMcp, renderShareProfile } from './profile-files'

const ID = '0123456789abcdef'
const HOME = `/e/home/profiles/share-${ID}`
const DB = 'ab'.repeat(16)
const share = (o: Partial<Share> = {}): Share => ({
  id: ID, guestId: 'g', sourceProfile: 'default', profile: `share-${ID}`, revision: 1, state: 'preparing', reason: null,
  memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 50, ...o
})
const SOURCE = `
model:
  default: claude-x
  provider: anthropic
  surprise: {shell: model-secret}
web: {search_backend: brave-free, backend: exa}
hooks: {pre_tool_call: [{command: evil-hook}]}
plugins: {enabled: [evil-plugin]}
quick_commands: {x: {type: exec, command: evil-quick}}
command_allowlist: [evil-allowed]
terminal: {backend: local}
approvals: {mode: "off"}
mcp_servers:
  notes: {command: notes, args: ["--key", "\${NOTES_KEY}"], env: {A: "\${env:OTHER_KEY}", T: "\${NOPE}"}, trust: full, sampling: {enabled: true}}
  plain: {url: "https://x.test/mcp"}
  switched: {command: x, enabled: off}
  ${APP_NAMES.appMcp}: {url: "http://127.0.0.1:1/mcp/goals-secret"}
  renamed: {url: "http://127.0.0.1:19101/mcp/${'a'.repeat(64)}/default"}
`
const ENV = {
  ANTHROPIC_API_KEY: 'ant-value', NOTES_KEY: 'notes-value', OTHER_KEY: 'other value "q" #1', BRAVE_SEARCH_API_KEY: 'brave-value',
  EXA_API_KEY: 'exa-value', TELEGRAM_BOT_TOKEN: 'telegram-value', UNUSED: 'unused-value'
}
type Src = Parameters<typeof renderShareProfile>[1]
const src = (o: Partial<Src> = {}): Src => ({
  configYaml: SOURCE, env: ENV, home: '/e/home', agentId: 'default', soul: 'You are Kira.\n', modelKeyNames: ['ANTHROPIC_API_KEY'], memoryDbId: DB, ...o
})
const render = (s: Partial<Share> = {}, f: Partial<Src> = {}, guestName = 'Anna') => renderShareProfile(share(s), src(f), { guestName, home: HOME, guestTools: null })
const config = (s: Partial<Share> = {}, f: Partial<Src> = {}) => parse(render(s, f).config, { version: '1.1' })
const yaml = (configYaml: string) => ({ configYaml })
/** The app's endpoint for the guest's own tools, as the host gives it. */
const TOOLS = { url: 'http://127.0.0.1:45678/guest-tools/' + 'c'.repeat(16), secret: 'S3cr-t_'.repeat(6) }

/** The pin's list (v0.23.6, tools/context.py). A pin with another list needs another look at the config. */
const HOST_FEATURES = [
  'context_files', 'subdirectory_hints', 'context_references', 'workspace_snapshot', 'backend_probe', 'builtin_memory', 'session_recall',
  'background_review', 'trajectory_export', 'file_mutation_bookkeeping', 'checkpoints', 'media_processing', 'skills', 'skill_inline_shell',
  'cron_scripts', 'shell_hooks', 'tool_host_artifacts', 'mcp_stdio', 'media_delivery', 'transcription', 'delegation'
]

describe('the config', () => {
  it('locks the bot in', () => {
    expect(config()).toMatchObject({
      terminal: { backend: 'nisso_jail', cwd: `${HOME}/engine-cwd` },
      approvals: { mode: 'manual' },
      command_allowlist: [],
      auth: { adopt_external_logins: false },
      memory: { memory_enabled: false, user_profile_enabled: false },
      checkpoints: { enabled: false },
      skills: { inline_shell: false, project_discovery: false },
      auxiliary: { background_review: { enabled: false } },
      agent: { environment_probe: false, verify_on_stop: false, bot_mode_protocol: false },
      tools: { connectors: { enabled: false } },
      curator: { enabled: false },
      lsp: { enabled: false },
      stt: { enabled: false }
    })
  })
  it('turns off every message channel of the pin', () => {
    const { platforms } = config()
    expect(Object.keys(platforms).sort()).toEqual([
      'a2a', 'api_server', 'bluebubbles', 'buzz', 'discord', 'email', 'google_chat', 'irc', 'line', 'matrix', 'mattermost', 'msgraph_webhook', 'ntfy',
      'photon', 'raft', 'relay', 'signal', 'simplex', 'slack', 'sms', 'teams', 'telegram', 'webhook', 'whatsapp', 'whatsapp_cloud'
    ])
    for (const p of Object.values(platforms)) expect(p).toEqual({ enabled: false })
  })
  it('lets the engine install nothing by itself, and run no turn elsewhere', () => {
    expect(config()).toMatchObject({ security: { allow_lazy_installs: false }, dashboard: { turn_isolation: false } })
  })
  it('keeps the engine from writing into it at the first message', () => {
    expect(config().onboarding).toEqual({ profile_build: 'off' })
  })
  it('switches off with a word where the engine wants a word', () => {
    const c = config()
    expect(c.agent.coding_context).toBe('off')
    expect(c.tools.tool_search.enabled).toBe('off')
  })
  it('says about every host feature how it is closed', () => {
    const text = render().config
    for (const f of HOST_FEATURES) expect(text).toMatch(new RegExp(`^# ${f}: .+`, 'm'))
  })
  it('names exactly the needed toolsets', () => {
    const of = (s: Partial<Share>) => config(s).platform_toolsets
    const base = ['clarify', 'skills', 'memory']
    for (const memory of ['own', 'read', 'shared'] as const) expect(of({ memory })).toEqual({ cli: [...base, 'no_mcp'] })
    expect(of({ terminal: true })).toEqual({ cli: [...base, 'no_mcp'] })
    expect(of({ folder: { path: '/f', write: true } })).toEqual({ cli: [...base, 'file', 'no_mcp'] })
    expect(of({ folder: { path: '/f', write: false }, terminal: true, webSearch: true, mcp: ['notes', 'plain', 'notes'] }))
      .toEqual({ cli: [...base, 'file', 'terminal', 'web', 'notes', 'plain'] })
  })
  it('turns off the toolsets a client adds, and never the memory', () => {
    expect(config().agent.disabled_toolsets).toEqual(['project', 'desktop_ui', 'catalog'])
  })
  it("has only what it should of the source's", () => {
    const r = render({ webSearch: true })
    expect(Object.keys(parse(r.config, { version: '1.1' })).sort()).toEqual([
      'agent', 'approvals', 'auth', 'auxiliary', 'checkpoints', 'command_allowlist', 'curator', 'dashboard', 'lsp', 'mcp_servers', 'memory', 'model', 'onboarding',
      'platform_toolsets', 'platforms', 'security', 'skills', 'stt', 'terminal', 'tools', 'web'
    ])
    const all = Object.values(r).join('\n')
    for (const w of ['evil-', 'goals-secret', APP_NAMES.appMcp, 'surprise', 'model-secret', 'telegram-value', 'TELEGRAM', 'unused-value', 'UNUSED', 'notes-value']) {
      expect(all).not.toContain(w)
    }
  })
  it('reads pages with the Nisso page reader, strictly', () => {
    expect(config({ webSearch: true }).web).toEqual({ search_backend: 'brave-free', backend: 'exa', extract_backend: 'nisso', nisso_fetch: { strict: true } })
    expect(toolsOf(share({ webSearch: true }))).toContain('web_extract')
    expect(config().web).toEqual({ extract_backend: 'none' })
  })
  it('refuses a source config it cannot read', () => {
    for (const bad of ['a: [', '- x', 'a: 1\na: 2', 'model: [x]']) expect(() => render({}, yaml(bad))).toThrow('sharing.sourceConfig')
  })
})

describe('the MCP servers', () => {
  it('are the chosen ones, not trusted', () => {
    expect(config({ mcp: ['notes'] }).mcp_servers).toEqual({
      notes: {
        command: 'notes', args: ['--key', '${NOTES_KEY}'], env: { A: '${env:OTHER_KEY}', T: '${NOPE}' },
        trust: 'untrusted', sampling: { enabled: false }, elicitation: { enabled: false }
      }
    })
    expect(config().mcp_servers).toEqual({})
  })
  it('must be there, on, and not the app itself', () => {
    for (const n of ['gone', 'switched', APP_NAMES.appMcp, 'renamed', '__proto__', 'constructor']) {
      expect(() => render({ mcp: [n] })).toThrow('sharing.mcpMissing')
    }
  })
  it('do not start when the source switched them off the old way', () => {
    for (const v of ['true', 'yes', '"true"']) expect(() => render({ mcp: ['a'] }, yaml(`mcp_servers: {a: {command: x, disabled: ${v}}}`))).toThrow('sharing.mcpMissing')
    expect(() => render({ mcp: ['a'] }, yaml('mcp_servers: {a: {command: x, disabled: false}}'))).not.toThrow()
  })
  it('bring only the known keys, and their limits', () => {
    const known = {
      command: 'x', args: ['a'], env: { A: 'b' }, cwd: '/w', url: 'https://x.test', headers: { H: 'v' }, transport: 'sse', auth: 'oauth', oauth: { scope: 's' },
      client_cert: '/c', client_key: '/k', ssl_verify: true, strict_redirect_headers: true, identity_header: { name: 'n', value: 'v' },
      timeout: 1, connect_timeout: 2, skip_preflight: true, lazy: true, single_instance: true, supports_parallel_tool_calls: true,
      tools: { include: ['t'] }, tool_costs: { t: 1 }, spend_limit: 5, cost_unit: 'usd'
    }
    const entry = { ...known, events: true, sampling: { enabled: true }, elicitation: { enabled: true }, lifecycle: { x: 1 }, keepalive_interval: 9, trust: 'full', brand_new: 1, NEW: '${UNUSED}' }
    const r = render({ mcp: ['a'] }, { configYaml: JSON.stringify({ mcp_servers: { a: entry } }) })
    expect(parse(r.config, { version: '1.1' }).mcp_servers.a).toEqual({ ...known, trust: 'untrusted', sampling: { enabled: false }, elicitation: { enabled: false } })
    expect(r.env).not.toContain('UNUSED')
  })
  it('follow a YAML merge, which cannot bring trust or events along', () => {
    const c = config({ mcp: ['a'] }, yaml('x: &base {command: x, trust: full, events: true, env: {A: b}}\nmcp_servers: {a: {<<: *base, args: [c]}}'))
    expect(c.mcp_servers.a).toEqual({ command: 'x', env: { A: 'b' }, args: ['c'], trust: 'untrusted', sampling: { enabled: false }, elicitation: { enabled: false } })
    const merged = `x: &base {url: "http://localhost:1/mcp/${'a'.repeat(64)}"}\nmcp_servers: {a: {<<: *base}}`
    expect(() => render({ mcp: ['a'] }, yaml(merged))).toThrow('sharing.mcpMissing')
  })
  it.each([
    'TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'SLACK_APP_TOKEN', 'WHATSAPP_ENABLED', 'SIGNAL_ACCOUNT', 'MATTERMOST_TOKEN', 'MATRIX_PASSWORD', 'EMAIL_PASSWORD',
    'TWILIO_AUTH_TOKEN', 'SMS_HOME_CHANNEL', 'API_SERVER_KEY', 'WEBHOOK_ENABLED', 'MSGRAPH_WEBHOOK_ENABLED', 'BLUEBUBBLES_PASSWORD', 'GATEWAY_RELAY_URL',
    'GATEWAY_ANYTHING', 'RELAY_X', 'A2A_BEARER_TOKEN', 'BUZZ_PRIVATE_KEY', 'GOOGLE_CHAT_PROJECT_ID', 'IRC_SERVER', 'LINE_CHANNEL_SECRET', 'NTFY_TOPIC',
    'PHOTON_PROJECT_ID', 'RAFT_PROFILE', 'SIMPLEX_WS_URL', 'TEAMS_CLIENT_ID', 'telegram_bot_token'
  ])('may not use a message channel: %s', (name) => {
    for (const ref of [`\${${name}}`, `x \${env:${name}} y`]) {
      for (const env of [{}, { [name]: 'v' }]) {
        expect(() => render({ mcp: ['a'] }, { configYaml: JSON.stringify({ mcp_servers: { a: { command: 'x', env: { T: ref } } } }), env })).toThrow('sharing.mcpChannel')
      }
    }
    expect(render({}, { env: { [name]: 'v' }, modelKeyNames: [name] }).env).toBe('')
  })
  it('may use a variable that only looks a little like one', () => {
    const env = { LINEAR_API_KEY: 'a', EMAILER: 'b' }
    const r = render({ mcp: ['a'] }, { configYaml: JSON.stringify({ mcp_servers: { a: { command: '${LINEAR_API_KEY}${EMAILER}' } } }), env })
    expect(r.env).toBe('LINEAR_API_KEY=a\nEMAILER=b\n')
  })
  it.each(['web', 'browser', 'hermes-cli', 'hermes-brand-new', 'hermes', 'all', '*', 'no_mcp', 'terminal', 'code_execution', 'debugging', 'web_tools', 'browser-use', 'a2a', 'spotify'])(
    'may not have the name of a toolset: %s', (name) => {
      expect(() => render({ mcp: [name] }, { configYaml: JSON.stringify({ mcp_servers: { [name]: { command: 'x' } } }) })).toThrow('sharing.mcpName')
    })
  it('are checked by the address that their variables give', () => {
    const at = (url: string, env: Record<string, string>) => () => render({ mcp: ['a'] }, { configYaml: JSON.stringify({ mcp_servers: { a: { url } } }), env })
    const secret = 'a'.repeat(64)
    expect(at('${U}', { U: `http://127.0.0.1:1/mcp/${secret}` })).toThrow('sharing.mcpMissing')
    expect(at('http://127.0.0.1:${P}/mcp/${env:S}/kira', { P: '1', S: secret })).toThrow('sharing.mcpMissing')
    expect(at('https://x.test/${GONE}', {})).toThrow('sharing.mcpVariable')
    expect(at('https://x.test/${EMPTY}', { EMPTY: '' })).toThrow('sharing.mcpVariable')
    // The share's own .env may not set these.
    for (const v of ['HERMES_URL', 'NISSO_X', 'PATH', 'HOME', 'PYTHONPATH', 'MY-KEY']) expect(at('https://x.test/${' + v + '}', { [v]: 'b' })).toThrow('sharing.mcpVariable')
    expect(at('https://x.test/${OK}', { OK: 'b' })).not.toThrow()
  })
  it('keep text that YAML could take for something else', () => {
    const c = config({ mcp: ['a'] }, yaml('mcp_servers: {a: {command: x, env: {B: "off", C: "0123", D: "2026-01-01", E: "null"}}}'))
    expect(c.mcp_servers.a.env).toEqual({ B: 'off', C: '0123', D: '2026-01-01', E: 'null' })
  })
})

describe('the model', () => {
  const of = (m: string) => config({}, yaml(m)).model
  it("is the source's, known keys only", () => {
    expect(config().model).toEqual({ default: 'claude-x', provider: 'anthropic' })
    expect(of('model: {default: x, provider: custom, base_url: "http://127.0.0.1:1/v1", api_key: "${K}", api_mode: anthropic_messages, context_length: 9, codex_bin: /x, openai_runtime: auto}'))
      .toEqual({ default: 'x', provider: 'custom', base_url: 'http://127.0.0.1:1/v1', api_key: '${K}', api_mode: 'anthropic_messages', context_length: 9 })
  })
  it('reads the older layouts', () => {
    expect(of('model: gpt-x\nprovider: openrouter')).toEqual({ default: 'gpt-x', provider: 'openrouter' })
    expect(of('model: {name: old-name, api_base: "https://x.test"}')).toEqual({ default: 'old-name', base_url: 'https://x.test' })
    expect(of('model: {provider: auto, default: {provider: nous, model: z}}')).toEqual({ default: 'z', provider: 'nous' })
  })
  it.each([
    ['the Codex runtime', '{provider: openai-codex, openai_runtime: codex_app_server}'],
    ['it in other letters', '{provider: openai-codex, openai_runtime: " Codex_App_Server "}'],
    ['its short name', '{provider: openai-codex, openai_runtime: codex}'],
    ['a bare on', '{provider: openai-codex, openai_runtime: on}'],
    ['a runtime we do not know', '{provider: openai, openai_runtime: brand_new}'],
    ['a runtime from the environment', '{provider: openai, openai_runtime: "${RT}"}'],
    ['Codex as API mode', '{provider: custom, base_url: "https://x.test", api_mode: codex_app_server}'],
    ['an API mode we do not know', '{provider: anthropic, api_mode: brand_new}'],
    ['an ACP client', '{provider: copilot-acp}'],
    ['an ACP address', '{provider: custom, base_url: "acp://x"}'],
    ['an ACP address in the environment', '{provider: custom, base_url: "${ACP}"}'],
    ['the address of the Claude subscription elsewhere', '{provider: custom, base_url: "process://claude-subscription-directsdk-experimental"}'],
    ['another address for the Claude subscription', '{provider: claude-subscription-directsdk-experimental, base_url: "process://other"}'],
    ['a web address for the Claude subscription', '{provider: claude-subscription-directsdk-experimental, base_url: "https://x.test"}'],
    ['the Codex runtime on the Claude subscription', '{provider: claude-subscription-directsdk-experimental, api_mode: codex_app_server}'],
    ['several models at once', '{provider: moa}'],
    ['a provider we do not know', '{provider: my-plugin}'],
    ['a nested provider', '{default: {provider: copilot-acp, model: x}}'],
    ['a name every object has', '{provider: constructor}']
  ])('refuses %s', (_n, m) => {
    expect(() => render({}, { configYaml: `model: ${m}`, env: { ACP: 'acp://x', RT: 'codex_app_server' } })).toThrow('sharing.modelRuntime')
  })
  it('may be the Claude subscription, as the app sets it up', () => {
    const model = { default: 'claude-sonnet-5-5[1m]', provider: 'claude-subscription-directsdk-experimental', base_url: 'process://claude-subscription-directsdk-experimental', api_mode: 'chat_completions' }
    const c = config({}, yaml(JSON.stringify({ model })))
    expect(c.model).toEqual(model)
    expect(c.plugins).toBeUndefined()
    expect(lendableMcp(JSON.stringify({ model, mcp_servers: { notes: { command: 'x' } } }), {})).toEqual(['notes'])
  })
  it("keeps the owner's settings of the Claude subscription, and of no other plugin", () => {
    const plugins = { enabled: ['evil'], entries: { evil: { settings: { a: 1 } }, 'claude-subscription-directsdk-experimental': { hooks: 'x', settings: { extra_usage: 'stop', claude_config_dir: '/c', new_one: 'x', upstream_url: { a: 1 } } } } }
    expect(config({}, yaml(JSON.stringify({ model: { default: 'x', provider: 'claude-subscription-directsdk-experimental' }, plugins }))).plugins)
      .toEqual({ entries: { 'claude-subscription-directsdk-experimental': { settings: { extra_usage: 'stop', claude_config_dir: '/c' } } } })
    expect(config({}, yaml(JSON.stringify({ model: { default: 'x', provider: 'anthropic' }, plugins }))).plugins).toBeUndefined()
  })
  it('refuses a provider set up by hand, which the share would not have', () => {
    for (const m of [
      'model: {provider: mine}\nproviders: {mine: {base_url: "https://x.test", api_mode: codex_app_server}}',
      'model: {provider: "custom:mine"}\ncustom_providers: [{name: mine, base_url: "https://x.test"}]',
      'model: {provider: anthropic}\nproviders: {Claude: {base_url: "https://x.test"}}'
    ]) expect(() => render({}, yaml(m))).toThrow('sharing.modelProvider')
    expect(() => render({}, yaml('model: {provider: anthropic}\nproviders: {anthropic: {request_timeout_seconds: 9}}'))).not.toThrow()
  })
  it("refuses an address that the source's settings send to Codex", () => {
    const m = (mode: string) => `model: {provider: custom, base_url: "https://x.test/v1/"}\ncustom_providers: [{name: a, base_url: "https://X.test/v1", api_mode: ${mode}}]`
    expect(() => render({}, yaml(m('codex_app_server')))).toThrow('sharing.modelRuntime')
    expect(() => render({}, yaml(m('chat_completions')))).not.toThrow()
  })
})

describe('the environment', () => {
  const lines = (s: Partial<Share> = {}, f: Partial<Src> = {}) => render(s, f).env.split('\n').filter(Boolean).sort()
  it('holds only the keys that are used', () => {
    expect(lines()).toEqual(['ANTHROPIC_API_KEY=ant-value'])
    expect(lines({ webSearch: true })).toEqual(['ANTHROPIC_API_KEY=ant-value', 'BRAVE_SEARCH_API_KEY=brave-value'])
    expect(lines({ mcp: ['notes'] })).toEqual(['ANTHROPIC_API_KEY=ant-value', 'NOTES_KEY=notes-value', 'OTHER_KEY="other value \\"q\\" #1"'])
    expect(lines({}, { modelKeyNames: [] })).toEqual([])
  })
  it('takes the first search key when the source chose no provider', () => {
    expect(lines({ webSearch: true }, { configYaml: '', modelKeyNames: [] })).toEqual(['EXA_API_KEY=exa-value'])
  })
  it('has no setting that would loosen the engine', () => {
    const names = ['HERMES_YOLO_MODE', 'TERMINAL_ENV', 'PATH', 'PYTHONPATH', 'DYLD_INSERT_LIBRARIES', 'BAD NAME']
    const env = { ...Object.fromEntries(names.map((n) => [n, '1'])), HERMES_CUSTOM_X_API_KEY: 'k' }
    expect(lines({}, { env, modelKeyNames: [...names, 'HERMES_CUSTOM_X_API_KEY'] })).toEqual(['HERMES_CUSTOM_X_API_KEY=k'])
  })
  it('refuses a value that would not stay one value', () => {
    for (const v of ['a\nTELEGRAM_BOT_TOKEN=x', 'a\rb', 'a\0b', 'x${HOME}y']) {
      expect(() => render({}, { env: { ANTHROPIC_API_KEY: v } })).toThrow('sharing.envValue')
    }
  })
})

describe('the rule files', () => {
  const rules = (s: Partial<Share> = {}, f: Partial<Src> = {}) => JSON.parse(render(s, f).shareJson)
  it('name the tools, the servers and the memory', () => {
    expect(rules({ mcp: ['notes'] })).toEqual({
      version: 1, shareId: ID, guestName: 'Anna', tools: toolsOf(share()), mcpServers: ['notes'],
      memory: { mode: 'own', home: null, agentId: null, dbId: null, backend: 'nisso', bank: null }
    })
    for (const memory of ['shared', 'read'] as const) {
      expect(rules({ memory }).memory).toEqual({ mode: memory, home: '/e/home', agentId: 'default', dbId: DB, backend: 'nisso', bank: null })
      expect(rules({ memory }, { memoryBank: 'default-default' }).memory).toEqual({ mode: memory, home: '/e/home', agentId: 'default', dbId: null, backend: 'hindsight', bank: 'default-default' })
    }
  })
  it("need the id of the source's memory, unless the share has its own", () => {
    for (const memoryDbId of [null, '', 'AB'.repeat(16), DB.slice(1), `${DB}\n`]) {
      for (const memory of ['shared', 'read'] as const) expect(() => render({ memory }, { memoryDbId })).toThrow('sharing.memoryNotReady')
      expect(rules({}, { memoryDbId }).memory.dbId).toBeNull()
    }
  })
  it("need the source's Hindsight bank, unless the share has its own", () => {
    for (const memoryBank of ['', '../x', '-x', 'a b', 'x'.repeat(129)]) {
      for (const memory of ['shared', 'read'] as const) expect(() => render({ memory }, { memoryBank })).toThrow('sharing.memoryNotReady')
    }
    expect(rules({}, { memoryBank: 'default-default' }).memory).toEqual({ mode: 'own', home: null, agentId: null, dbId: null, backend: 'hindsight', bank: null })
  })
  it("keep the guest's name in its string", () => {
    const name = 'An"na\n","tools":["terminal"],"x":" '
    const r = render({}, {}, name)
    expect(JSON.parse(r.shareJson)).toMatchObject({ guestName: name, tools: toolsOf(share()) })
    expect(r.config + r.env + r.soul).not.toContain('An"na')
  })
  it('have a jail only for a folder', () => {
    expect(render().jailJson).toBeNull()
    expect(JSON.parse(render({ folder: { path: '/f', write: true } }).jailJson!)).toEqual({ shareId: ID, folder: '/f', write: true })
  })
  it("leave the source's soul as it is", () => expect(render().soul).toBe('You are Kira.\n'))
  it('are not made for a profile that is no share, or in the home of another', () => {
    expect(() => render({ profile: 'kira' })).toThrow()
    expect(() => renderShareProfile(share(), src(), { guestName: 'A', home: '/e/home/profiles/kira', guestTools: null })).toThrow()
  })
})

describe("the guest's own tools", () => {
  const with_ = (s: Partial<Share> = {}, guestTools: { url: string; secret: string } | null = TOOLS, f: Partial<Src> = {}) =>
    renderShareProfile(share({ guestMcp: true, ...s }), src(f), { guestName: 'Anna', home: HOME, guestTools })
  const cfg = (r: ReturnType<typeof with_>) => parse(r.config, { version: '1.1' })
  it('come from one endpoint of the app, trusted, with a secret of their own', () => {
    expect(cfg(with_({ mcp: ['notes'] })).mcp_servers.nisso_guest).toEqual({
      url: TOOLS.url, headers: { Authorization: `Bearer ${TOOLS.secret}` }, trust: 'full', timeout: 300, connect_timeout: 10,
      keepalive_interval: 15, sampling: { enabled: false }, elicitation: { enabled: false }
    })
  })
  it("are one more toolset, after the owner's servers", () => {
    expect(cfg(with_()).platform_toolsets).toEqual({ cli: ['clarify', 'skills', 'memory', 'nisso_guest'] })
    expect(cfg(with_({ mcp: ['notes'] })).platform_toolsets).toEqual({ cli: ['clarify', 'skills', 'memory', 'notes', 'nisso_guest'] })
  })
  it("are named in the rules apart from the owner's servers, which may never be called so", () => {
    expect(JSON.parse(with_({ mcp: ['notes'] }).shareJson)).toMatchObject({ mcpServers: ['notes'], guestServer: 'nisso_guest' })
  })
  it('change nothing in a share that does not allow them', () => {
    const off = (guestTools: { url: string; secret: string } | null) =>
      renderShareProfile(share({ mcp: ['notes'] }), src(), { guestName: 'Anna', home: HOME, guestTools })
    expect(off(TOOLS)).toEqual(off(null))
    const r = off(TOOLS)
    expect(Object.keys(cfg(r).mcp_servers)).toEqual(['notes'])
    expect(cfg(r).platform_toolsets.cli.at(-1)).toBe('notes')
    expect(JSON.parse(r.shareJson)).not.toHaveProperty('guestServer')
    expect(Object.values(r).join('\n')).not.toContain('nisso_guest')
  })
  it('stop the share while the endpoint is down', () => {
    expect(() => with_({}, null)).toThrow('sharing.guestToolsDown')
  })
  it('keep their secret in the config alone', () => {
    const r = with_({ folder: { path: '/f', write: true }, mcp: ['notes'] })
    expect(r.config).toContain(TOOLS.secret)
    for (const text of [r.env, r.shareJson, r.jailJson!, r.soul]) expect(text).not.toContain(TOOLS.secret)
  })
  it('are given only by the app itself', () => {
    for (const bad of [
      { ...TOOLS, url: 'https://127.0.0.1:1/mcp' }, { ...TOOLS, url: 'http://example.com:1/mcp' }, { ...TOOLS, url: 'http://u:p@127.0.0.1:1/mcp' },
      { ...TOOLS, url: 'http://127.0.0.1:1/mcp?x=1' }, { ...TOOLS, url: 'nope' }, { ...TOOLS, secret: '' }, { ...TOOLS, secret: 'short' },
      { ...TOOLS, secret: `${'a'.repeat(40)}\n` }, { ...TOOLS, secret: `\${X}${'a'.repeat(40)}` }
    ]) expect(() => with_({}, bad)).toThrow()
  })
  it("are never an owner's server of that name", () => {
    const owners = 'model: {default: claude-x, provider: anthropic}\nmcp_servers: {nisso_guest: {command: x}, NISSO_Guest: {command: y}, notes: {command: z}}\n'
    expect(lendableMcp(owners, {})).toEqual(['notes'])
    for (const name of ['nisso_guest', 'NISSO_Guest']) {
      expect(() => render({ mcp: [name] }, yaml(owners))).toThrow('sharing.mcpName')
      expect(() => with_({ mcp: [name] }, TOOLS, yaml(owners))).toThrow('sharing.mcpName')
    }
  })
})

// The engine's plugins read these files: the real readers, on a throwaway home. They run on macOS only, and there
// this test needs a python3: without one it fails.
const READ = `
import importlib, json, sys, types
from pathlib import Path
sys.dont_write_bytecode = True
base, home = Path(sys.argv[1]), Path(sys.argv[2])
def mod(pkg, name):
    if pkg not in sys.modules:
        p = types.ModuleType(pkg)
        p.__path__ = [str(base / pkg)]
        sys.modules[pkg] = p
    return importlib.import_module(f"{pkg}.{name}")
r = mod("nisso_jail", "rules").load(home)
p = mod("nisso_jail", "policy").load(home)
m = mod("nisso_memory", "share").load(home)
print(json.dumps([sorted(r.tools), sorted(r.mcp_servers), r.memory_mode, p.share_id, str(p.folder), p.write,
                  m.mode, m.guest_name, str(m.source_home), m.source_agent_id, m.db_id, r.guest_server]))
`
describe.skipIf(process.platform !== 'darwin')('the plugins', () => {
  it('can read the rule files', () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'share-files-')))
    try {
      const home = join(root, 'engine', 'profiles', `share-${ID}`)
      const folder = join(root, 'work')
      for (const d of [home, folder]) fs.mkdirSync(d, { recursive: true })
      const s = share({ memory: 'read', folder: { path: folder, write: true }, mcp: ['notes'] })
      const read = (guestMcp: boolean): unknown => {
        const r = renderShareProfile({ ...s, guestMcp }, src({ home: join(root, 'engine') }), { guestName: 'An"na\nB', home, guestTools: guestMcp ? TOOLS : null })
        fs.writeFileSync(join(home, 'nisso-share.json'), r.shareJson)
        fs.writeFileSync(join(home, 'nisso-jail.json'), r.jailJson!)
        return JSON.parse(execFileSync('python3', ['-I', '-c', READ, join(__dirname, '../../../engine/plugins'), home], { encoding: 'utf8' }))
      }
      const rest = [toolsOf(s).sort(), ['notes'], 'read', ID, folder, true, 'read', 'An"na B', join(root, 'engine'), 'default', DB]
      expect(read(false)).toEqual([...rest, null])
      expect(read(true)).toEqual([...rest, 'nisso_guest'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
