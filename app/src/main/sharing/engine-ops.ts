import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse, parseDocument } from 'yaml'
import type { MemoryBackend } from '../../shared/engine'
import { LocalizedError } from '../../shared/i18n/errors'
import { SHARE_PROFILE } from '../../shared/sharing'
import type { EngineAdmin } from '../admin/admin'
import { NISSO_MEMORY_AUX_TASKS, pinMemoryAuxModels } from '../engine/builtin-config'
import { childEnv } from '../engine/env'
import { corePython, readPackManifest } from '../engine/pack-manifest'
import { assertBuiltinPath, type BuiltinLayout } from '../engine/paths'
import { readEngineState } from '../engine/state'
import type { Engine, EngineMode, EngineStatus } from '../engine/types'
import type { EngineHttp } from '../engine-api/http'
import { nissoDbId } from '../memory/nisso-view'
import type { RunCli } from '../memory/sink'
import { modelKeyNames } from './model-keys'
import { usesClaudeSubscription, type ShareSource } from './profile-files'
import type { ShareEngineOps } from './service'

// What a share needs of the built-in engine: its profile's files, the plugins' scripts, and what the running engine
// says about itself.

type Run = (file: string, args: string[], o: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<{ code: number; stdout: string }>

export interface EngineOpsDeps {
  layout: BuiltinLayout
  engine: { mode(): EngineMode; status(): EngineStatus; cli: Engine['cli']; ensureProfilePlugins?: Engine['ensureProfilePlugins'] }
  http: Pick<EngineHttp, 'get'>
  admin: Pick<EngineAdmin, 'deleteProfile' | 'toolsets'>
  chat: { interruptProfile(profile: string): Promise<void> }
  memoryBackend(): MemoryBackend
  /** nisso_memory's own command line. */
  nissoCli: RunCli
  run?: Run
}

/** Longer than the engine itself waits: 300 s when its gateway makes the profile (hermes_cli/profile_provision_gateway.py). */
const CREATE_TIMEOUT_MS = 330_000
const SELFTEST_TIMEOUT_MS = 180_000
const STOP_TIMEOUT_MS = 20_000
/** What else must be ended does not wait longer than this for the turns. */
const INTERRUPT_TIMEOUT_MS = 10_000

const defaultRun: Run = (file, args, o) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { env: o.env, timeout: o.timeoutMs }, (err, stdout) => {
      // A script that says no still answers; one that did not start, or did not end in time, does not.
      if (err && typeof err.code !== 'number') return reject(err)
      resolve({ code: err ? Number(err.code) : 0, stdout: String(stdout) })
    })
  })

/** The last line of a script's output, which is one JSON object. */
function answerOf(stdout: string): Record<string, unknown> {
  const answer: unknown = JSON.parse(stdout.trim().split('\n').at(-1) ?? '')
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) throw new Error('no answer')
  return answer as Record<string, unknown>
}

/** The text of a file; null when there is none. Any other trouble is an error. */
function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
}

const isDirectory = (p: string): boolean => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true

/** The active engine's Python, and the folders of the two plugins; null without any of these. */
function plugins(layout: BuiltinLayout): { python: string; jail: string; memory: string } | null {
  const id = readEngineState(layout).core.active
  if (!id) return null
  try {
    const dir = layout.runtime(id)
    const m = readPackManifest(dir)
    const python = corePython(dir, m)
    const { nissoJail, nissoMemory } = m.plugins ?? {}
    return python && nissoJail && nissoMemory ? { python, jail: join(dir, nissoJail), memory: join(dir, nissoMemory) } : null
  } catch {
    return null
  }
}

/** Whether the installed engine's plugins know sharing. The plugins of an older one lack these files. */
export function packKnowsSharing(layout: BuiltinLayout): boolean {
  const p = plugins(layout)
  return p !== null && [...['stop.py', 'selftest.py', 'rules.py'].map((f) => join(p.jail, f)), join(p.memory, 'share.py')].every((f) => fs.existsSync(f))
}

/** Whether the installed engine can give a shared bot its source's Hindsight bank (nisso_memory/hindsight_share.py). */
export function packKnowsHindsightShares(layout: BuiltinLayout): boolean {
  const p = plugins(layout)
  return p !== null && packKnowsSharing(layout) && fs.existsSync(join(p.memory, 'hindsight_share.py'))
}

/** The share profiles on the disk. */
export function shareProfiles(layout: BuiltinLayout): string[] {
  const dir = join(layout.home, 'profiles')
  if (!isDirectory(dir)) return []
  return fs.readdirSync(dir).filter((n) => SHARE_PROFILE.test(n) && isDirectory(join(dir, n)))
}

/** Whether the engine may run turns in another process than the one that answers the app (`dashboard.turn_isolation`). */
function turnsRunElsewhere(layout: BuiltinLayout): boolean {
  const config: unknown = parse(readText(join(layout.home, 'config.yaml')) ?? '', { version: '1.1', logLevel: 'error' })
  const dashboard = (config as { dashboard?: unknown } | null)?.dashboard
  const v = (dashboard as { turn_isolation?: unknown } | null | undefined)?.turn_isolation
  return !['', 'false', '0', 'no', 'off', 'null', 'undefined'].includes(String(v).trim().toLowerCase())
}

/** What writeFiles wrote to config.yaml, as JSON. Holds keys, as the config does. */
const WRITTEN = 'nisso-config.written'

/** What a config says, as JSON; without the side tasks' models, which the app itself pins there (pinMemoryAuxModels). */
function configText(yaml: string): string {
  const config: unknown = parse(yaml, { version: '1.1', logLevel: 'error' })
  const aux = (config as { auxiliary?: unknown } | null)?.auxiliary
  if (typeof aux === 'object' && aux !== null) {
    for (const task of NISSO_MEMORY_AUX_TASKS) delete (aux as Record<string, unknown>)[task]
    if (!Object.keys(aux).length) delete (config as { auxiliary?: unknown }).auxiliary
  }
  return JSON.stringify(config)
}

// ---- skills

/** The skills that the source bot has switched off. */
function disabledSkills(sourceHome: string): Set<string> {
  const text = readText(join(sourceHome, 'config.yaml'))
  const skills = (text === null ? null : (parse(text, { version: '1.1', logLevel: 'error' }) as { skills?: unknown } | null))?.skills as
    | { disabled?: unknown; platform_disabled?: { cli?: unknown } }
    | undefined
  return new Set([skills?.disabled, skills?.platform_disabled?.cli].flatMap((v) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : [])))
}

function isDisabledSkill(dir: string, off: Set<string>): boolean {
  const text = readText(join(dir, 'SKILL.md'))
  if (text === null) return false
  const name = /^name:[ \t]*["']?(.*?)["']?[ \t]*\r?$/m.exec(text)?.[1]
  return off.has(basename(dir)) || (name !== undefined && off.has(name))
}

/** Whether two folders hold the same: names, kinds, and the bytes of the files. */
function sameTree(a: string, b: string): boolean {
  const sa = fs.lstatSync(a)
  const sb = fs.lstatSync(b)
  if (sa.isDirectory() !== sb.isDirectory() || sa.isFile() !== sb.isFile()) return false
  if (sa.isFile()) return sa.size === sb.size && fs.readFileSync(a).equals(fs.readFileSync(b))
  if (!sa.isDirectory()) return false
  const names = fs.readdirSync(a).sort()
  const other = fs.readdirSync(b).sort()
  return names.length === other.length && names.every((n, i) => n === other[i] && sameTree(join(a, n), join(b, n)))
}

/**
 * A copy, made anew at every write. The engine's `skills.external_dirs` could name the source's folder instead, but the jail
 * cannot read that; and the engine writes into a skills folder, so a link would let a share write into the owner's.
 * Nothing hidden is copied (keys may be there), and no link.
 */
async function copySkills(sourceHome: string, dest: string): Promise<void> {
  const from = join(sourceHome, 'skills')
  fs.rmSync(dest, { recursive: true, force: true })
  fs.mkdirSync(dest)
  if (!isDirectory(from)) return
  const off = disabledSkills(sourceHome)
  const wanted = (p: string): boolean => {
    if (p === from) return true
    // The engine's list of the skills that came with it: without that it would take them for the user's own.
    if (basename(p).startsWith('.') && p !== join(from, '.bundled_manifest')) return false
    const s = fs.lstatSync(p)
    return s.isFile() || (s.isDirectory() && !isDisabledSkill(p, off))
  }
  await fs.promises.cp(from, dest, { recursive: true, filter: wanted, mode: fs.constants.COPYFILE_FICLONE })
}

// ---- the source

const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** As the engine reads a `.env`. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.replace(/^\ufeff/, '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    const double = /^"((?:[^"\\]|\\.)*)"/.exec(m[2])
    const single = /^'((?:[^'\\]|\\.)*)'/.exec(m[2])
    if (double) out[m[1]] = double[1].replace(/\\(["\\nrt])/g, (_all, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c)
    else if (single) out[m[1]] = single[1].replace(/\\(['\\])/g, '$1')
    else out[m[1]] = m[2].replace(/(^|\s)#.*$/, '').trim()
  }
  return out
}

/** The bot's Hindsight bank, as the app wrote it into its settings (writeHindsightConfig); null without one. */
function hindsightBank(home: string): string | null {
  try {
    const c = JSON.parse(readText(join(home, 'hindsight', 'config.json')) ?? 'null') as { bank_id?: unknown } | null
    return typeof c?.bank_id === 'string' && c.bank_id ? c.bank_id : null
  } catch {
    return null
  }
}

/** The settings of the bot that is shared; null when there is no such bot. `memory`: its memory is needed too. */
export function createShareSource(d: Pick<EngineOpsDeps, 'layout' | 'nissoCli' | 'memoryBackend'>) {
  return async (profile: string, o: { memory: boolean }): Promise<ShareSource | null> => {
    if (!PROFILE.test(profile) || SHARE_PROFILE.test(profile)) return null
    const home = profile === 'default' ? d.layout.home : join(d.layout.home, 'profiles', profile)
    if (!isDirectory(home)) return null
    const configYaml = readText(join(home, 'config.yaml')) ?? ''
    let memoryDbId: string | null = null
    let memoryBank: string | null = null
    if (o.memory && d.memoryBackend() === 'hindsight') memoryBank = hindsightBank(home)
    else if (o.memory) {
      memoryDbId = nissoDbId(home)
      if (!memoryDbId) {
        // A memory from before sharing gets its id when the owner's side opens it.
        await d.nissoCli(['stats', '--home', home], '').catch(() => undefined)
        memoryDbId = nissoDbId(home)
      }
    }
    return {
      configYaml,
      env: parseEnv(readText(join(home, '.env')) ?? ''),
      home,
      agentId: profile,
      soul: readText(join(home, 'SOUL.md')) ?? '',
      modelKeyNames: modelKeyNames(configYaml),
      memoryDbId,
      ...(memoryBank !== null ? { memoryBank } : {})
    }
  }
}

// ---- the operations

/** A path in a share's profile; nowhere else. */
function shareProfilePath(layout: BuiltinLayout, name: string, ...rest: string[]): string {
  if (!SHARE_PROFILE.test(name)) throw new Error('not a share')
  return assertBuiltinPath(join(layout.home, 'profiles', name, ...rest), layout)
}

/** nisso_jail's mark of the conversations that had the guest's own tools on offer (Task 3's `MARK_FILE`). */
export const GUEST_TOOLS_MARK = 'nisso-guest-tools.json'
const MARK_LIMIT = 16 * 1024 * 1024

/** Whether the engine marked this conversation of the share as one that had the guest's tools. No file: none. Null: a file
 * that cannot be read (a link, too big, not the shape). */
export function guestToolsMark(layout: BuiltinLayout, profile: string, session: string): boolean | null {
  const file = join(shareProfilePath(layout, profile), GUEST_TOOLS_MARK)
  let fd: number
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? false : null
  }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > MARK_LIMIT) return null
    const v: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'))
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
    const { version, sessions } = v as { version?: unknown; sessions?: unknown }
    if (version !== 1 || !Array.isArray(sessions) || !sessions.every((x) => typeof x === 'string')) return null
    return sessions.includes(session)
  } catch {
    return null
  } finally {
    fs.closeSync(fd)
  }
}

/** nisso_jail's record of the turn that runs in each conversation of the share (Ruling R9). */
export const GUEST_TOOLS_TURNS = 'nisso-guest-turns.json'

/** The turn that nisso_jail recorded for a conversation, and whether it ended (on_session_end). */
export interface GuestToolsTurn {
  turn: string
  ended: boolean
}

/** The engine's id of the turn that nisso_jail recorded last for the conversation; null for none, or no file. Throws when the
 * file cannot be read (a link, too big, not the shape): then no call passes. */
export function guestToolsTurn(layout: BuiltinLayout, profile: string, session: string): GuestToolsTurn | null {
  const file = join(shareProfilePath(layout, profile), GUEST_TOOLS_TURNS)
  let fd: number
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error('the record of the turns cannot be read')
  }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > MARK_LIMIT) throw new Error('the record of the turns is not a file')
    const v: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'))
    const isRecord = v !== null && typeof v === 'object' && !Array.isArray(v) && (v as { version?: unknown }).version === 1
    const { turns, ended = {} } = isRecord ? (v as { turns?: unknown; ended?: unknown }) : {}
    const isMap = (m: unknown): m is Record<string, unknown> =>
      m !== null && typeof m === 'object' && !Array.isArray(m) && Object.values(m).every((x) => typeof x === 'string' && x !== '')
    if (!isMap(turns) || !isMap(ended)) throw new Error('the record of the turns is not one')
    if (!Object.hasOwn(turns, session)) return null
    const turn = turns[session] as string
    return { turn, ended: Object.hasOwn(ended, session) && ended[session] === turn }
  } finally {
    fs.closeSync(fd)
  }
}

/** The same, a file that cannot be read holding every one: the engine itself reads it so. */
export function guestToolsMarked(layout: BuiltinLayout, profile: string, session: string): boolean {
  return guestToolsMark(layout, profile, session) ?? true
}

export function createShareEngineOps(d: EngineOpsDeps): ShareEngineOps {
  const { layout } = d
  const run = d.run ?? defaultRun

  const inProfile = (name: string, ...rest: string[]): string => shareProfilePath(layout, name, ...rest)
  const ownEngine = (): void => {
    // In the other mode these would reach the user's own engine.
    if (d.engine.mode() !== 'builtin') throw new LocalizedError('sharing.builtinOnly')
  }
  const write = (name: string, file: string, text: string): void => {
    const dir = inProfile(name)
    const target = join(dir, file)
    const tmp = inProfile(name, `${file}.${process.pid}.tmp`)
    try {
      fs.rmSync(tmp, { force: true })
      fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmp, target)
    } catch (e) {
      fs.rmSync(tmp, { force: true })
      throw e
    }
  }
  const script = (file: string, args: string[], timeoutMs: number) => {
    const p = plugins(layout)
    if (!p) throw new LocalizedError('sharing.engineOld')
    return run(p.python, ['-I', '-B', join(p.jail, file), ...args], { env: childEnv('engine', layout), timeoutMs })
  }

  return {
    async createProfile(name) {
      inProfile(name)
      ownEngine()
      const r = await d.engine.cli(['profile', 'create', name, '--no-alias', '--no-credentials'], {
        homeShim: true,
        timeoutMs: CREATE_TIMEOUT_MS,
        // The engine's installer of default plugins would write into the config, even long after this command.
        env: { HERMES_DISABLE_LAZY_INSTALLS: '1' }
      })
      const fail = (text: string) => new LocalizedError('engine.profileCliFailed', { detail: text.trim().split('\n').at(-1) ?? '' })
      if (r.code !== 0) throw fail(r.stderr.trim() || r.stdout)
      // A running gateway makes the profile in its own environment, so it may have started that installer all the same.
      const going = r.stdout.split('\n').find((l) => l.includes('default plugins') && l.includes('background'))
      if (going) throw fail(going)
    },

    async deleteProfile(name) {
      const dir = inProfile(name)
      ownEngine()
      if (!fs.existsSync(dir)) return
      await d.admin.deleteProfile(name)
      if (fs.existsSync(dir)) throw new LocalizedError('engine.profileCliFailed', { detail: name })
    },

    async writeFiles(name, files, sourceHome) {
      const dir = inProfile(name)
      if (!isDirectory(dir)) throw new LocalizedError('sharing.profileGone')
      // What an app that quit meanwhile left.
      for (const n of fs.readdirSync(dir)) if (/\.\d+\.tmp$/.test(n)) fs.rmSync(inProfile(name, n), { recursive: true, force: true })
      fs.rmSync(inProfile(name, WRITTEN), { force: true })
      // The rules first: whatever of the rest is missing, they hold.
      write(name, 'nisso-share.json', files.shareJson)
      if (files.jailJson !== null) write(name, 'nisso-jail.json', files.jailJson)
      else fs.rmSync(inProfile(name, 'nisso-jail.json'), { force: true })
      write(name, '.env', files.env)
      write(name, 'SOUL.md', files.soul)

      const skills = inProfile(name, 'skills')
      const copy = inProfile(name, `.skills.${process.pid}.tmp`)
      await copySkills(sourceHome, copy)
      // A share that runs reads this folder; a policy read in between would kill its commands. So leave it when it is the same.
      if (isDirectory(skills) && !fs.lstatSync(skills).isSymbolicLink() && sameTree(copy, skills)) fs.rmSync(copy, { recursive: true, force: true })
      else {
        fs.rmSync(skills, { recursive: true, force: true })
        fs.renameSync(copy, skills)
      }
      const cwd = inProfile(name, 'engine-cwd') // empty: the engine takes instructions from what is in it
      fs.rmSync(cwd, { recursive: true, force: true })
      fs.mkdirSync(cwd)

      // A link goes itself; what it leads to stays.
      fs.rmSync(join(dir, 'plugins'), { recursive: true, force: true })
      // The engine looks for a provider's plugin in the profile itself. From the app's own copy, never from the source bot's.
      if (usesClaudeSubscription(files.config)) d.engine.ensureProfilePlugins?.(name)

      write(name, 'config.yaml', files.config)
      write(name, WRITTEN, configText(files.config))
      // The app's own pins of the side tasks, as the engine puts them at its start; configIntact ignores exactly these.
      try {
        const backend = d.memoryBackend()
        pinMemoryAuxModels(layout, { enabled: backend === 'nisso', hindsight: backend === 'hindsight', profile: name })
      } catch (e) {
        console.error(`Share ${name.slice('share-'.length)}: could not pin the memory side tasks:`, e instanceof Error ? e.message : e)
      }
    },

    async configIntact(name) {
      const written = inProfile(name, WRITTEN)
      const before = readText(written)
      if (before === null) return true
      try {
        const now = readText(inProfile(name, 'config.yaml'))
        if (now !== null && isDeepStrictEqual(JSON.parse(configText(now)), JSON.parse(before))) return true
      } catch {
        /* not what the app wrote */
      }
      // The next check writes it anew.
      fs.rmSync(written, { force: true })
      return false
    },

    async lock(name) {
      const dir = inProfile(name)
      if (!isDirectory(dir)) return
      let guestName: unknown
      try {
        guestName = answerOf(readText(join(dir, 'nisso-share.json')) ?? '').guestName
      } catch {
        /* locked all the same */
      }
      write(name, 'nisso-share.json', JSON.stringify({
        version: 1,
        shareId: name.slice('share-'.length),
        guestName: typeof guestName === 'string' ? guestName : '',
        tools: [],
        mcpServers: [],
        guestServer: null,
        memory: { mode: 'own', home: null, agentId: null, dbId: null }
      }))
    },

    async forgetKeys(name) {
      const dir = inProfile(name)
      if (!isDirectory(dir)) return
      for (const n of fs.readdirSync(dir)) if (/^\.env(\.|$)/.test(n) || /\.\d+\.tmp$/.test(n)) fs.rmSync(inProfile(name, n), { recursive: true, force: true })
      fs.rmSync(inProfile(name, WRITTEN), { force: true })
      const text = readText(inProfile(name, 'config.yaml'))
      if (text === null) return
      const config = parseDocument(text, { version: '1.1', logLevel: 'error' })
      try {
        if (config.errors.length) throw config.errors[0]
        for (const key of [['model', 'api_key'], ['model', 'api'], ['mcp_servers']]) if (config.hasIn(key)) config.deleteIn(key)
        write(name, 'config.yaml', config.toString())
      } catch {
        // Not worth keeping when it may have a key in it.
        fs.rmSync(inProfile(name, 'config.yaml'), { force: true })
      }
    },

    async selfTest() {
      const r = await script('selftest.py', [], SELFTEST_TIMEOUT_MS)
      const { ok, failed } = answerOf(r.stdout)
      return { ok: r.code === 0 && ok === true, failed: Array.isArray(failed) ? failed.map(String) : [] }
    },

    /**
     * The engine v0.23.6: `GET /api/tools/terminal/backends?profile=` runs in the serve process, which is where the turns
     * run. It loads the plugins for that profile and asks each terminal backend how it is (hermes_cli/web_routers/
     * tools.py). Ours answers that it guards only when its tool check really refuses in that process (JailProvider.probe
     * in nisso_jail/environment.py), and then the file names that process again, whoever wrote it last.
     */
    async loaded(name) {
      const file = inProfile(name, 'nisso-jail.loaded')
      if (turnsRunElsewhere(layout)) throw new LocalizedError('sharing.turnIsolation')
      const r = await d.http.get<{ backends?: { name?: unknown; active?: unknown; status?: unknown; detail?: unknown }[] }>('/api/tools/terminal/backends', { profile: name })
      const row = r?.backends?.find((b) => b.name === 'nisso_jail')
      const pid = /^guarding pid=(\d+)$/.exec(String(row?.detail))?.[1]
      if (row?.active !== true || row.status !== 'ready' || !pid) return false
      try {
        const mark = answerOf(readText(file) ?? '')
        return mark.version === 1 && mark.pid === Number(pid)
      } catch {
        return false
      }
    },

    async offeredToolsets(name) {
      inProfile(name)
      return (await d.admin.toolsets(name)).filter((t) => t.enabled).map((t) => t.name)
    },

    async stopProcesses(shareId) {
      inProfile(`share-${shareId}`)
      const r = await script('stop.py', [shareId], STOP_TIMEOUT_MS)
      try {
        return r.code === 0 && answerOf(r.stdout).stopped === true
      } catch {
        return false
      }
    },

    async interruptTurns(profile) {
      inProfile(profile)
      // In the other mode this would reach the user's own engine; no share runs there.
      if (d.engine.mode() !== 'builtin') return
      if (['stopped', 'missing'].includes(d.engine.status())) return
      let timer: NodeJS.Timeout | undefined
      const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('the turns did not end in time')), INTERRUPT_TIMEOUT_MS)
      })
      await Promise.race([d.chat.interruptProfile(profile), late]).finally(() => clearTimeout(timer))
    }
  }
}
