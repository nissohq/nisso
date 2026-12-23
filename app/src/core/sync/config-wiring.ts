import fs from 'node:fs'
import { join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import type { ConflictView, McpPlaceView } from '../../shared/sync'
import { clearSyncItem, raiseSyncItem, syncCronMissed } from '../homebase/items'
import type { InboxStore } from '../../main/inbox/store'
import type { CronSync, CronSyncEvents } from './cron-sync'
import type { MissedWatch } from './cron-missed'
import { configSync, sweepTrash, type ConfigHub, type ConfigSync } from './config-sync'
import type { ConflictRow } from './doc-store'
import { botDeleted, botRenamed } from './guard'
import { looksMacOnly, parseDocPath, PROJECT_DOC, readMcpServers } from './docs'
import { KANBAN_SWITCH, OWNER_DOC, PROJECTS_BOT, PROJECTS_SWITCH, QUESTIONS_SWITCH, type ProjectSync } from './project-sync'

/** What a machine's engine offers the config sync: its home and the profile commands (create, rename). */
export interface ConfigEngine {
  home(): string
  cli(args: string[]): Promise<{ code: number | null }>
}

const DONE_FILE = 'conflicts-done.json'
/** The conflicts the screens list: the last week's, minus the ones the owner settled. */
const CONFLICT_DAYS = 7

/** One item per job that this machine cannot hold. It names the machine: the two lists are read from either one. */
export const cronItems = (inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>, machine: 'Mac' | 'VPS'): CronSyncEvents => ({
  refused: (bot, uid, job) => void raiseSyncItem(inbox, 'cronRefused', `${bot}/${uid}`, { bot, job, machine }),
  settled: (bot, uid) => clearSyncItem(inbox, 'cronRefused', `${bot}/${uid}`),
  // Task 8: a move to this machine that it cannot hold; the job went back. Told once; the owner dismisses it.
  moveFailed: (bot, uid, job) => void raiseSyncItem(inbox, 'cronMoveFailed', `${bot}/${uid}`, { bot, job, machine })
})

/**
 * One machine's config sync with its engine and its inbox (spec 2026-12-12 §5): the profile commands go through
 * the engine's CLI (so it makes its dirs and wrappers), and the sync's events become items (§5.6 once per bot per
 * hour). `kindOf` names a machine id for the owner ("Mac" / "VPS").
 */
export function engineConfigSync(o: {
  syncDir: string
  self: string
  isVps: boolean
  key: Buffer
  hub: ConfigHub
  engine: ConfigEngine
  profiles: () => string[]
  inbox: Pick<InboxStore, 'items' | 'upsertExternal' | 'resolve'>
  kindOf: (id: string) => 'mac' | 'vps' | null
  /** Phase 3: the cron job definitions travel as docs; `gate` runs each job on its home after each pass. */
  cron?: CronSync
  /** The owner's projects and switches travel as docs of the main bot. */
  projects?: ProjectSync
  /** Runs a pass, or gives null where none may run now: an import writes the same files. */
  between: <T>(pass: () => Promise<T>) => Promise<T | null>
  /**
   * When the other machine was last seen (spec 2026-12-18 decision 3): the hub's `lastSeen` on the VPS, the last contact
   * with the hub on the Mac. Unset or null: not known now (the cron sync keeps the last one it heard).
   */
  homeSeenAt?: () => number | null
  /**
   * Asked once per gate: whether this pass reached the other machine, and since when this machine is online. Without it
   * a missed run is raised by the home's last-seen time alone (see `missedRuns`).
   */
  watch?: () => MissedWatch
  /** Told after the other machine made, renamed or deleted a bot (null: nobody here needs to know). */
  bots: { created?(bot: string): void; renamed(from: string, to: string): void; deleted(bot: string): void } | null
  log?: (m: string) => void
}): ConfigSync & { sweep(): void; gate(g?: { push?: boolean }): Promise<void> } {
  const log = o.log ?? ((m: string) => console.info(`[sync] ${m}`))
  const name = (id: string) => (o.kindOf(id) === 'vps' ? 'VPS' : 'Mac')
  const projectRel = (path: string): string | null => {
    const rel = parseDocPath(path)?.rel ?? ''
    return PROJECT_DOC.test(rel) ? rel : null
  }
  /** A bot change from the other machine also changes what the projects' docs say of its jobs. */
  const following = (f: () => void): void => (o.projects ? o.projects.applying(f) : f())
  const s = configSync({
    syncDir: o.syncDir,
    self: o.self,
    isVps: o.isVps,
    key: o.key,
    hub: o.hub,
    local: {
      home: o.engine.home,
      profiles: o.profiles,
      async createProfile(profile) {
        const r = await o.engine.cli(['profile', 'create', profile, '--no-alias', '--no-credentials'])
        if (r.code !== 0) throw new LocalizedError('engine.profileCreateFailed', { name: profile })
        o.bots?.created?.(profile)
      },
      async renameProfile(from, to) {
        const r = await o.engine.cli(['profile', 'rename', from, to])
        if (r.code !== 0) throw new Error(`profile rename ${from} -> ${to} failed`)
        following(() => {
          o.cron?.renamed(from, to)
          o.bots?.renamed(from, to)
          botRenamed(from, to)
        })
      },
      virtualDocs(profile) {
        const jobs = o.cron ? o.cron.virtualDocs(profile) : []
        const projects = o.projects ? o.projects.virtualDocs(profile) : []
        return jobs && [...jobs, ...projects]
      },
      async writeVirtual(profile, rel, content) {
        if (PROJECT_DOC.test(rel)) return profile === PROJECTS_BOT && o.projects ? o.projects.writeVirtual(rel, content) : 'skipped'
        if (!o.cron) return 'skipped'
        if (!content) o.projects?.jobDeleted(profile, rel)
        await o.cron.writeVirtual(profile, rel, content)
        o.projects?.linkJobs()
      },
      virtualDeleted: (_profile, rel) => !PROJECT_DOC.test(rel) || !o.projects || o.projects.wasDeleted(rel)
    },
    events: {
      conflict: (c) => {
        log(`conflict on ${c.path}: kept ${name(c.kept)}`)
        const rel = projectRel(c.path)
        if (rel) {
          // Without a name it is a switch, or a project that is deleted here: the list in the settings shows those.
          const project = o.projects?.nameOf(rel)
          if (project) raiseSyncItem(o.inbox, 'projectConflict', rel, { project, machine: name(c.kept) })
          return
        }
        raiseSyncItem(o.inbox, 'configConflict', c.profile, { bot: c.profile, machine: name(c.kept) })
      },
      loop: (path) => {
        const [, bot = '', ...rest] = path.split('/')
        log(`paused ${path}: it changed too often`)
        raiseSyncItem(o.inbox, 'syncLoop', path, { bot, file: o.projects?.nameOf(rest.join('/')) ?? rest.join('/') })
      },
      botDeleted: (profile) => {
        following(() => {
          o.bots?.deleted(profile)
          botDeleted(profile)
        })
        log(`bot ${profile} deleted on the other machine: moved to the sync trash`)
        raiseSyncItem(o.inbox, 'botDeleted', profile, { bot: profile })
      },
      tooBig: (profile, rels) => {
        log(`bot ${profile}: ${rels.length} file(s) over the limits stay local`)
        raiseSyncItem(o.inbox, 'tooBig', profile, { bot: profile, count: rels.length })
      }
    }
  })
  const retryAndPass = async () => {
    await o.cron?.retry(o.profiles()).catch((e) => log(`cron retry failed: ${e instanceof Error ? e.message : String(e)}`))
    return s.pass()
  }
  const pass = async () => (await o.between(retryAndPass)) ?? { pushed: 0, pulled: 0, queued: true }
  return {
    ...s,
    pass,
    renamed: (from, to) => {
      o.cron?.renamed(from, to)
      s.renamed(from, to)
    },
    sweep: () => void sweepTrash(o.syncDir),
    gate: async (g = {}) => {
      if (!o.cron) return
      try {
        // A new last-run note goes out with this pass, not 30 s later (`push: false`: the sync is paused).
        if ((await o.cron.gate(o.profiles())) && g.push !== false) await pass()
      } catch (e) {
        log(`cron gate failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      try {
        // The jobs held here for the other machine: a run missed there is a inbox item here (decision 3).
        syncCronMissed(o.inbox, await o.cron.missed(o.profiles(), o.homeSeenAt?.() ?? null, o.watch?.()), o.isVps ? 'mac' : 'vps')
      } catch (e) {
        log(`missed runs failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
}

function readDone(syncDir: string): number[] {
  try {
    const v = JSON.parse(fs.readFileSync(join(syncDir, DONE_FILE), 'utf8')) as unknown
    return Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []
  } catch {
    return []
  }
}

function writeDone(syncDir: string, ids: number[]): void {
  fs.mkdirSync(syncDir, { recursive: true, mode: 0o700 })
  // Only the newest few hundred: older conflicts fall out of the list by age anyway.
  fs.writeFileSync(join(syncDir, DONE_FILE), JSON.stringify(ids.slice(-500)), { mode: 0o600 })
}

/**
 * The conflicts for the screens (§5.6), newest first; env keys cannot be restored one by one. A project's document goes
 * by the name of the project (`projectName`; null: deleted here).
 */
export function conflictViews(rows: ConflictRow[], syncDir: string, kindOf: (id: string) => 'mac' | 'vps' | null, projectName: (id: string) => string | null, now = Date.now()): ConflictView[] {
  const fileOf = (r: ConflictRow): Pick<ConflictView, 'file' | 'about'> => {
    const rel = r.path.slice(`bot/${r.profile}/`.length)
    const id = PROJECT_DOC.exec(rel)?.[1]
    if (!id) return { file: rel.replace('#', ' › ') }
    if (id === QUESTIONS_SWITCH) return { file: '', about: 'questionsSwitch' }
    if (id === KANBAN_SWITCH) return { file: '', about: 'kanbanSwitch' }
    if (id === OWNER_DOC) return { file: '', about: 'owner' }
    return id === PROJECTS_SWITCH ? { file: '', about: 'projectsSwitch' } : { file: projectName(id) ?? '', about: 'project' }
  }
  const done = new Set(readDone(syncDir))
  return rows
    .filter((r) => !done.has(r.id) && now - r.at < CONFLICT_DAYS * 86_400_000)
    .map((r) => ({
      id: r.id,
      profile: r.profile,
      ...fileOf(r),
      kept: kindOf(r.kept),
      lost: kindOf(r.lost),
      at: r.at,
      restorable: !r.path.includes('#')
    }))
    .reverse()
}

/** Settles one conflict: with `restore` the other version comes back as a new save (§5.6 Restore). */
export async function settleConflict(o: { syncDir: string; rows: ConflictRow[]; id: number; restore: boolean; doRestore: (path: string, rev: number) => Promise<unknown> }): Promise<void> {
  const row = o.rows.find((r) => r.id === o.id)
  if (!row) throw new LocalizedError('sync.conflictGone')
  if (o.restore) {
    if (row.path.includes('#')) throw new LocalizedError('sync.conflictGone')
    await o.doRestore(row.path, row.lostRev)
  }
  writeDone(o.syncDir, [...readDone(o.syncDir).filter((x) => x !== o.id), o.id])
}

/** §9: a bot's MCP servers with their placement and the suggestion, for the bot's MCP list. */
export function mcpPlaceViews(o: { home: string; profile: string; places: { profile: string; server: string; place: string }[]; macId: string | null }): McpPlaceView[] {
  const servers = readMcpServers(o.home, o.profile)
  return servers.map((s) => {
    const row = o.places.find((p) => p.profile === o.profile && p.server === s.name)
    const macOnly = !!row && row.place !== 'everywhere' && row.place === o.macId
    return { server: s.name, macOnly, suggested: !row && looksMacOnly(s.spec) }
  })
}
