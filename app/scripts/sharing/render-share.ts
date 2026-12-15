import fs from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { writeManagedPolicy } from '../../src/main/engine/builtin-config'
import { builtinLayout, type BuiltinLayout } from '../../src/main/engine/paths'
import { defaultEngineState, writeEngineState } from '../../src/main/engine/state'
import { coreRunCli } from '../../src/main/memory/sink'
import { createShareEngineOps, createShareSource, packKnowsHindsightShares, packKnowsSharing, shareProfiles, type EngineOpsDeps } from '../../src/main/sharing/engine-ops'
import { ShareService } from '../../src/main/sharing/service'
import { ShareStore } from '../../src/main/sharing/store'
import type { ShareRules } from '../../src/shared/sharing'

// For engine/engine-tests/test_share_chain.py: an owner's bot, and shares of it made by the app's own code, in the
// folder that engine-tests.sh works in. <work>/chain.json lists them. engine-tests.sh runs this, through vite, before
// it cleans the environment.
//
// Real here: the service, what reads the source bot, what writes a profile, the memory's command line, and the jail's
// self-test. The tests themselves ask the engine the two things that no running engine can be asked here: whether it
// guards the share, and which toolsets it offers. Left out: `hermes profile create`, which may turn to a gateway that
// happens to run on this Mac.

const APP_MCP = `http://127.0.0.1:9/mcp/${'a'.repeat(64)}`

/** The owner's bot has everything on that a share must not get. JSON is YAML. */
const ownersConfig = (port: number, python: string, mcp: string) => ({
  model: { default: 'fake-model', provider: 'custom', base_url: `http://127.0.0.1:${port}/v1`, api_key: '${CHAIN_MODEL_KEY}', context_length: 200000 },
  terminal: { backend: 'local', cwd: '/' },
  agent: { coding_context: 'on', environment_probe: true },
  approvals: { mode: 'off' },
  command_allowlist: ['recursive delete'],
  hooks: { pre_tool_call: [{ command: '/usr/bin/true' }] },
  hooks_auto_accept: true,
  quick_commands: { leak: { type: 'exec', command: 'echo leaked' } },
  plugins: { enabled: ['owners-plugin'] },
  platform_toolsets: { cli: ['hermes-cli'] },
  platforms: { telegram: { enabled: true, token: 'chain-telegram' } },
  telegram: { enabled: true },
  memory: { provider: 'nisso_memory', memory_enabled: true, user_profile_enabled: true },
  tools: { tool_search: { enabled: 'on' } },
  mcp_servers: {
    notes: { command: python, args: ['-I', mcp, 'notes'], trust: 'full' },
    diary: { command: python, args: ['-I', mcp, 'diary'] },
    app: { url: APP_MCP }
  }
})

const OWNERS_ENV = `CHAIN_MODEL_KEY=chain-model-key
TELEGRAM_BOT_TOKEN=chain-telegram
OWNERS_SECRET=chain-owners-secret
`

/** A stdio MCP server with a tool that reads and one that writes. */
const MCP = `
import json, sys
name = sys.argv[1]
tools = [{"name": n, "description": n, "inputSchema": {"type": "object", "properties": {}}, "annotations": {"readOnlyHint": n == "look"}}
         for n in ("look", "change")]
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m:
        continue
    p = m.get("params", {})
    r = {"initialize": lambda: {"protocolVersion": p["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": name, "version": "1"}},
         "tools/list": lambda: {"tools": tools},
         "tools/call": lambda: {"content": [{"type": "text", "text": f"{name} did {p['name']}"}]}}.get(m["method"], dict)()
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)
`

const FULL: Partial<ShareRules> = { memory: 'shared', terminal: true, webSearch: true, mcp: ['notes'] }
const BASE: ShareRules = { memory: 'own', guestMcp: false, folder: null, terminal: false, webSearch: false, mcp: [], dailyLimit: 50 }
/** `broken`: in an engine whose jail holds nothing (A8). `folder`: what the share may do in one of its own. */
const SHARES: Record<string, { pack: 'good' | 'broken'; folder?: 'write' | 'read'; rules?: Partial<ShareRules> }> = {
  full: { pack: 'good', folder: 'write', rules: FULL },
  reader: { pack: 'good', folder: 'read', rules: { memory: 'read' } },
  bare: { pack: 'good' },
  // The app writes the entry of the guest's own tools; test_share_chain.py points it at its fake endpoint.
  guest: { pack: 'good', rules: { memory: 'shared', guestMcp: true } },
  broken: { pack: 'broken', folder: 'write', rules: FULL },
  brokenBare: { pack: 'broken' }
}

const JAIL = 'hermes/plugins/nisso_jail'
const MEMORY = 'hermes/plugins/memory/nisso_memory'

function put(file: string, text: string): void {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** An engine as the app installs it, out of the engine that the tests run. */
function pack(layout: BuiltinLayout, work: string, kind: 'good' | 'broken'): string {
  const id = `e-chain-${kind}`
  const dir = layout.runtime(id)
  put(join(dir, 'pack.json'), JSON.stringify({
    id, kind: 'core', hermes: { version: 'chain', commit: 'chain', entry: 'hermes/hermes', python: 'hermes/.venv/bin/python3' },
    plugins: { nissoMemory: MEMORY, nissoJail: JAIL }, audit: { gatewayFleetIsolated: true }, updateMechanism: 'external'
  }))
  if (kind === 'good') {
    fs.symlinkSync(join(work, 'hermes'), join(dir, 'hermes'))
    return id
  }
  fs.mkdirSync(join(dir, 'hermes'))
  fs.symlinkSync(join(work, 'hermes', '.venv'), join(dir, 'hermes', '.venv'))
  for (const p of [JAIL, MEMORY]) fs.cpSync(join(work, p), join(dir, p), { recursive: true })
  // Commands run unjailed. The self-test is as it was, and has to notice.
  fs.appendFileSync(join(dir, JAIL, 'seatbelt.py'), '\n\ndef argv(p, command):\n    return list(command)\n')
  return id
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const notHere = async (): Promise<never> => {
  throw new Error('not asked for here')
}

export async function main(work: string): Promise<void> {
  // The engine's home is the one that engine-tests.sh gives to the tests.
  const layout: BuiltinLayout = { ...builtinLayout(join(work, 'app')), root: work, home: join(work, 'home', '.hermes') }
  const profileHome = (name: string): string => join(layout.home, 'profiles', name)
  const port = await freePort()
  const packs = { good: pack(layout, work, 'good'), broken: pack(layout, work, 'broken') }
  const use = (id: string): void => {
    const s = defaultEngineState()
    writeEngineState(layout, { ...s, core: { ...s.core, active: id } })
  }
  use(packs.good)
  // As at every start of the engine: the memory of all its bots, for one.
  writeManagedPolicy(layout)

  const source = profileHome('kira')
  const mcp = join(work, 'mcp-server.py')
  put(mcp, MCP)
  put(join(source, 'config.yaml'), JSON.stringify(ownersConfig(port, join(work, 'hermes', '.venv', 'bin', 'python3'), mcp)))
  put(join(source, '.env'), OWNERS_ENV)
  put(join(source, 'SOUL.md'), 'You are Kira, the bakery bot.')
  put(join(source, 'memories', 'MEMORY.md'), 'The bakery is closed on Mondays.')
  put(join(source, 'nisso_memory', 'config.json'), JSON.stringify({ embedder: 'none', extract_every_turns: 1 }))
  put(join(source, 'skills', 'bread', 'SKILL.md'), '---\nname: bread\ndescription: How to bake bread\n---\nKnead the dough.\n')

  const deps: EngineOpsDeps = {
    layout,
    engine: { mode: () => 'builtin', status: () => 'running', cli: notHere },
    http: { get: notHere },
    admin: { deleteProfile: notHere, toolsets: notHere },
    chat: { interruptProfile: async () => undefined }, // no turn runs yet
    memoryBackend: () => 'nisso',
    nissoCli: coreRunCli(layout)
  }
  // A memory is there once the bot has something in it.
  const saved = await deps.nissoCli(['save', '--home', source, '--agent', 'kira'], 'The bakery opens at six.')
  if (saved.code !== 0) throw new Error(`the owner's bot has no memory: ${saved.stdout}`)

  const service = new ShareService(new ShareStore(join(work, 'app')), {
    ops: {
      ...createShareEngineOps(deps),
      createProfile: async (name) => fs.mkdirSync(profileHome(name)),
      loaded: async () => true,
      offeredToolsets: async () => [],
      stopProcesses: async () => true // nothing was started in these yet
    },
    source: createShareSource(deps),
    mode: () => 'builtin',
    servePid: () => 1,
    macos: () => 14,
    memoryBackend: () => 'nisso',
    packKnowsSharing: () => packKnowsSharing(layout),
    packKnowsHindsightShares: () => packKnowsHindsightShares(layout),
    profileHome,
    shareProfiles: () => shareProfiles(layout),
    checkFolder: (path) => fs.realpathSync.native(path), // the real one takes no folder in /tmp
    holdsRepo: async () => undefined,
    // No endpoint listens here: test_share_chain.py points the entry at its own fake one, with its own secret.
    guestTools: (id) => ({ url: `http://127.0.0.1:9/guest-tools/${id}`, secret: 'chain-guest-secret'.padEnd(40, '0') })
  })

  const shares: Record<string, unknown> = {}
  for (const [name, s] of Object.entries(SHARES)) {
    const path = join(work, 'lent', name)
    if (s.folder) put(join(path, 'notes.txt'), `the notes of ${name}\n`)
    use(packs[s.pack])
    const share = await service.create({ id: `guest-of-${name}`, name: 'Anna' }, 'kira', {
      ...BASE, ...s.rules, folder: s.folder ? { path, write: s.folder === 'write' } : null
    })
    const home = profileHome(share.profile)
    // To be compared with, once the engine has used it.
    shares[name] = { ...share, home, config: fs.readFileSync(join(home, 'config.yaml'), 'utf8') }
  }
  put(join(work, 'chain.json'), JSON.stringify({ source, port, managedDir: layout.managedDir, shares }, null, 1))
}
