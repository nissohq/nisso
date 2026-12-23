import { serverAppMcp } from './app-mcp'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { nodeExec } from '../core/exec'
import { hubPaired } from '../core/sync/pair'
import { systemdEngine } from '../core/vps/systemd-engine'
import { VPS_PATHS } from '../core/vps/units'
import { createAdmin } from '../main/admin/admin'
import { createCronAdmin } from '../main/admin/cron'
import { createBot } from '../main/bots/create'
import { ChatSocket } from '../main/chat/socket'
import { AuthManager } from '../main/engine-api/auth'
import { EngineHttp, HTTP_TIMEOUT_MS } from '../main/engine-api/http'
import { TokenStore } from '../main/engine-api/token-store'
import { authOptionsFor } from '../main/engine/create'
import { setCurrentEngine } from '../main/engine/current'
import { builtinLayout } from '../main/engine/paths'
import type { Engine } from '../main/engine/types'
import { devicePoll, deviceStart, listProviderChoices, saveKeyAndModel, useSubscription } from '../main/onboarding/providers'
import { buildSoul } from '../main/onboarding/soul'
import { createTeam } from '../main/onboarding/team'
import { installPrefs } from '../main/i18n'
import { Prefs } from '../main/prefs'
import { StateFile } from '../main/state-file'
import { checkProfileName, type CreateBotInput, type CreateBotResult } from '../shared/bots'
import type { MemoryBackend } from '../shared/engine'
import { isMemoryBackend } from '../shared/engine'
import { LocalizedError } from '../shared/i18n/errors'
import { SERVER_ENV, VPS_USER } from '../shared/legacy-names'
import { MAIN_BOT } from '../shared/main-bot'
import type { Tone } from '../shared/onboarding'
import { TONES } from '../shared/onboarding'
import { OWN_VPS_OPS, type OwnAssistantInput, type OwnBotInput, type OwnVpsOp, type OwnVpsState } from '../shared/own-vps'
import { APP_NAMES } from '../shared/coexist'
import { serverHost } from './host'
import { providerPluginsDir } from './provider-plugins'

/** `<data>/own-setup.json`: what the owner chose for the main assistant, and the text it became. */
const FILE = 'own-setup.json'
const MAX_NAME = 60
const MAX_ABOUT = 500
const ENGINE_WAIT_MS = 90_000

interface Saved {
  tone: Tone
  business: string
  name: string
  /** sha256 of the persona written last: one the owner has changed since is not overwritten. */
  soul: string
}

export interface OwnDeps {
  dataDir: string
  env: NodeJS.ProcessEnv
  stdin: () => Promise<string>
  /** Tests: the engine and its API. */
  engine?: Engine
  baseUrl?: string
  setAvatar?: (profile: string, dataUrl: string | null) => Promise<void>
  waitMs?: number
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')
const line = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

/** Never while a Mac shares its bots with this machine: what is set up here would go over to that Mac. */
function alone(dataDir: string): void {
  if (hubPaired(dataDir)) throw new LocalizedError('homebase.ownVpsPaired')
}

function openPrefs(o: OwnDeps): Prefs {
  const prefs = new Prefs(new StateFile(join(o.dataDir, 'prefs.json')), { backupDir: join(o.dataDir, 'backups') })
  installPrefs(prefs)
  return prefs
}

/**
 * `own init`: before the brain runs here for the first time. The owner's name and language are the only things that come
 * from the Mac. A server that was set up before keeps what it has (the same VPS added again).
 */
async function init(o: OwnDeps): Promise<{ first: boolean }> {
  alone(o.dataDir)
  const p = JSON.parse(await o.stdin()) as { owner?: unknown; language?: unknown; memory?: unknown }
  const first = !fs.existsSync(join(o.dataDir, FILE))
  const prefs = openPrefs(o)
  const memory: MemoryBackend = isMemoryBackend(p.memory) ? p.memory : 'nisso'
  // The pack that was installed now decides the memory, also the second time.
  prefs.setEngineMemory(memory)
  if (!first) return { first }
  const owner = line(p.owner, MAX_NAME)
  prefs.set({ ...(owner ? { ownerName: owner } : {}), ...(p.language === 'hu' || p.language === 'en' ? { language: p.language } : {}) })
  new StateFile(join(o.dataDir, FILE)).write({})
  return { first }
}

/** `brain-cli own <op>` (stdin: its argument as JSON); a coded error comes back as text the Mac can translate. */
export async function ownCommand(o: OwnDeps, sub: string, args: string[]): Promise<unknown | null> {
  if (args.length) return null
  if (sub === 'init') return init(o)
  const op = OWN_VPS_OPS.find((x) => x === sub)
  if (!op) return null
  alone(o.dataDir)
  return run(o, op)
}

async function run(o: OwnDeps, op: OwnVpsOp): Promise<unknown> {
  const raw = (await o.stdin()).trim()
  const arg = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>
  const layout = builtinLayout(o.dataDir)
  const prefs = openPrefs(o)
  const engine =
    o.engine ??
    systemdEngine({ layout, exec: nodeExec(), appId: o.env[SERVER_ENV.APP_ID] || VPS_USER, memoryBackend: () => prefs.get().engine.memory, packDir: VPS_PATHS.enginePack, providerPluginsDir: providerPluginsDir() })
  setCurrentEngine(engine)
  const box = serverHost(o.dataDir).secretBox
  const baseUrl = o.baseUrl ?? (await engine.baseUrl())
  const auth = new AuthManager(baseUrl, new TokenStore(join(o.dataDir, 'tokens.bin'), { encrypt: (s) => box.seal(s), decrypt: (b) => box.open(b) }), undefined, undefined, undefined, authOptionsFor(engine))
  const http = new EngineHttp(baseUrl, auth, fetch, HTTP_TIMEOUT_MS)
  const admin = createAdmin(http)
  await up(() => admin.profiles(), o.waitMs ?? ENGINE_WAIT_MS)

  const file = new StateFile(join(o.dataDir, FILE))
  const saved = (): Partial<Saved> => file.read<Partial<Saved>>({}) ?? {}
  /** The bots' side tasks run on the main model's provider: that is written when the engine is asked to start. */
  const modelSet = async <T>(r: T): Promise<T> => {
    await engine.start().catch((e) => console.error('own: the side tasks keep their model:', e instanceof Error ? e.message : e))
    return r
  }
  /** The app's own tools (inbox, projects), from the running brain. */
  const appMcp = serverAppMcp(o.dataDir, o.env, engine)
  const create = (input: CreateBotInput): Promise<CreateBotResult> =>
    createBot({ admin, cron: createCronAdmin(http), prefs, guard: () => alone(o.dataDir) }, { setAvatar: o.setAvatar ?? avatarOver(baseUrl, http), appMcp }, input, () => undefined)

  switch (op) {
    case 'state':
      return state()
    case 'choices': {
      const c = await listProviderChoices(http, admin)
      // A sign-in only where its flow can be finished from the Mac.
      return { ...c, others: c.others.filter((x) => x.auth === 'key') }
    }
    case 'key': {
      const key = typeof arg.key === 'string' ? arg.key : ''
      try {
        return await modelSet(await saveKeyAndModel({ http, admin, layout, memory: prefs.get().engine.memory === 'hindsight' }, String(arg.provider ?? ''), key))
      } catch (e) {
        // As the Mac's own setup: only a coded error is known to hold no key.
        if (e instanceof LocalizedError && (!key.trim() || !e.message.includes(key.trim()))) throw e
        throw new LocalizedError('onboarding.keySaveFailed')
      }
    }
    case 'use':
      return modelSet(await useSubscription({ http, admin }, String(arg.provider ?? '')))
    case 'device':
      return deviceStart(http, String(arg.provider ?? ''))
    case 'poll':
      return { status: await devicePoll(http, String(arg.provider ?? ''), String(arg.sessionId ?? '')) }
    case 'assistant':
      return assistant(arg as Partial<OwnAssistantInput>)
    case 'bot':
      return bot(arg as OwnBotInput)
  }

  async function state(): Promise<OwnVpsState> {
    const [profiles, model] = await Promise.all([admin.profiles(), admin.modelInfo(MAIN_BOT).catch(() => null)])
    const s = saved()
    const main = profiles.find((p) => p.isDefault || p.name === MAIN_BOT)
    return {
      owner: prefs.get().ownerName,
      assistant: { name: (s.soul && main?.displayName) || s.name || '', tone: s.tone ?? 'concise', business: s.business ?? '', ready: !!s.soul },
      model: model?.provider && model.model ? { provider: model.provider, model: model.model } : null,
      bots: profiles.filter((p) => p !== main).map((p) => ({ id: p.name, name: p.displayName || p.name, about: p.description ?? '' }))
    }
  }

  async function assistant(a: Partial<OwnAssistantInput>): Promise<{ kept: boolean; owner: boolean }> {
    const name = line(a.name, MAX_NAME)
    const owner = line(a.owner, MAX_NAME)
    const business = line(a.business, MAX_ABOUT)
    const tone = TONES.find((x) => x === a.tone)
    if (!name || !owner || !tone) throw new LocalizedError('onboarding.assistantInvalid')
    const before = saved()
    const cur = await admin.soul(MAIN_BOT)
    const kept = !!before.soul && cur.exists && sha256(cur.content) !== before.soul
    const text = buildSoul({ name, tone, business, owner })
    if (!kept) await admin.saveSoul(MAIN_BOT, text)
    const main = (await admin.profiles()).find((p) => p.isDefault || p.name === MAIN_BOT)
    if (main?.displayName !== name) await admin.renameProfile(MAIN_BOT, name)
    const renamed = prefs.get().ownerName !== owner
    if (renamed) prefs.set({ ownerName: owner })
    file.write({ name, tone, business, soul: kept ? before.soul! : sha256(text) } satisfies Saved)
    const r = await appMcp.register(appMcp.urlFor(), [MAIN_BOT])
    if (r.failed.length) console.error(`own: ${APP_NAMES.appMcp} was not registered for the main bot`)
    // `owner`: the running brain still has the old name; the Mac restarts it.
    return { kept, owner: renamed }
  }

  async function bot(a: OwnBotInput): Promise<{ id: string; warnings: string[] }> {
    const existing = async (): Promise<string[]> => (await admin.profiles()).map((p) => p.name)
    if ('template' in a) {
      const r = await createTeam({ createBot: create, existing }, [a.template], prefs.get().ownerName)
      if (!r.created[0]) throw new LocalizedError('homebase.ownVpsBot', { reason: (r.failed[0]?.error ?? '').slice(0, 300) })
      return { id: r.created[0].profile, warnings: [] }
    }
    const name = line(a.name, MAX_NAME)
    const about = line(a.about, MAX_ABOUT)
    const check = checkProfileName(name, await existing())
    if (!check.ok) throw new LocalizedError('homebase.ownVpsBotName')
    const owner = prefs.get().ownerName
    const r = await create({
      id: check.id,
      displayName: name,
      role: '',
      blurb: about,
      source: { kind: 'empty' },
      avatar: null,
      soul: [`# ${name}`, '', `You are ${name}, on the team of ${owner}.`, ...(about ? [`Your job, in ${owner}'s words: ${about.replace(/\.+$/, '')}.`] : []), `Respond to ${owner} in the language ${owner} writes in.`, ''].join('\n'),
      model: null,
      reasoningEffort: null,
      toolsets: { file: true, web: true },
      keepSkills: null,
      mcpEnabled: {},
      appMcp: true,
      routine: null,
      shareKeys: true
    })
    if (!r.created) throw new LocalizedError('homebase.ownVpsBot', { reason: r.warnings.join('; ').slice(0, 300) })
    return { id: r.id, warnings: r.warnings }
  }
}

/** The engine may have just been started (an install, an update): asked until it answers. */
async function up(ask: () => Promise<unknown>, waitMs: number): Promise<void> {
  const until = Date.now() + waitMs
  for (;;) {
    try {
      await ask()
      return
    } catch (e) {
      if (Date.now() >= until) {
        console.error('own: the engine does not answer:', e instanceof Error ? e.message : e)
        throw new LocalizedError('homebase.ownVpsEngine')
      }
      await new Promise((r) => setTimeout(r, 1_000))
    }
  }
}

function avatarOver(baseUrl: string, http: EngineHttp): (profile: string, dataUrl: string | null) => Promise<void> {
  return async (profile, dataUrl) => {
    if (!dataUrl) return
    const sock = new ChatSocket(baseUrl, http, {})
    try {
      void sock.start()
      await sock.whenReady()
      await sock.call('profiles.set_asset', { name: profile, asset: 'avatar', data: dataUrl })
    } finally {
      sock.stop()
    }
  }
}
