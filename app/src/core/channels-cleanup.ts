import fs from 'node:fs'
import { join } from 'node:path'
import { isMap, isScalar, parseDocument, visit } from 'yaml'
import type { CronJob, CronJobUpdates } from '../shared/cron'
import { isHealthy } from '../shared/engine'
import type { Engine } from '../main/engine/types'
import type { EngineHttp } from '../main/engine-api/http'
import { NOTICE_WHO, type InboxItem } from '../shared/inbox'
import type { InboxStore } from '../main/inbox/store'
import { tMain } from '../main/i18n'
import { CHANNEL_ENV, CHANNELS, envRefs } from '../main/sharing/profile-files'

/**
 * Nisso has no messaging channels (spec 2026-12-18 "One-time cleanup"). Once per machine, after the update, every
 * profile loses what connected it to one: the channel variables of its `.env`, the messaging platforms of its
 * `config.yaml` (and the relay's address), its pairing files, and every job's delivery to a channel (it goes to the app). The marker in the app's
 * data says which steps are done, so that a crash or an engine that is not up yet only leaves the rest for next time.
 */
export const CHANNELS_MARKER = 'channels-removed.json'
export const CHANNELS_NOTICE_KEY = 'notice:channels-removed'

type Step = 'env' | 'config' | 'pairing' | 'jobs'
const FILE_STEPS: Step[] = ['env', 'config', 'pairing']

interface Marker {
  done: Step[]
  /** What was removed so far, over every run. */
  removed: number
  /** The owner was told (the notice was raised). */
  told: boolean
}

type Job = Pick<CronJob, 'id' | 'profile'> & { deliver?: unknown; failure_deliver?: unknown }

/** The engine's cron API, as far as the cleanup needs it. */
export interface CleanupCron {
  jobs(profile: string): Promise<Job[]>
  update(profile: string, id: string, patch: Pick<CronJobUpdates, 'deliver' | 'failure_deliver'>): Promise<void>
}

export interface CleanupOptions {
  /** The engine home: the `default` profile, and the others under `profiles/`. */
  home: string
  /** The app's own data, where the marker is. */
  dataDir: string
  /** Null while the engine is not up: the jobs are left for the next run. */
  cron: CleanupCron | null
  /** Counts only, never a name or a value. */
  log(msg: string): void
  /** Called once per machine, when anything was removed. */
  notice?: () => void
}

/**
 * The platforms that stay: the engine's local listeners, which message nobody (the same as the pack keeps). Every other
 * platform reaches people, ntfy and the relay (which carries other platforms over one socket) too.
 */
const KEPT_PLATFORMS = ['api_server', 'webhook', 'a2a', 'msgraph_webhook']
const MESSAGING = CHANNELS.filter((p) => !KEPT_PLATFORMS.includes(p))
/**
 * The variables of the platforms that stay are theirs to keep; the Graph webhook's credentials are `MSGRAPH_*`. Of the
 * engine's `GATEWAY_*` settings only the ones that let people message a bot go; the others (a proxy, …) are not tokens.
 */
const KEPT_ENV = new RegExp(`^(${[...KEPT_PLATFORMS, 'msgraph'].join('|')})_`, 'i')
const GATEWAY_CHANNEL_ENV = /^GATEWAY_(ALLOWED_USERS|ALLOW_ALL_USERS|RELAY_.*)$/i
/**
 * A channel variable, by the share's broad rule (CHANNEL_ENV: safe for keeping things out of a share), narrowed here
 * because here it deletes. `used`: what the profile's config.yaml uses outside its messaging platforms (an MCP server's
 * `${SLACK_BOT_TOKEN}`, a tool's key name): the owner's, kept.
 */
const isChannelVar = (name: string, used: Set<string>): boolean =>
  CHANNEL_ENV.test(name) && !KEPT_ENV.test(name) && !used.has(name) && (!/^GATEWAY_/i.test(name) || GATEWAY_CHANNEL_ENV.test(name))

const APP = 'local'

export async function cleanupChannels(o: CleanupOptions): Promise<{ removed: number; already: boolean }> {
  const file = join(o.dataDir, CHANNELS_MARKER)
  const m = readMarker(file)
  if (m.done.includes('jobs') && FILE_STEPS.every((s) => m.done.includes(s))) return { removed: 0, already: true }
  let removed = 0
  const finish = (step: Step, n: number) => {
    removed += n
    m.removed += n
    if (!m.done.includes(step)) m.done.push(step)
    writeMarker(file, m)
  }
  const tell = () => {
    if (m.told || m.removed === 0 || !o.notice) return
    o.notice()
    m.told = true
    writeMarker(file, m)
  }
  const profiles = profileHomes(o.home)

  if (!m.done.includes('env')) {
    let n = 0
    for (const dir of profiles.values()) n += cleanEnv(join(dir, '.env'), usedVars(join(dir, 'config.yaml')))
    finish('env', n)
    o.log(`[channels] removed ${n} channel variable(s) in ${profiles.size} profile(s)`)
  }
  if (!m.done.includes('config')) {
    let n = 0
    let unreadable = 0
    for (const dir of profiles.values()) {
      const r = cleanConfig(join(dir, 'config.yaml'))
      if (r === null) unreadable++
      else n += r
    }
    // Review M6: a file that cannot be read is not done: the next run (the next gateway start) tries it again.
    if (unreadable) {
      removed += n
      m.removed += n
      writeMarker(file, m)
    } else finish('config', n)
    o.log(`[channels] removed ${n} messaging platform(s)${unreadable ? `; ${unreadable} config file(s) could not be read` : ''}`)
  }
  if (!m.done.includes('pairing')) {
    let n = 0
    for (const dir of profiles.values()) n += emptyDir(join(dir, 'platforms', 'pairing')) + emptyDir(join(dir, 'pairing'))
    finish('pairing', n)
    o.log(`[channels] removed ${n} pairing file(s)`)
  }
  tell()

  if (!m.done.includes('jobs')) {
    if (!o.cron) {
      o.log('[channels] the jobs wait for the engine')
      return { removed, already: false }
    }
    let n: number
    try {
      n = await cleanJobs(o.cron, [...profiles.keys()])
    } catch (e) {
      o.log(`[channels] the jobs wait for the engine (${e instanceof Error ? e.name : 'error'})`)
      return { removed, already: false }
    }
    finish('jobs', n)
    o.log(`[channels] moved ${n} job(s) to the app`)
    tell()
  }
  return { removed, already: false }
}

/** The notice of the cleanup in the inbox: raised once; information only. */
export function raiseChannelsNotice(inbox: Pick<InboxStore, 'items' | 'upsertExternal'>, nowS = Math.floor(Date.now() / 1000)): boolean {
  if (inbox.items().some((i) => i.key === CHANNELS_NOTICE_KEY)) return false
  const titleKey = 'inbox.notice.channelsRemoved.title'
  const summaryKey = 'inbox.notice.channelsRemoved.summary'
  const item: InboxItem = {
    key: CHANNELS_NOTICE_KEY,
    kind: 'notice',
    title: tMain(titleKey, { lng: 'en' }),
    titleKey,
    summary: tMain(summaryKey, { lng: 'en' }),
    summaryKey,
    who: NOTICE_WHO,
    at: nowS
  }
  return inbox.upsertExternal(item)
}

function readMarker(file: string): Marker {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Marker>
    const done = Array.isArray(raw.done) ? raw.done.filter((s): s is Step => ['env', 'config', 'pairing', 'jobs'].includes(s as string)) : []
    return { done, removed: typeof raw.removed === 'number' ? raw.removed : 0, told: raw.told === true }
  } catch {
    return { done: [], removed: 0, told: false }
  }
}

function writeMarker(file: string, m: Marker): void {
  writeAtomic(file, `${JSON.stringify({ ...m, at: Date.now() }, null, 2)}\n`)
}

/** Profile name -> its folder; only the ones that are there. */
function profileHomes(home: string): Map<string, string> {
  const out = new Map<string, string>()
  if (!isDir(home)) return out
  out.set('default', home)
  try {
    for (const e of fs.readdirSync(join(home, 'profiles'), { withFileTypes: true })) if (e.isDirectory()) out.set(e.name, join(home, 'profiles', e.name))
  } catch {
    /* no other profile */
  }
  return out
}

const ASSIGN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/

/**
 * The variables the profile's config.yaml uses once its messaging platforms and the relay's address are gone (what the
 * config step leaves): every `${NAME}` and every value that is a variable's name (`key_env: NAME`). A file that cannot
 * be read as YAML: every `${NAME}` in its text (more is kept, never less).
 */
function usedVars(file: string): Set<string> {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return new Set()
  }
  const doc = parseDocument(text)
  if (doc.errors.length) return new Set(envRefs(text))
  const platforms = doc.get('platforms')
  if (isMap(platforms)) for (const p of MESSAGING) platforms.delete(p)
  const gateway = doc.get('gateway')
  if (isMap(gateway)) gateway.delete('relay_url')
  const used = new Set<string>()
  visit(doc, {
    Scalar(_key, node) {
      if (!isScalar(node) || typeof node.value !== 'string') return
      for (const v of envRefs(node.value)) used.add(v)
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(node.value)) used.add(node.value)
    }
  })
  return used
}

/** Drops the channel variables; every other line stays as it is. A quoted value may go on over more lines. */
function cleanEnv(file: string, used: Set<string>): number {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  const lines = text.split('\n')
  const kept: string[] = []
  let n = 0
  for (let i = 0; i < lines.length; i++) {
    const a = ASSIGN.exec(lines[i])
    if (!a || !isChannelVar(a[1], used)) {
      kept.push(lines[i])
      continue
    }
    n++
    const q = a[2][0]
    if ((q === '"' || q === "'") && !closes(a[2].slice(1), q)) i = valueEnd(lines, i, q)
  }
  if (n) writeAtomic(file, kept.join('\n'))
  return n
}

/**
 * The last line of a quoted value that goes on after line `i`: the first later line that closes the quote. A value never
 * goes on over another variable or to the end of the file: then the quote is a typo and only line `i` is the variable's.
 */
function valueEnd(lines: string[], i: number, q: string): number {
  for (let j = i + 1; j < lines.length; j++) {
    if (ASSIGN.test(lines[j])) return i
    if (closes(lines[j], q)) return j
  }
  return i
}

const closes = (rest: string, q: string): boolean => new RegExp(q === '"' ? '(^|[^\\\\])"' : "'").test(rest)

/** Drops the messaging platforms of `platforms` and the relay's `gateway.relay_url`; the rest of the file (comments too) stays. Null: not readable as YAML. */
function cleanConfig(file: string): number | null {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  const doc = parseDocument(text)
  if (doc.errors.length) return null
  let n = 0
  const platforms = doc.get('platforms')
  if (isMap(platforms)) for (const p of MESSAGING) if (platforms.delete(p)) n++
  // The relay's address alone switches it on again.
  const gateway = doc.get('gateway')
  if (isMap(gateway) && gateway.delete('relay_url')) n++
  if (n) writeAtomic(file, doc.toString())
  return n
}

/** Deletes what is in the folder, the folder stays. */
function emptyDir(dir: string): number {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of names) fs.rmSync(join(dir, name), { recursive: true, force: true })
  return names.length
}

const targetsOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).flatMap((t) => String(t).split(',')).map((t) => t.trim()).filter(Boolean)
/** `origin` is a channel too: the chat where the job was made, or else a messaging platform's home channel. */
const toChannel = (v: unknown): boolean => targetsOf(v).some((t) => t.toLowerCase() !== APP)

async function cleanJobs(cron: CleanupCron, profiles: string[]): Promise<number> {
  let n = 0
  const seen = new Set<string>()
  for (const profile of profiles) {
    for (const j of await cron.jobs(profile)) {
      const owner = j.profile || profile
      if (!j?.id || seen.has(`${owner}\n${j.id}`)) continue
      seen.add(`${owner}\n${j.id}`)
      const patch: Pick<CronJobUpdates, 'deliver' | 'failure_deliver'> = {}
      if (toChannel(j.deliver)) patch.deliver = APP
      // Cleared, its failures go where its results go: the app.
      if (toChannel(j.failure_deliver)) patch.failure_deliver = ''
      if (!Object.keys(patch).length) continue
      await cron.update(owner, j.id, patch)
      n++
    }
  }
  return n
}

const isDir = (p: string): boolean => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false

function writeAtomic(file: string, text: string): void {
  const mode = (fs.statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode })
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

/** Whether a step is still to do on this machine. */
export function channelsCleanupPending(dataDir: string): boolean {
  const m = readMarker(join(dataDir, CHANNELS_MARKER))
  return ![...FILE_STEPS, 'jobs' as const].every((s) => m.done.includes(s))
}

const RETRY_MS = 60_000

/**
 * Runs the cleanup on this machine: the file steps at once (call it before the engine starts, so that its gateway
 * never reads them again), the jobs once the engine's API answers. Only the app's own engine: an external engine's
 * home is the user's own install.
 */
export function startChannelsCleanup(o: {
  engine: Pick<Engine, 'mode' | 'home' | 'status' | 'statusDetail' | 'on'>
  dataDir: string
  http: Pick<EngineHttp, 'get' | 'send'>
  inbox: Pick<InboxStore, 'items' | 'upsertExternal'>
  log?: (msg: string) => void
  retryMs?: number
}): { stop(): void; settled: Promise<void> } {
  const none = { stop: () => {}, settled: Promise.resolve() }
  if (o.engine.mode !== 'builtin' || !channelsCleanupPending(o.dataDir)) return none
  const log = o.log ?? ((m: string) => console.info(m))
  const base = { home: o.engine.home(), dataDir: o.dataDir, log, notice: () => void raiseChannelsNotice(o.inbox) }
  const cron: CleanupCron = {
    jobs: async (profile) => {
      const r = await o.http.get<unknown>('/api/cron/jobs', { profile })
      return Array.isArray(r) ? (r as Job[]) : []
    },
    update: async (profile, id, patch) => {
      await o.http.send('PUT', `/api/cron/jobs/${encodeURIComponent(id)}`, { updates: patch }, { profile })
    }
  }
  const failed = (e: unknown) => log(`[channels] cleanup failed: ${e instanceof Error ? e.name : 'error'}`)
  // No await before the file steps when there is no cron: they are done when this returns.
  const files = cleanupChannels({ ...base, cron: null }).catch(failed)
  let stopped = false
  let running: Promise<void> | null = null
  const attempt = (): Promise<void> => {
    if (stopped || running || !channelsCleanupPending(o.dataDir)) return running ?? Promise.resolve()
    running = cleanupChannels({ ...base, cron })
      .then(() => undefined, failed)
      .finally(() => {
        running = null
        if (!channelsCleanupPending(o.dataDir)) stop()
      })
    return running
  }
  const off = o.engine.on('status', (st) => {
    if (isHealthy(st, o.engine.statusDetail())) void attempt()
  })
  const timer = setInterval(() => void attempt(), o.retryMs ?? RETRY_MS)
  timer.unref?.()
  function stop(): void {
    stopped = true
    clearInterval(timer)
    off()
  }
  const settled = files.then(() => (isHealthy(o.engine.status(), o.engine.statusDetail()) ? attempt() : undefined))
  return { stop, settled }
}
