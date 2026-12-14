import fs from 'node:fs'
import { join } from 'node:path'
import { checkProfileName, profileIdFor, type CreateBotInput, type CreateBotResult } from '../../shared/bots'
import { LocalizedError } from '../../shared/i18n/errors'
import type { AgentChoice, ImportAgent, ImportSource } from '../../shared/importer'
import { MAIN_BOT } from '../../shared/main-bot'
import type { EngineAdmin } from '../admin/admin'
import type { CreateExtras } from '../bots/create'
import { currentEngine } from '../engine/current'
import { assertBuiltinPath, type BuiltinLayout } from '../engine/paths'
import { setDisplayName } from '../engine/profile-name'
import type { BotMap } from './bot-map'
import { StagedConfig, botDir, logFailure, readStageJson } from './stage'

export interface AgentDeps {
  layout: BuiltinLayout
  map: BotMap
  /** The ids of all agents of the source, also of those not chosen. */
  sourceIds: string[]
  createBot(input: CreateBotInput): Promise<CreateBotResult>
  admin: Pick<EngineAdmin, 'profiles' | 'saveSoul' | 'saveDescription' | 'toolsets' | 'setToolset' | 'modelInfo' | 'setModel'>
  /** The same as `createBot` has, for a bot that it did not finish. */
  appMcp: CreateExtras['appMcp']
  /** Also what is missing on a bot that the map has already: this run made it, and some of it failed or is not known. */
  finishes?: boolean
}

/** The engine's limit for a shown name. */
const MAX_NAME = 64

/** An id that no agent of the source has: the app refuses to rename or delete a bot that shares its id with a running one
 * of the old install (engine/profile-cli.ts). */
export function importedProfileId(name: string, taken: string[], sourceIds: string[]): string {
  const words = profileIdFor(name).replace(/^[_-]+/, '')
  // "share-…" is what a lent bot's profile is called.
  const short = (words.startsWith('share-') ? `agent-${words}` : words).slice(0, 50).replace(/[_-]+$/, '')
  const base = `${short || 'agent'}-nisso`
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`
    if (!taken.includes(id) && !sourceIds.includes(id)) return id
  }
}

/**
 * The bot of this agent: the main bot, the one an earlier run made, or a new one. Only a new one gets the persona,
 * the description and the tools; the main bot gets the persona when it was ticked, and keeps a copy of its own. It also
 * keeps its tools: "mainToolsKept" in `warnings` when the old agent's differ.
 * `warnings` are codes of what is missing on the bot: a step of `createBot`, "soul", "description", "name", "access"
 * (tools), "toolset:<name>" for a set of tools that is not here, or "mcpLimit:<server>" for each of the only MCP servers
 * that the agent could use: the bot can use all it has. Throws `importer.agentFailed` when there is no bot.
 */
export async function writeAgent(
  d: AgentDeps,
  s: ImportSource,
  a: Pick<ImportAgent, 'id' | 'main' | 'name' | 'description'>,
  c: AgentChoice,
  stage: string
): Promise<{ bot: string; created: boolean; warnings: string[] }> {
  const warnings = new Set<string>()
  const attempt = async (code: string, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn()
    } catch (e) {
      logFailure(`an agent's ${code} could not be written`, e)
      warnings.add(code)
    }
  }
  let persona: string | null = null
  const readPersona = () => attempt('soul', () => void (persona = stagedPersona(stage)))

  if (a.main) {
    d.map.set(s, a.id, MAIN_BOT)
    if (c.persona) {
      await readPersona()
      await attempt('soul', () => replacePersona(d, MAIN_BOT, persona))
    }
    await attempt('access', async () => {
      const { changes, warnings: codes } = await toolPlan(d, MAIN_BOT, stage)
      if (changes.length || codes.length) warnings.add('mainToolsKept')
    })
    return { bot: MAIN_BOT, created: false, warnings: [...warnings] }
  }

  const profiles = await d.admin.profiles()
  const known = d.map.get(s, a.id)
  if (known && !d.finishes && profiles.some((p) => p.name === known)) return { bot: known, created: false, warnings: [] }

  await readPersona()
  const begun = d.map.pending(s, a.id) ?? known
  const others = profiles.filter((p) => p.name !== begun)
  const name = freeName(a.name || a.id, others)
  let bot = begun ?? ''
  let finished = false
  if (!profiles.some((p) => p.name === bot)) {
    // A folder that the engine does not list still blocks its id.
    bot = importedProfileId(a.name || a.id, [...profiles.map((p) => p.name), ...folderNames(join(d.layout.home, 'profiles'))], d.sourceIds)
    d.map.begin(s, a.id, bot)
    const r = await d.createBot(newBot(bot, name, persona))
    if (r.created) {
      finished = true
      const failed = r.steps.filter((x) => x.status === 'failed').map((x) => x.step)
      for (const step of failed) warnings.add(step)
      if (r.warnings.length > failed.length) warnings.add('profile')
    } else if (!(await d.admin.profiles()).some((p) => p.name === bot)) {
      throw new LocalizedError('importer.agentFailed', { name })
    }
  }
  if (!finished) {
    // The profile is there, but how far its creation came is not known.
    currentEngine().ensureProfilePlugins?.(bot)
    await attempt('soul', () => replacePersona(d, bot, persona))
    await attempt('model', () => giveModel(d, bot))
    await attempt('appMcp', () => giveAppMcp(d, bot))
  }
  // Not through `createBot`, which would end it with a full stop.
  if (a.description.trim()) await attempt('description', () => d.admin.saveDescription(bot, a.description))
  await attempt('name', () => setDisplayName(botDir(d.layout, bot), name))
  await attempt('access', async () => {
    const plan = await toolPlan(d, bot, stage)
    for (const t of plan.changes) await d.admin.setToolset(t.name, t.on, bot)
    for (const code of plan.warnings) warnings.add(code)
  })
  d.map.set(s, a.id, bot)
  return { bot, created: true, warnings: [...warnings] }
}

const newBot = (id: string, displayName: string, soul: string | null): CreateBotInput => ({
  id,
  profileId: id,
  displayName,
  role: '',
  blurb: '',
  source: { kind: 'empty' },
  avatar: null,
  soul,
  model: null,
  reasoningEffort: null,
  toolsets: {},
  keepSkills: null,
  mcpEnabled: {},
  appMcp: true,
  telegram: null,
  routine: null,
  shareKeys: true
})

/** The name, or "Name 2", "Name 3", … when another bot shows it or has it as its id. */
function freeName(wanted: string, others: { name: string; displayName: string }[]): string {
  const ids = others.map((p) => p.name)
  const shown = new Set(others.map((p) => p.displayName.toLowerCase()))
  const base = [...wanted.replace(/\s+/g, ' ').trim()]
  for (let n = 1; ; n++) {
    const end = n === 1 ? '' : ` ${n}`
    const name = base.slice(0, MAX_NAME - end.length).join('').trim() + end
    const check = checkProfileName(name, ids)
    if (!shown.has(name.toLowerCase()) && (check.ok || check.reason !== 'taken')) return name
  }
}

function folderNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

/** The persona as it was, or null when there is none. Throws when it is not text: a guess would change it. */
function stagedPersona(stage: string): string | null {
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(join(stage, 'SOUL.md'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  return text.trim() ? text : null
}

/** Writes the persona once what is there has been copied next to it. */
async function replacePersona(d: AgentDeps, bot: string, persona: string | null): Promise<void> {
  if (persona === null) return
  const file = assertBuiltinPath(join(botDir(d.layout, bot), 'SOUL.md'), d.layout)
  const now = readIfThere(file)
  if (now?.equals(Buffer.from(persona))) return
  if (now?.length) keepCopy(file, now)
  await d.admin.saveSoul(bot, persona)
}

/** `SOUL.md.before-import`, with a number when that holds something else. Not in `layout.backups`, which is cleaned up. */
function keepCopy(file: string, content: Buffer): void {
  for (let n = 1; ; n++) {
    const copy = `${file}.before-import${n === 1 ? '' : `-${n}`}`
    const old = readIfThere(copy)
    if (old?.equals(content)) return
    if (old) continue
    fs.writeFileSync(copy, content, { mode: 0o600, flag: 'wx' })
    return
  }
}

function readIfThere(file: string): Buffer | null {
  try {
    return fs.readFileSync(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

/** The main bot's model, when the bot has none yet. */
async function giveModel(d: AgentDeps, bot: string): Promise<void> {
  if ((await d.admin.modelInfo(bot)).model) return
  const main = await d.admin.modelInfo(MAIN_BOT)
  if (main.provider && main.model) await d.admin.setModel(main.provider, main.model, true, bot)
}

/** The app's own tools. Without this they would come with the next start of the app only. */
async function giveAppMcp(d: AgentDeps, bot: string): Promise<void> {
  if (!d.appMcp.gate) return
  const urlFor = d.appMcp.urlFor()
  if (!urlFor || (await d.appMcp.register(urlFor, [bot])).failed.includes(bot)) throw new Error('not registered')
}

/** Sets that an agent's list never names, so their absence says nothing: one is switched in the settings, the others
 * belong to a messaging channel. */
const NOT_IN_LISTS = new Set(['stt', 'discord', 'discord_admin'])

/** What to switch so that the bot has the tools of the agent, and warnings for what cannot be set here. */
async function toolPlan(d: AgentDeps, bot: string, stage: string): Promise<{ changes: { name: string; on: boolean }[]; warnings: string[] }> {
  const config = readStageJson(stage, 'config.json', StagedConfig)
  if (!config?.toolsets) return { changes: [], warnings: [] }
  const listed = new Set(config.toolsets)
  // Such a name stands for a whole default set, so what is not listed can still be on.
  const isDefaultSet = (n: string) => /^hermes(-|$)/.test(n)
  const only = !config.toolsets.some(isDefaultSet)
  const here = await d.admin.toolsets(bot)
  const changes = here
    .map((t) => ({ name: t.name, on: listed.has(t.name), was: t.enabled }))
    .filter((t) => t.on !== t.was && (t.on || (only && !NOT_IN_LISTS.has(t.name))))
  // An MCP server can be in the list too, by its name or as `mcp-<name>`.
  const isServer = (n: string) => Object.hasOwn(config.mcp_servers, n)
  const server = (n: string) => (isServer(n) ? n : n.startsWith('mcp-') && isServer(n.slice(4)) ? n.slice(4) : null)
  const warnings = [...listed]
    .filter((n) => !here.some((t) => t.name === n) && !isDefaultSet(n))
    .map((n) => (server(n) === null ? `toolset:${n}` : `mcpLimit:${server(n)}`))
  return { changes, warnings }
}
