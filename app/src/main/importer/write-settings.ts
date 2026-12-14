import fs from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'yaml'
import * as z from 'zod'
import { APP_NAMES } from '../../shared/coexist'
import { PREDECESSOR_APP_MCP } from '../../shared/legacy-names'
import type { CronJobInput, CronJobUpdates } from '../../shared/cron'
import type { SkipReason } from '../../shared/importer'
import type { EngineAdmin } from '../admin/admin'
import type { CronAdmin } from '../admin/cron'
import { assertBuiltinPath, inside, type BuiltinLayout } from '../engine/paths'
import { parseEnv } from '../sharing/engine-ops'
import { StagedConfig, botDir, logFailure, nameParts, readStageJson, statNoLink, targetIn, type WriterReport, type WriterWarning } from './stage'

// --- MCP servers

export interface McpDeps {
  admin: Pick<EngineAdmin, 'mcpServers' | 'addMcpServer'>
  layout: BuiltinLayout
  /** The keys were asked for, so the stage has them. */
  keys: boolean
  /** Names of the servers with `usesSourcePath` in the scan; the stage does not say it. */
  usesSourcePath: readonly string[]
}

/** The entry of this app or of its predecessor. The bot has its own, with another address and key. */
const OWN_SERVERS: readonly string[] = [APP_NAMES.appMcp, PREDECESSOR_APP_MCP]

/** Adds the chosen servers. One without all its keys comes switched off, and is in `skipped` as `needsKeys` too; the
 * others stay on or off as they were. One that the bot has from an earlier import without keys gets those that are brought
 * now; it goes on then, if it was off for them. Any other server of that name is the bot's own and is left alone (`ownKept`).
 * When it is the same server, what there is to tell of it is told again: a run cut off after adding it could not. */
export async function writeMcp(d: McpDeps, stage: string, bot: string, chosen: string[]): Promise<WriterReport> {
  const report = { done: 0, skipped: [] as WriterReport['skipped'], warnings: [] as WriterWarning[] }
  const config = readStageJson(stage, 'config.json', StagedConfig)
  const there = new Map((await d.admin.mcpServers(bot)).map((s) => [s.name, s]))
  const entries = there.size ? ownEntries(d.layout, bot) : {}
  for (const name of new Set(chosen)) {
    const skip = (reason: SkipReason, missing?: string[]) => void report.skipped.push({ name, reason, ...(missing ? { missing } : {}) })
    const server = config && Object.hasOwn(config.mcp_servers, name) ? config.mcp_servers[name] : null
    const missing = config && Object.hasOwn(config.missing_keys, name) ? config.missing_keys[name] : []
    const needsKeys = missing.length > 0
    const own = there.get(name)
    if (OWN_SERVERS.includes(name)) {
      skip('ownKept')
      continue
    }
    if (!own && (!isObject(server) || !name.trim() || /\p{Cc}/u.test(name))) {
      skip('unreadable')
      continue
    }
    const entry = isObject(server) ? (withoutNulls(server) as Record<string, unknown>) : {}
    if (own) {
      const secrets = new Set([...missing, ...(config && Object.hasOwn(config.secret_places, name) ? config.secret_places[name] : [])])
      const has = isObject(server) && Object.hasOwn(entries, name) ? compare(server, entries[name], secrets) : 'other'
      if (has !== 'keyless' || !d.keys || isDeepStrictEqual(withoutSwitch(entry), withoutSwitch(entries[name]))) {
        // A changed one that could have got its keys did not get them.
        if (has === 'other' || (has === 'changed' && d.keys && [...secrets].some((p) => !missing.includes(p)))) skip('ownKept')
        else {
          skip('exists')
          if (has === 'keyless' && needsKeys && !own.enabled) skip('needsKeys', missing)
          if (d.usesSourcePath.includes(name)) report.warnings.push({ name, code: 'usesSourcePath' })
        }
        continue
      }
      // The engine writes into the entry that is there, so "on" has to be said.
      if (own.enabled) delete entry.disabled
      if (own.enabled || !Object.hasOwn(entry, 'enabled')) entry.enabled = true
    }
    if (needsKeys) {
      entry.enabled = !!own?.enabled
      delete entry.disabled // an older spelling that would win over `enabled`
    }
    try {
      await d.admin.addMcpServer(name, entry, bot)
    } catch (e) {
      logFailure('an MCP server could not be written', e)
      skip('failed')
      continue
    }
    report.done++
    if (needsKeys) skip('needsKeys', missing)
    if (d.usesSourcePath.includes(name)) report.warnings.push({ name, code: 'usesSourcePath' })
  }
  return report
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** A null in the stage stands for a missing key. */
function withoutNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.filter((x) => x !== null).map(withoutNulls)
  if (!isObject(v)) return v
  return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (x === null ? [] : [[k, withoutNulls(x)]])))
}

/** The bot's servers as they are stored: the engine lists only a part of each. They hold keys, so they go no further than
 * the comparison. */
function ownEntries(layout: BuiltinLayout, bot: string): Record<string, unknown> {
  try {
    const servers: unknown = parse(fs.readFileSync(join(botDir(layout, bot), 'config.yaml'), 'utf8'))?.mcp_servers
    return isObject(servers) ? servers : {}
  } catch {
    return {}
  }
}

function withoutSwitch(v: unknown): unknown {
  if (!isObject(v)) return v
  const { enabled: _enabled, disabled: _disabled, ...rest } = v
  return rest
}

/** The server of the stage beside the bot's: `keyless` when nothing but values at the places in `secrets` is missing from
 * the bot's, or nothing at all; `changed` when it is the same server with other settings; or else `other`. */
function compare(staged: Record<string, unknown>, own: unknown, secrets: ReadonlySet<string>): 'keyless' | 'changed' | 'other' {
  if (!isObject(own)) return 'other'
  if (lacksOnly(withoutSwitch(staged), withoutSwitch(own), secrets, '')) return 'keyless'
  const isSame = (k: string) => secrets.has(k) || (staged[k] ?? null) === (own[k] ?? null)
  const args = (v: unknown) => (Array.isArray(v) ? v : [])
  return isSame('url') && isSame('command') && listLacksOnly(args(staged.args), args(own.args), secrets, 'args', true) ? 'changed' : 'other'
}

function lacksOnly(staged: unknown, own: unknown, secrets: ReadonlySet<string>, path: string): boolean {
  if (Array.isArray(staged)) return Array.isArray(own) && listLacksOnly(staged, own, secrets, path, false)
  if (!isObject(staged)) return staged !== null && staged === own
  if (!isObject(own) || Object.keys(own).some((k) => !Object.hasOwn(staged, k))) return false
  return Object.entries(staged).every(([k, v]) => {
    const place = path ? `${path}.${k}` : k
    return Object.hasOwn(own, k) ? lacksOnly(v, own[k], secrets, place) : v === null || secrets.has(place)
  })
}

/** A secret that is missing in a list leaves no gap there. `anySecret`: one that is there can have any value. */
function listLacksOnly(staged: unknown[], own: unknown[], secrets: ReadonlySet<string>, path: string, anySecret: boolean, i = 0, j = 0): boolean {
  if (i === staged.length) return j === own.length
  const place = `${path}.${i}`
  const isSecret = secrets.has(place)
  const next = (to: number) => listLacksOnly(staged, own, secrets, path, anySecret, i + 1, to)
  return (j < own.length && ((isSecret && anySecret) || lacksOnly(staged[i], own[j], secrets, place)) && next(j + 1)) || (isSecret && next(j))
}

// --- schedules

export interface ScheduleDeps {
  cron: Pick<CronAdmin, 'cronJobs' | 'cronCreate' | 'cronPause' | 'cronDelete' | 'cronUpdate'>
  layout: BuiltinLayout
  /** The folder of the old install. */
  sourcePath: string
  /** `renames` of `writeSkills` for this bot. */
  skillNames: Readonly<Record<string, string>>
  now?: () => number
}

type Job = Record<string, unknown>

const StagedCron = z.object({
  jobs: z.array(z.record(z.string(), z.unknown())),
  missing_keys: z.record(z.string(), z.array(z.string())),
  missing_scripts: z.array(z.object({ id: z.unknown() })),
  importable: z.boolean().optional(),
  names: z.array(z.string()).optional()
})

/** Taken over as they are, when the job is made. */
const CREATE_FIELDS = ['timezone', 'no_agent', 'grace_minutes', 'catch_up', 'wrap_response', 'enabled_toolsets', 'script'] as const
/** The engine takes these only for a job that is there. */
const UPDATE_FIELDS = ['failure_deliver', 'reasoning_effort', 'monitor_script', 'monitor_url', 'interpreter', 'attach_to_session'] as const
const MODEL_FIELDS = ['model', 'provider', 'base_url']
/** What this file handles one by one, and the engine's own notes on past and coming runs. */
const KNOWN_FIELDS = new Set<string>([
  ...CREATE_FIELDS, ...UPDATE_FIELDS, ...MODEL_FIELDS, 'id', 'name', 'prompt', 'schedule', 'schedule_display', 'repeat', 'deliver', 'origin', 'skill', 'skills',
  'workdir', 'context_from', 'enabled', 'state', 'created_at', 'updated_at', 'next_run_at', 'failure_streak', 'monitor_state', 'canonical_completions',
  'fire_claim', 'run_claim', 'pending_slot', 'execution_id', 'latest_execution', 'live_execution', 'preflight_alerted', 'profile', 'profile_name', 'is_default_profile'
])
const RUN_NOTES = /^(_|last_|paused_|manual_run_|quota_hold_|model_|provider_)/

/**
 * Makes the jobs, one after the other and each switched off, so that nothing runs twice or sends to a chat of the old
 * install. The bot's own model is used, and the new names of its skills. One that the bot has by name is left alone
 * (`exists`, or `ownKept` when it does something else); two source jobs of one name need two. Not made: a one-time job that
 * has run (`filtered`), one whose script is not there (`unreadable`), and one whose script has the name of another script of
 * the bot (`ownKept`, with the script in its name). One whose folder, prompt or script names the old install comes as it is, with the warning
 * `usesSourcePath`. Jobs of a source that cannot be converted are only named (`setUpAgain`).
 */
export async function writeSchedules(d: ScheduleDeps, stage: string, bot: string): Promise<WriterReport> {
  const report = { done: 0, skipped: [] as WriterReport['skipped'], warnings: [] as WriterWarning[] }
  const staged = readStageJson(stage, 'cron.json', StagedCron)
  if (!staged) return { ...report, skipped: [{ name: 'cron.json', reason: 'unreadable' }] }
  if (staged.importable === false) return { ...report, skipped: (staged.names ?? []).map((name) => ({ name, reason: 'setUpAgain' })) }

  const there: Job[] = (await d.cron.cronJobs(bot)).map((j) => ({ ...j }))
  const noScript = new Set(staged.missing_scripts.map((m) => String(m.id)))
  const newIds = new Map<string, string>()
  const usesSource = folderFinder(d.sourcePath)
  for (const job of sourcesFirst(staged.jobs)) {
    const id = String(job.id)
    const name = jobName(job)
    const skip = (reason: SkipReason, missing?: string[]) => void report.skipped.push({ name, reason, ...(missing ? { missing } : {}) })
    const warn = (code: WriterWarning['code'], detail?: string) => void report.warnings.push({ name, code, ...(detail ? { detail } : {}) })
    const missing = Object.hasOwn(staged.missing_keys, id) ? staged.missing_keys[id] : []
    const schedule = scheduleText(job.schedule)
    const { input, dropped } = jobInput(job, name, schedule ?? '', newIds, d.skillNames)
    /** The last settings of a job that is there, and all there is to tell of it. */
    const finish = async (own: Job, scripts: string[]) => {
      if (missing.length) skip('needsKeys', missing)
      dropped.push(...(await setRest(d, own, job, bot)), ...Object.keys(job).filter((k) => !KNOWN_FIELDS.has(k) && !RUN_NOTES.test(k) && says(job[k])))
      if (MODEL_FIELDS.some((k) => given(job[k]))) warn('modelCleared')
      if (dropped.length) warn('fieldsDropped', dropped.join(', '))
      if ([text(input.workdir), text(input.prompt), ...scripts].some(usesSource)) warn('usesSourcePath')
    }

    const at = there.findIndex((j) => text(j.name) === name)
    if (at >= 0) {
      const [own] = there.splice(at, 1)
      newIds.set(id, String(own.id))
      const isSame = text(own.prompt) === text(job.prompt)
      skip(isSame ? 'exists' : 'ownKept')
      // Switched off, never run and with this prompt: ours. A run cut off right after making it did not get to this.
      if (own.state === 'paused' && !own.last_run_at && isSame) {
        const scripts = stagedScripts(d.layout, stage, job)
        await finish(own, Array.isArray(scripts) ? scripts.map((s) => s.content.toString('utf8')) : [])
      }
      continue
    }
    if (isFinished(job, (d.now ?? Date.now)())) skip('filtered')
    else if (noScript.has(id) || !schedule) skip('unreadable')
    else {
      let madeId: string | null = null
      let scripts: string[] = []
      try {
        const brought = bringScripts(d.layout, stage, bot, job)
        if (!Array.isArray(brought)) {
          report.skipped.push({ name: brought.reason === 'ownKept' ? `${name} (${brought.script})` : name, reason: brought.reason })
          continue
        }
        scripts = brought
        const made = await d.cron.cronCreate(input, bot)
        madeId = String(made.id)
        if (made.enabled !== false || made.state !== 'paused') await d.cron.cronPause(madeId, bot)
      } catch (e) {
        logFailure('a schedule could not be written', e)
        skip('failed')
        if (madeId && !(await d.cron.cronDelete(madeId, bot).then(() => true, () => false))) warn('notPaused')
        continue
      }
      report.done++
      newIds.set(id, madeId)
      await finish({ id: madeId }, scripts)
    }
  }
  return report
}

const given = (v: unknown): boolean => v !== null && v !== undefined && v !== ''
/** Whether an unknown field holds anything worth telling. */
const says = (v: unknown): boolean => given(v) && v !== false && !(typeof v === 'object' && Object.keys(v as object).length === 0)
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const list = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')

/** The engine names a job after its prompt when it has no name. Always sent, so that a repeated run finds it again. */
const jobName = (job: Job): string => text(job.name) || text(job.prompt).slice(0, 50).trim() || list(job.skills)[0] || text(job.script) || 'cron job'

/** A job that reads another one's result comes after it, so that its new id is known. Two that wait for each other keep their order. */
function sourcesFirst(jobs: Job[]): Job[] {
  const out: Job[] = []
  const left = [...jobs]
  while (left.length) {
    const waits = (j: Job) => list(j.context_from).some((id) => left.some((o) => o !== j && o.id === id))
    const next = left.findIndex((j) => !waits(j))
    out.push(...left.splice(Math.max(next, 0), 1))
  }
  return out
}

/** As the engine reads a schedule in a request. */
function scheduleText(v: unknown): string | null {
  if (!isObject(v)) return text(v) || null
  if (v.kind === 'cron') return text(v.expr) || null
  if (v.kind === 'interval') return typeof v.minutes === 'number' && v.minutes > 0 ? `every ${v.minutes}m` : null
  return v.kind === 'once' ? text(v.run_at) || null : null
}

const isOnce = (job: Job): boolean => isObject(job.schedule) && job.schedule.kind === 'once'

function isFinished(job: Job, now: number): boolean {
  if (job.state === 'completed') return true
  return isOnce(job) && Date.parse(text((job.schedule as Job).run_at)) <= now
}

function jobInput(job: Job, name: string, schedule: string, newIds: Map<string, string>, skillNames: Readonly<Record<string, string>>): { input: CronJobInput; dropped: string[] } {
  const dropped: string[] = []
  const input: Record<string, unknown> = { paused: true, schedule, name }
  if (given(job.prompt)) input.prompt = job.prompt
  for (const k of CREATE_FIELDS) if (given(job[k])) input[k] = job[k]
  const skills = list(given(job.skills) ? job.skills : job.skill).map((s) => (Object.hasOwn(skillNames, s.trim()) ? skillNames[s.trim()] : s))
  if (skills.length) input.skills = skills

  // The count goes on where it was. A one-time job has none.
  const repeat = isObject(job.repeat) ? job.repeat : {}
  if (typeof repeat.times === 'number' && !isOnce(job)) input.repeat = Math.max(1, repeat.times - (typeof repeat.completed === 'number' ? repeat.completed : 0))

  if (given(job.workdir)) {
    if (isFolder(job.workdir)) input.workdir = job.workdir
    else dropped.push('workdir')
  }
  // The engine refuses a job for the chat of a bot that is not here, and the old bots have other ids now.
  const targets = list(job.deliver).flatMap((t) => t.split(',')).map((t) => t.trim()).filter(Boolean)
  const usable = targets.filter((t) => !/^bot-chat:./i.test(t))
  if (usable.length < targets.length) dropped.push('deliver')
  input.deliver = usable.join(',') || 'local'
  if (usable.includes('origin') && says(job.origin)) dropped.push('origin')

  const from = list(job.context_from)
  const now = from.flatMap((id) => (id === job.id || id === 'self' ? ['self'] : (newIds.get(id) ?? [])))
  if (now.length) input.context_from = now
  if (now.length < from.length) dropped.push('context_from')
  return { input: input as unknown as CronJobInput, dropped }
}

function isFolder(v: unknown): boolean {
  try {
    return typeof v === 'string' && isAbsolute(v) && fs.statSync(v).isDirectory()
  } catch {
    return false
  }
}

/** The settings that a job can only get once it is there. Returns those that the engine refused. */
async function setRest(d: ScheduleDeps, own: Job, job: Job, bot: string): Promise<string[]> {
  const refused: string[] = []
  for (const k of UPDATE_FIELDS) {
    if (!given(job[k]) || given(own[k])) continue
    try {
      await d.cron.cronUpdate(String(own.id), { [k]: job[k] } as CronJobUpdates, bot)
    } catch (e) {
      logFailure('a setting of a schedule could not be written', e)
      refused.push(k)
    }
  }
  return refused
}

/** Whether a text names this folder or a place in it, also through `~` or `$HOME`. As the scan does for MCP servers
 * (`names_folder` in engine/importer/import_shared.py), but a full stop behind it can end a sentence. */
function folderFinder(folder: string): (text: string) => boolean {
  const spellings = (path: string): string[] => {
    try {
      return [resolve(path), fs.realpathSync(path)]
    } catch {
      return [resolve(path)] // not there any more
    }
  }
  const places = new Set(spellings(folder))
  for (const place of [...places]) {
    for (const home of spellings(homedir())) {
      if (place !== home && inside(place, home)) for (const h of ['~', '$HOME', '${HOME}']) places.add(`${h}/${relative(home, place)}`)
    }
  }
  const any = [...places].map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const named = new RegExp(`(?<![\\p{L}\\p{N}_.-])(?:${any})(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_])`, 'u')
  return (t) => named.test(t)
}

/** The job's scripts in the stage, or the first one that is not there. */
function stagedScripts(layout: BuiltinLayout, stage: string, job: Job): { script: string; reason: 'unreadable' } | { parts: string[]; content: Buffer; mode: number }[] {
  const root = assertBuiltinPath(stage, layout)
  const copies: { parts: string[]; content: Buffer; mode: number }[] = []
  for (const script of [...list(job.script), ...list(job.monitor_script)]) {
    const parts = nameParts(script)
    const stat = parts && statNoLink(root, ['scripts', ...parts])
    if (!parts || !stat || stat === 'missing' || !stat.isFile()) return { script, reason: 'unreadable' }
    copies.push({ parts, content: fs.readFileSync(join(root, 'scripts', ...parts)), mode: (stat.mode & 0o700) | 0o600 })
  }
  return copies
}

/** Copies the job's scripts into the bot's folder and returns their text, or the first one that cannot come; nothing is replaced. */
function bringScripts(layout: BuiltinLayout, stage: string, bot: string, job: Job): { script: string; reason: 'unreadable' | 'ownKept' } | string[] {
  const copies = stagedScripts(layout, stage, job)
  if (!Array.isArray(copies)) return copies
  const target = join(botDir(layout, bot), 'scripts')
  for (const c of copies) {
    const file = targetIn(target, c.parts, layout)
    const there = fs.lstatSync(file, { throwIfNoEntry: false })
    if (there) {
      if (there.isFile() && fs.readFileSync(file).equals(c.content)) continue
      return { script: c.parts.join('/'), reason: 'ownKept' }
    }
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, c.content, { mode: c.mode })
    fs.renameSync(tmp, file)
  }
  return copies.map((c) => c.content.toString('utf8'))
}

// --- Telegram

export interface TelegramDeps {
  admin: Pick<EngineAdmin, 'messagingPlatforms' | 'updatePlatform'>
  layout: BuiltinLayout
}

const TELEGRAM = 'Telegram'
const TOKEN = 'TELEGRAM_BOT_TOKEN'
const ALLOWED = 'TELEGRAM_ALLOWED_USERS'
const StagedTelegram = z.object({ env: z.record(z.string(), z.string().nullable()), missing_keys: z.array(z.string()) })

function ownToken(layout: BuiltinLayout, bot: string): string | null {
  try {
    return parseEnv(fs.readFileSync(join(botDir(layout, bot), '.env'), 'utf8'))[TOKEN] ?? null
  } catch {
    return null
  }
}

/** Stores the agent's Telegram bot switched off: one token can be in use in one place only, and the old install may still
 * run. It is never tried out here. A bot that has a token is left alone (`exists` when it is this one,
 * which cannot be told without the keys, or else `ownKept`), and so is any setting it has (`allowedUsersKept`). */
export async function writeTelegram(d: TelegramDeps, stage: string, bot: string, keys: boolean): Promise<WriterReport> {
  const report: WriterReport = { done: 0, skipped: [] }
  const skip = (name: string, reason: SkipReason, missing?: string[]) => void report.skipped.push({ name, reason, ...(missing ? { missing } : {}) })
  const staged = readStageJson(stage, 'telegram.json', StagedTelegram)
  if (!staged) {
    skip(TELEGRAM, 'unreadable')
    return report
  }
  if (!Object.keys(staged.env).length) return report
  try {
    const fields = (await d.admin.messagingPlatforms(bot)).find((p) => p.id === 'telegram')?.envVars
    if (fields?.find((f) => f.key === TOKEN)?.isSet) skip(TELEGRAM, staged.env[TOKEN] && staged.env[TOKEN] === ownToken(d.layout, bot) ? 'exists' : 'ownKept')
    else if (!keys || !staged.env[TOKEN]) skip(TELEGRAM, 'needsKeys', staged.missing_keys.length ? staged.missing_keys : [TOKEN])
    else if (!fields) skip(TELEGRAM, 'noCounterpart')
    else {
      const unknown: string[] = []
      const env: Record<string, string> = {}
      for (const [key, value] of Object.entries(staged.env)) {
        const field = fields.find((f) => f.key === key)
        if (!value) continue
        if (!field) unknown.push(key)
        else if (!field.isSet) env[key] = value
      }
      // Off first, in a step of its own: the engine stores the token before the switch, and a token alone means on.
      await d.admin.updatePlatform('telegram', { enabled: false }, bot)
      await d.admin.updatePlatform('telegram', { enabled: false, env }, bot)
      report.done = 1
      if (staged.missing_keys.length) skip(TELEGRAM, 'needsKeys', staged.missing_keys)
      if (staged.env[ALLOWED] && !(ALLOWED in env) && !unknown.includes(ALLOWED)) report.warnings = [{ name: TELEGRAM, code: 'allowedUsersKept' }]
      for (const key of unknown) skip(key, 'noCounterpart')
    }
  } catch (e) {
    logFailure('Telegram could not be written', e)
    skip(TELEGRAM, 'failed')
  }
  return report
}
