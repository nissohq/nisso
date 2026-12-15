import { join } from 'node:path'
import { inside } from '../../main/docs/guard'
import { byAge, PROJECT_FIELDS, readProject, type ProjectStore } from '../../main/projects/store'
import { SESSION_ID } from '../../shared/chat'
import { projectSlug, type ItemRef, type Project } from '../../shared/projects'
import { CRON_DOC, type CronSync } from './cron-sync'
import { BOT_NAME, PROJECT_DOC } from './docs'

/**
 * The owner's projects on two machines (spec 2026-12-14 §5): documents of the main bot without a file of their own.
 *
 * - `projects/<id>.json`: the definition and the project's jobs under their shared uid (`cron-sync.ts`);
 * - `projects/settings.json`: the switch, once the owner has used it on one of the machines.
 *
 * A job that is not on this machine (yet) is linked under its uid, so that the document stays the same; `linkJobs` puts
 * the link on the job when it is here. Conversations, cards, documents and apps stay on their machine.
 */

/** The bot whose documents these are. */
export const PROJECTS_BOT = 'default'
/** The switch's document stands where a project's id would. */
export const PROJECTS_SWITCH = 'settings'
const relOf = (id: string): string => `projects/${id}.json`

interface JobRef {
  profile: string
  uid: string
}

const jobKey = (j: JobRef): string => `${j.profile}/${j.uid}`
const jobRef = (key: string): ItemRef => ({ kind: 'job', key })
const splitKey = (key: string): [string, string] => [key.slice(0, key.indexOf('/')), key.slice(key.indexOf('/') + 1)]

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function parseProjectDoc(id: string, text: string): { project: Project; jobs: JobRef[] } | null {
  const raw = parseJson(text)
  const project = readProject(raw)
  if (!raw || project?.id !== id || !Array.isArray(raw.jobs)) return null
  const jobs = raw.jobs as (Partial<JobRef> | null)[]
  const isJob = (j: Partial<JobRef> | null): j is JobRef => typeof j?.profile === 'string' && BOT_NAME.test(j.profile) && typeof j.uid === 'string' && SESSION_ID.test(j.uid)
  return jobs.every(isJob) ? { project, jobs } : null
}

/**
 * Projects made on both machines while they did not see each other may have the same slug, folder or board. The older
 * one keeps them. The other gets a free slug and folder, and no board (it is made when needed). Only the list decides,
 * so both machines come to the same answer. Returns the changed ones.
 */
export function settleClashes(all: Project[]): Project[] {
  const path = (p: Project): string => join('/', p.folder)
  const settled = new Map(all.map((p) => [p.id, p]))
  const older: Project[] = []
  const changed: Project[] = []
  for (const p of [...all].sort(byAge)) {
    const slug = older.some((o) => o.slug === p.slug)
    const folder = older.some((o) => inside(path(o), path(p)) || inside(path(p), path(o)))
    const board = p.board !== null && older.some((o) => o.board === p.board)
    let next = p
    if (slug || folder || board) {
      const others = [...settled.values()].filter((o) => o.id !== p.id)
      const free = projectSlug(p.slug, others.flatMap((o) => [o.slug, o.folder.split('/')[0].toLowerCase()]))
      next = { ...p, slug: slug ? free : p.slug, folder: folder ? free : p.folder, board: board ? null : p.board }
      settled.set(p.id, next)
      changed.push(next)
    }
    older.push(next)
  }
  return changed
}

export function projectSync(o: { store: ProjectStore; cron: Pick<CronSync, 'uidOf' | 'localOf'>; log?: (m: string) => void }) {
  const { store, cron } = o
  const log = o.log ?? ((m: string) => console.info(`[sync] ${m}`))
  /** The documents as the last scan gave them, with what came from the other machine since; null: no scan yet. */
  let known: Map<string, string> | null = null

  const all = (): Project[] => [...store.list(), ...store.list({ archived: true })]
  const jobLinks = (id: string): string[] => store.links(id).filter((r) => r.kind === 'job').map((r) => r.key)

  /** The same text on both machines for the same project: fixed order of the fields and of the jobs. */
  function textOf(p: Project): string {
    const keys = new Set(jobLinks(p.id).map((key) => {
      const [profile, id] = splitKey(key)
      return jobKey({ profile, uid: cron.uidOf(profile, id) })
    }))
    const jobs = [...keys].sort().map((key) => {
      const [profile, uid] = splitKey(key)
      return { profile, uid }
    })
    return JSON.stringify({ ...Object.fromEntries(PROJECT_FIELDS.map((f) => [f, p[f]])), jobs })
  }

  function docs(): Map<string, string> {
    const out = new Map<string, string>()
    for (const p of all()) if (p.id !== PROJECTS_SWITCH && PROJECT_DOC.test(relOf(p.id))) out.set(relOf(p.id), textOf(p))
    // A machine where nobody has touched the switch must not overrule the other one.
    const enabled = store.enabledSetting()
    if (enabled !== null) out.set(relOf(PROJECTS_SWITCH), JSON.stringify({ enabled }))
    return out
  }

  /** Runs a change that came from the other machine: it must not count as one that the owner made here since the scan. */
  function applying<T>(change: () => T): T {
    if (!known) return change()
    const before = docs()
    try {
      return change()
    } finally {
      const after = docs()
      for (const rel of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(rel) !== known.get(rel)) continue
        const text = after.get(rel)
        if (text === undefined) known.delete(rel)
        else known.set(rel, text)
      }
    }
  }

  /** A job that came after its project: its link goes from the uid to the id that it has here. */
  function linkJobs(): void {
    const moves = all().flatMap((p) =>
      jobLinks(p.id).flatMap((key) => {
        const [profile, id] = splitKey(key)
        const local = cron.localOf(profile, id)
        return local && local !== id ? [{ ref: jobRef(key), projectId: null }, { ref: jobRef(`${profile}/${local}`), projectId: p.id }] : []
      })
    )
    quietly(() => store.linkAll(moves))
  }

  /** The next scan tries again. */
  function quietly(write: () => void): void {
    try {
      write()
    } catch (e) {
      log(`projects could not be saved: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return {
    applying,
    linkJobs,

    /** Also while the feature is off: what was edited here before that still has to go out. */
    virtualDocs(profile: string): { rel: string; content: Buffer }[] {
      if (profile !== PROJECTS_BOT) return []
      linkJobs()
      quietly(() => {
        for (const p of settleClashes(all())) store.put(p)
      })
      known = docs()
      return [...known].map(([rel, text]) => ({ rel, content: Buffer.from(text) }))
    },

    /** `skipped`: no valid document; `changed`: the owner has changed it here since the scan. What is here then stays. */
    async writeVirtual(rel: string, content: Buffer | null): Promise<'skipped' | 'changed' | void> {
      const id = PROJECT_DOC.exec(rel)?.[1]
      if (!id) return 'skipped'
      const own = docs().get(rel) ?? null
      // The next scan sends it, and the hub decides.
      if (known && own !== (known.get(rel) ?? null)) return 'changed'
      const text = content?.toString('utf8') ?? null
      if (text === own) return
      if (id === PROJECTS_SWITCH) {
        const enabled = text === null ? null : parseJson(text)?.enabled
        if (typeof enabled !== 'boolean') {
          log(`${rel} skipped: not a valid document`)
          return 'skipped'
        }
        applying(() => store.setEnabled(enabled))
        return
      }
      if (text === null) {
        applying(() => store.remove(id))
        return
      }
      const doc = parseProjectDoc(id, text)
      if (!doc) {
        log(`${rel} skipped: not a valid document`)
        return 'skipped'
      }
      applying(() => store.put(doc.project, doc.jobs.map((j) => `${j.profile}/${cron.localOf(j.profile, j.uid) ?? j.uid}`)))
    },

    /** Whether the owner deleted the project here: its file may as well have been lost. The switch is never deleted. */
    wasDeleted: (rel: string): boolean => store.wasDeleted(PROJECT_DOC.exec(rel)?.[1] ?? ''),

    /** The other machine deleted this job (`rel`: its document); to be called while its id here is still known. */
    jobDeleted(profile: string, rel: string): void {
      const uid = CRON_DOC.exec(rel)?.[1]
      if (uid) applying(() => store.dropItems([uid, cron.localOf(profile, uid) ?? uid].map((id) => jobRef(`${profile}/${id}`))))
    },

    /** The project that a document is about, for the owner; null: it is gone, or it is not a project's. */
    nameOf: (rel: string): string | null => store.get(PROJECT_DOC.exec(rel)?.[1] ?? '')?.name ?? null
  }
}

export type ProjectSync = ReturnType<typeof projectSync>
