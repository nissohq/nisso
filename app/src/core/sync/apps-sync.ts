import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { APP_LIMITS, type AppVersion, type PublishedApp } from '../../shared/apps'
import { isServicePort } from '../../main/apps/store'
import { isAway, retries } from './retries'
import type { Tree, TreeList } from './tree'

/**
 * The published apps on both machines (spec 2026-12-23 §5), run by the Mac. A version never changes once it was made: an
 * app is its record and its version folders. The files go over first, then the record, so no record names what is not there.
 */
export interface AppRecord {
  app: PublishedApp
  /** The app's project; null: none. */
  project: string | null
}

export interface AppSide {
  /** `removed`: the addresses of the apps that were taken away here. One that is in neither list was lost, not removed. */
  records(): Promise<{ records: AppRecord[]; removed: string[] }>
  /** False: it is not `expect` (a hash; null: no such app) any more, or files of it are missing. */
  put(rec: AppRecord, expect: string | null): Promise<boolean>
  /** Gives a version another number. */
  renumber(slug: string, from: number, to: number, expect: string): Promise<boolean>
  rename(slug: string, to: string, expect: string): Promise<boolean>
  remove(slug: string, expect: string): Promise<boolean>
  /** Takes the files of a version away that no record names: what a cut-off copy left. */
  clear(slug: string, n: number): Promise<boolean>
}

const VERSION_FIELDS = ['n', 'createdAt', 'note', 'size', 'files', 'service'] as const
const plain = (r: AppRecord): unknown[] => [
  r.app.slug, r.app.title, r.app.profile, r.app.createdAt, r.app.updatedAt, r.app.currentVersion, r.project,
  [...r.app.versions].sort((a, b) => a.n - b.n).map((v) => VERSION_FIELDS.map((f) => v[f] ?? null))
]
export const recordHash = (r: AppRecord): string => createHash('sha256').update(JSON.stringify(plain(r))).digest('hex')

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isCount = (v: unknown, from = 0): v is number => typeof v === 'number' && Number.isInteger(v) && v >= from

/** A record as the other machine sent it; null: it is none. */
export function readRecord(v: unknown): AppRecord | null {
  const a = isObject(v) && isObject(v.app) ? v.app : null
  if (!a || !isObject(v) || !Array.isArray(a.versions)) return null
  const versions: AppVersion[] = []
  for (const x of a.versions) {
    if (!isObject(x) || !isCount(x.n, 1) || x.n > 999_999 || !isCount(x.createdAt) || !isCount(x.size) || !isCount(x.files, 1)) return null
    if (x.service != null && !isServicePort(x.service)) return null
    versions.push({ n: x.n, createdAt: x.createdAt, note: typeof x.note === 'string' ? x.note.slice(0, 300) : '', size: x.size, files: x.files, ...(isServicePort(x.service) ? { service: x.service } : {}) })
  }
  if (typeof a.slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(a.slug) || typeof a.title !== 'string' || !a.title.trim() || typeof a.profile !== 'string' || !a.profile) return null
  if (!isCount(a.createdAt) || !isCount(a.updatedAt) || new Set(versions.map((x) => x.n)).size !== versions.length || !versions.some((x) => x.n === a.currentVersion)) return null
  return {
    app: { slug: a.slug, title: a.title.slice(0, 120), profile: a.profile, createdAt: a.createdAt, updatedAt: a.updatedAt, currentVersion: a.currentVersion as number, versions: versions.sort((x, y) => x.n - y.n) },
    project: typeof v.project === 'string' && v.project ? v.project : null
  }
}

const sameVersion = (a: AppVersion, b: AppVersion): boolean => VERSION_FIELDS.every((f) => a[f] === b[f])

/** What both should have: what one side changed since `base` counts; changed on both, the later record's. */
export function mergeApp(m: AppRecord, v: AppRecord, base: AppRecord | null): AppRecord {
  const later = v.app.updatedAt > m.app.updatedAt ? v : m
  const pick = <T>(of: (r: AppRecord) => T): T => {
    if (base && of(m) === of(base)) return of(v)
    if (base && of(v) === of(base)) return of(m)
    return of(later)
  }
  const had = (x: AppVersion): boolean => base?.app.versions.some((y) => sameVersion(x, y)) === true
  const all = new Map([...v.app.versions, ...m.app.versions].map((x) => [x.n, x]))
  const inBoth = (n: number): boolean => m.app.versions.some((x) => x.n === n) && v.app.versions.some((x) => x.n === n)
  // One that both had and one has no more was dropped there.
  let versions = [...all.values()].filter((x) => inBoth(x.n) || !had(x))
  let currentVersion = pick((r) => r.app.currentVersion)
  // Each made a new one: the newest is what the owner should see.
  if (!versions.some((x) => x.n === currentVersion)) currentVersion = versions.reduce((a, b) => (b.createdAt >= a.createdAt ? b : a)).n
  const keep = new Set([currentVersion, ...versions.map((x) => x.n).filter((n) => n !== currentVersion).sort((a, b) => b - a).slice(0, APP_LIMITS.keepVersions - 1)])
  versions = versions.filter((x) => keep.has(x.n)).sort((a, b) => a.n - b.n)
  return {
    app: { slug: m.app.slug, title: pick((r) => r.app.title), profile: m.app.profile, createdAt: Math.min(m.app.createdAt, v.app.createdAt), updatedAt: Math.max(m.app.updatedAt, v.app.updatedAt), currentVersion, versions },
    project: pick((r) => r.project)
  }
}

interface State {
  id: string
  /** Per app: what both agreed on, and the hash of the record as each side then had it. */
  apps: Record<string, { rec: AppRecord; mac: string; vps: string }>
}

export function appsSync(o: {
  stateFile: string
  /** Which two machines these are: with another VPS nothing agreed on before counts. */
  id: string
  mac: { side: AppSide; tree: Tree }
  vps: { side: AppSide; tree: Tree }
  log?: (m: string) => void
  now?: () => number
}): { pass(): Promise<{ copied: number; removed: number; full: boolean; stuck: string[] }> } {
  const again = retries({ maxMs: 10 * 60_000, now: o.now })
  const log = o.log ?? ((m: string) => console.info(`[apps] ${m}`))
  const load = (): State => {
    try {
      const s = JSON.parse(fs.readFileSync(o.stateFile, 'utf8')) as State
      if (s.id === o.id && isObject(s.apps)) return s
    } catch {
      /* none yet */
    }
    return { id: o.id, apps: {} }
  }
  const save = (s: State): void => {
    fs.mkdirSync(dirname(o.stateFile), { recursive: true, mode: 0o700 })
    fs.writeFileSync(`${o.stateFile}.tmp`, JSON.stringify(s), { mode: 0o600 })
    fs.renameSync(`${o.stateFile}.tmp`, o.stateFile)
  }

  return {
    async pass() {
      const r = { copied: 0, removed: 0, full: false, stuck: [] as string[] }
      const st = load()
      const read = async (s: AppSide): Promise<{ has: Map<string, AppRecord>; removed: Set<string> }> => {
        const l = await s.records()
        return { has: new Map(l.records.map((x) => [x.app.slug, x])), removed: new Set(l.removed) }
      }
      const { has: M, removed: goneMac } = await read(o.mac.side)
      const { has: V, removed: goneVps } = await read(o.vps.side)
      const listed = new Map<Tree, TreeList | null>()
      const listOf = async (t: Tree): Promise<TreeList | null> => {
        if (!listed.has(t)) {
          const l = await t.list()
          listed.set(t, typeof l === 'string' ? null : l)
        }
        return listed.get(t) ?? null
      }

      /** Every file of the version is on both; false: not yet. */
      const copyVersion = async (slug: string, v: AppVersion, from: Tree, to: { side: AppSide; tree: Tree }): Promise<boolean> => {
        const list = await listOf(from)
        const dir = `${slug}/v${v.n}/`
        const files = list?.files.filter((f) => f.path.startsWith(dir)) ?? []
        // Written a moment ago, or not whole: the next pass.
        if (files.length !== v.files) return false
        const want = new Map(files.map((f) => [f.path, f.sha]))
        let there = (await listOf(to.tree))?.files.filter((f) => f.path.startsWith(dir)) ?? []
        if (there.some((f) => want.get(f.path) !== f.sha)) {
          if (!(await to.side.clear(slug, v.n))) return false
          listed.delete(to.tree)
          there = []
        }
        const has = new Set(there.map((f) => f.path))
        for (const f of files) {
          if (has.has(f.path)) continue
          const data = await from.read(f.path, f.sha)
          const w = data ? await to.tree.write(f.path, data, f.sha, null, f.at) : 'changed'
          if (w === 'full') r.full = true
          if (w !== 'ok') return false
        }
        // Its picture is made on a Mac only; without it the page draws one.
        const thumb = list?.files.find((f) => f.path === `${slug}/thumb-v${v.n}.png`)
        const png = thumb && (await from.read(thumb.path, thumb.sha))
        if (thumb && png) await to.tree.write(thumb.path, png, thumb.sha, null, thumb.at)
        if (has.size < files.length) r.copied++
        return true
      }

      /** False: not settled yet. */
      const settle = async (slug: string): Promise<boolean> => {
        let m = M.get(slug)
        let v = V.get(slug)
        let was = Object.hasOwn(st.apps, slug) ? st.apps[slug] : null
        if (!m && !v) return delete st.apps[slug]
        // Not there, but nobody took it away: the list was lost. It goes back.
        if (was && (!m || !v) && (m ? goneVps : goneMac).has(slug)) {
          const [left, side, hash] = m ? ([m, o.mac.side, was.mac] as const) : ([v as AppRecord, o.vps.side, was.vps] as const)
          // Unchanged since: it was removed on the other machine. Changed: it stays, and goes back there.
          if (recordHash(left) === hash) {
            if (!(await side.remove(slug, hash))) return false
            r.removed++
            return delete st.apps[slug]
          }
        }
        // Taken away and published again on one of them: that is another app than the one both had.
        if (was && m && v && (m.app.createdAt !== was.rec.app.createdAt || v.app.createdAt !== was.rec.app.createdAt)) {
          if (recordHash(v) === was.vps) {
            if (!(await o.vps.side.remove(slug, was.vps))) return false
            v = undefined
            listed.delete(o.vps.tree)
          } else if (recordHash(m) === was.mac) {
            if (!(await o.mac.side.remove(slug, was.mac))) return false
            m = undefined
            listed.delete(o.mac.tree)
          }
          was = null
          delete st.apps[slug]
        }
        if (m && v && !was) {
          // Two apps of two bots under one address: the VPS's gets another.
          if (m.app.profile !== v.app.profile) {
            for (let n = 2; ; n++) {
              const to = `${slug.slice(0, 60)}-${n}`
              if (M.has(to) || V.has(to)) continue
              return o.vps.side.rename(slug, to, recordHash(v))
            }
          }
        }
        if (m && v) {
          const both = m.app.versions.filter((x) => (v as AppRecord).app.versions.some((y) => y.n === x.n && !sameVersion(x, y)))
          if (both.length) {
            let top = Math.max(...m.app.versions.map((x) => x.n), ...v.app.versions.map((x) => x.n))
            for (const x of both) if (!(await o.vps.side.renumber(slug, x.n, ++top, recordHash(v))) || !(v = (await read(o.vps.side)).has.get(slug))) return false
            listed.delete(o.vps.tree)
          }
        }
        const want = m && v ? mergeApp(m, v, was?.rec ?? null) : ((m ?? v) as AppRecord)
        for (const x of want.app.versions) {
          const here = m?.app.versions.some((y) => y.n === x.n)
          const there = v?.app.versions.some((y) => y.n === x.n)
          if (here && !there && !(await copyVersion(slug, x, o.mac.tree, o.vps))) return false
          if (there && !here && !(await copyVersion(slug, x, o.vps.tree, o.mac))) return false
        }
        const goal = recordHash(want)
        if ((!m || recordHash(m) !== goal) && !(await o.mac.side.put(want, m ? recordHash(m) : null))) return false
        if ((!v || recordHash(v) !== goal) && !(await o.vps.side.put(want, v ? recordHash(v) : null))) return false
        st.apps[slug] = { rec: want, mac: goal, vps: goal }
        return true
      }

      const before = JSON.stringify(st)
      const slugs = new Set([...M.keys(), ...V.keys(), ...Object.keys(st.apps)])
      again.only(slugs)
      try {
        for (const slug of slugs) {
          const key = [M.get(slug), V.get(slug)].map((x) => (x ? recordHash(x) : '')).join('|')
          if (again.waits(slug, key)) continue
          try {
            if (await settle(slug)) again.done(slug)
            else again.failed(slug, key)
          } catch (e) {
            again.failed(slug, key)
            if (isAway(e)) throw e
            log(`${slug}: ${e instanceof Error ? e.message : String(e)}`)
          }
          if (r.full) break
        }
      } finally {
        if (JSON.stringify(st) !== before) save(st)
      }
      r.stuck = again.stuck()
      if (r.copied || r.removed) log(`${r.copied} version(s) copied, ${r.removed} app(s) removed`)
      return r
    }
  }
}
