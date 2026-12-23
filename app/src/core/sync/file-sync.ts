import fs from 'node:fs'
import { dirname } from 'node:path'
import { isAway, retries } from './retries'
import type { Tree, TreeFile, TreeList } from './tree'

/**
 * The documents folder on both machines (spec 2026-12-23): one pass, run by the Mac. Each path is compared with what the
 * two last agreed on; each file is settled by itself, so a pass that is cut off is simply done again.
 */
export interface FileSyncEvents {
  /** The same file was changed on both: `path` is the newer save, `copy` the other one, saved on `lost`. */
  conflict?(c: { path: string; copy: string; lost: 'mac' | 'vps' }): void
}

export interface FilePass {
  /** Why nothing travelled. */
  held: 'missing' | 'over' | 'empty' | null
  copied: number
  trashed: number
  tooBig: string[]
  full: boolean
  /** Tried several times without success. */
  stuck: string[]
}

interface State {
  id: string
  /** path -> the hash that both machines had. */
  agreed: Record<string, string>
}

/** From so many files on, a folder where nothing of them is left is taken for a fault. */
const EMPTY_FROM = 3
/** After a full disk nothing is sent for so long. */
const FULL_WAIT_MS = 10 * 60_000

const two = (n: number): string => String(n).padStart(2, '0')

/** `Terv.md` -> `Terv (Mac 2026-12-23 16.42).md`; `n` from 2 on when that name is taken. */
export function copyName(path: string, machine: 'mac' | 'vps', at: number, n = 1): string {
  const cut = path.lastIndexOf('/') + 1
  const name = path.slice(cut)
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  const d = new Date(at)
  const tag = ` (${machine === 'mac' ? 'Mac' : 'VPS'} ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}${n > 1 ? ` ${n}` : ''})${ext}`
  // A file name holds 255 bytes.
  let short = stem
  while (Buffer.byteLength(short + tag) > 255) short = [...short].slice(0, -1).join('')
  return path.slice(0, cut) + short + tag
}

export function fileSync(o: {
  stateFile: string
  mac: Tree
  vps: Tree
  /** The VPS's clock minus the Mac's, ms. */
  clockOffset?: () => number | null
  events?: FileSyncEvents
  log?: (m: string) => void
  now?: () => number
}): { pass(): Promise<FilePass> } {
  const now = o.now ?? Date.now
  const again = retries({ maxMs: 60 * 60_000, now })
  let fullUntil = 0
  const log = o.log ?? ((m: string) => console.info(`[files] ${m}`))

  const load = (id: string): State => {
    try {
      const s = JSON.parse(fs.readFileSync(o.stateFile, 'utf8')) as State
      if (s.id === id && s.agreed && typeof s.agreed === 'object') return s
    } catch {
      /* none yet */
    }
    return { id, agreed: {} }
  }
  const save = (s: State): void => {
    fs.mkdirSync(dirname(o.stateFile), { recursive: true, mode: 0o700 })
    fs.writeFileSync(`${o.stateFile}.tmp`, JSON.stringify(s), { mode: 0o600 })
    fs.renameSync(`${o.stateFile}.tmp`, o.stateFile)
  }

  return {
    async pass() {
      const r: FilePass = { held: null, copied: 0, trashed: 0, tooBig: [], full: false, stuck: [] }
      const mac = await o.mac.list()
      if (typeof mac === 'string') return { ...r, held: mac }
      const vps = await o.vps.list()
      if (typeof vps === 'string') return { ...r, held: vps }
      const st = load(`${mac.id}|${vps.id}`)
      const before = JSON.stringify(st.agreed)
      const known = Object.keys(st.agreed).length
      const shas = new Set(Object.values(st.agreed))
      // One new file in it does not make an emptied folder a good one; the same files under other names do.
      // Gone from both: the owner did it.
      const nothing = (l: TreeList): boolean => ![...l.files.map((f) => f.path), ...l.busy, ...l.tooBig].some((p) => Object.hasOwn(st.agreed, p)) && !l.files.some((f) => shas.has(f.sha))
      if (known >= EMPTY_FROM && nothing(mac) !== nothing(vps)) return { ...r, held: 'empty' }
      r.tooBig = [...new Set([...mac.tooBig, ...vps.tooBig])]
      const leave = new Set([...mac.busy, ...vps.busy, ...r.tooBig])
      const M = new Map(mac.files.map((f) => [f.path, f]))
      const V = new Map(vps.files.map((f) => [f.path, f]))

      const copy = async (from: Tree, to: Tree, f: TreeFile, expect: string | null, at = f.at): Promise<boolean> => {
        const data = await from.read(f.path, f.sha)
        if (!data) return false
        const w = await to.write(f.path, data, f.sha, expect, at)
        if (w === 'full') r.full = true
        if (w !== 'ok') return false
        r.copied++
        return true
      }

      /** Both changed it: the older save gets a name of its own on both machines, then the newer one goes over. */
      const keepBoth = async (m: TreeFile, v: TreeFile): Promise<boolean> => {
        const macNewer = m.at >= v.at - (o.clockOffset?.() ?? 0)
        const [lost, loser, from, winner, winnerTree] = macNewer ? (['vps', v, o.vps, m, o.mac] as const) : (['mac', m, o.mac, v, o.vps] as const)
        const data = await from.read(loser.path, loser.sha)
        if (!data) return false
        let name = ''
        for (let n = 1; ; n++) {
          name = copyName(loser.path, lost, loser.at, n)
          // The same content under it: made by a pass that was cut off.
          const free = [M.get(name), V.get(name)].every((x) => !x || x.sha === loser.sha)
          if (free && !leave.has(name)) break
        }
        for (const t of [o.mac, o.vps]) {
          const w = await t.write(name, data, loser.sha, null, loser.at)
          if (w === 'full') r.full = true
          if (w !== 'ok') return false
        }
        st.agreed[name] = loser.sha
        if (!(await copy(winnerTree, from, winner, loser.sha))) return false
        st.agreed[winner.path] = winner.sha
        o.events?.conflict?.({ path: winner.path, copy: name, lost })
        return true
      }

      /** One file by itself: what fails there does not hold up the others. */
      const step = async (path: string, act: () => Promise<boolean>): Promise<void> => {
        const key = `${M.get(path)?.sha}|${V.get(path)?.sha}`
        if (again.waits(path, key)) return
        try {
          if (await act()) again.done(path)
          else if (!r.full) again.failed(path, key)
        } catch (e) {
          again.failed(path, key)
          if (isAway(e)) throw e
          log(`${path}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }

      const paths = [...new Set([...M.keys(), ...V.keys(), ...Object.keys(st.agreed)])].filter((p) => !leave.has(p)).sort()
      again.only(new Set(paths))
      const later: [string, () => Promise<boolean>][] = []
      const agree = async (path: string, sha: string, done: Promise<boolean>): Promise<boolean> => {
        if (!(await done)) return false
        st.agreed[path] = sha
        return true
      }
      const drop = (path: string, tree: Tree, sha: string): Promise<void> =>
        step(path, async () => {
          if (!(await tree.trash(path, sha))) return false
          delete st.agreed[path]
          r.trashed++
          return true
        })
      try {
        // What goes away first: a name that only changed its case would else meet itself on a Mac.
        for (const path of paths) {
          const m = M.get(path)
          const v = V.get(path)
          const base = Object.hasOwn(st.agreed, path) ? st.agreed[path] : null
          if (m && v && m.sha === v.sha) st.agreed[path] = m.sha
          else if (!m && !v) delete st.agreed[path]
          else if (m && !v && m.sha === base) await drop(path, o.mac, base)
          else if (v && !m && v.sha === base) await drop(path, o.vps, base)
          else if (m && (!v || v.sha === base)) later.push([path, () => agree(path, m.sha, copy(o.mac, o.vps, m, v?.sha ?? null))])
          else if (v && (!m || m.sha === base)) later.push([path, () => agree(path, v.sha, copy(o.vps, o.mac, v, m?.sha ?? null))])
          else if (m && v) later.push([path, () => keepBoth(m, v)])
        }
        if (now() < fullUntil && later.length) (later.splice(0), (r.full = true))
        for (const [i, [path, act]] of later.entries()) {
          await step(path, act)
          if (r.full) {
            fullUntil = now() + FULL_WAIT_MS
            break
          }
          if (i % 50 === 49) save(st)
        }
      } finally {
        if (JSON.stringify(st.agreed) !== before || !known) save(st)
      }
      r.stuck = again.stuck()
      if (r.copied || r.trashed) log(`${r.copied} copied, ${r.trashed} to the Trash`)
      return r
    }
  }
}
