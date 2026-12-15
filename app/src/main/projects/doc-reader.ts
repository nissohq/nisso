import { opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import { DOC_FILES_MAX, type DocNow } from '../../shared/projects'

/** What was read is taken from memory for this long. */
const TTL_MS = 10_000
/** The screens wait this long, whatever is at the paths. */
const SHOW_MS = 1_000
/** An approval waits while the reading goes on: until nothing has come for this long. */
const STALL_MS = 3_000
/** And this long at most, as before the move of one: a phone waits 20 seconds for an answer. */
const DECIDE_MS = 15_000
/** The files of a folder are counted until this many entries were looked at. */
const WALK_MAX = 5_000
/** A folder that does not answer holds one of the few threads for files that the app has. */
const READS_AT_ONCE = 2

/** It may be a folder, of any size. */
const NOT_KNOWN: DocNow = { kind: 'folder', unread: true }

interface Run {
  now: Promise<DocNow>
  /** Someone has not waited for it. */
  late: boolean
}

/** Reads what stands at the paths of proposed documents, each one once at a time, and tells in time also when it does not answer. */
export class DocReader {
  private readonly known = new Map<string, { at: number; now: DocNow }>()
  private readonly running = new Map<string, Run>()
  private readonly queue: (() => void)[] = []
  private reading = 0
  /** When any of the folders last gave something: one can also wait for its turn. */
  private movedAt = 0
  /** An approval has waited for these in vain. They stay not known, so that the owner sees that and can approve it. */
  private readonly givenUp = new Set<string>()

  /** `onLate`: it has been told that something is not known, and now it is. */
  constructor(private readonly read: (path: string, onProgress: () => void) => Promise<DocNow>, private readonly onLate: () => void) {}

  /** For the screens, perhaps from memory. */
  async shown(path: string): Promise<DocNow> {
    if (this.givenUp.has(path)) return NOT_KNOWN
    const known = this.known.get(path)
    if (known && Date.now() - known.at < TTL_MS) return known.now
    // It was waited for once already.
    if (this.running.get(path)?.late) return NOT_KNOWN
    const run = this.run(path)
    const now = await this.within(run, SHOW_MS)
    run.late ||= now === null
    return now ?? NOT_KNOWN
  }

  /** Read after it was asked for. `isAlone`: no other one is read that could show that the reading goes on. */
  async fresh(path: string, isAlone = false): Promise<DocNow> {
    const from = performance.now()
    const stall = isAlone ? DECIDE_MS : STALL_MS
    const old = this.running.get(path)
    const now = old && !(await this.whileMoving(old, from, stall)) ? null : await this.whileMoving(this.run(path), from, stall)
    if (!now) this.givenUp.add(path)
    return now ?? NOT_KNOWN
  }

  /** The paths of the proposals that still wait: others may be read again. */
  retain(paths: ReadonlySet<string>): void {
    for (const path of this.givenUp) if (!paths.has(path)) this.givenUp.delete(path)
  }

  private keep(path: string, now: DocNow): void {
    const at = Date.now()
    for (const [key, x] of this.known) if (at - x.at >= TTL_MS) this.known.delete(key)
    this.known.set(path, { at, now })
  }

  /** Null: not in time. */
  private async within(run: Run, ms: number): Promise<DocNow | null> {
    let timer: NodeJS.Timeout | undefined
    const over = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))
    return Promise.race([run.now, over]).finally(() => clearTimeout(timer))
  }

  private async whileMoving(run: Run, from: number, stall: number): Promise<DocNow | null> {
    for (;;) {
      const ms = Math.min(Math.max(from, this.movedAt) + stall, from + DECIDE_MS) - performance.now()
      if (ms <= 0) return null
      const now = await this.within(run, ms)
      if (now) return now
    }
  }

  private run(path: string): Run {
    const found = this.running.get(path)
    if (found) return found
    const run: Run = { late: false, now: this.readNext(path) }
    this.running.set(path, run)
    void run.now.then((now) => {
      this.running.delete(path)
      this.keep(path, now)
      if (run.late && !now.unread) this.onLate()
    })
    return run
  }

  private async readNext(path: string): Promise<DocNow> {
    const moved = (): void => void (this.movedAt = performance.now())
    if (this.reading >= READS_AT_ONCE) await new Promise<void>((r) => this.queue.push(r))
    else this.reading++
    try {
      return await this.read(path, moved)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      return e instanceof LocalizedError || code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'gone' } : NOT_KNOWN
    } finally {
      moved()
      // The next one takes its place.
      const next = this.queue.shift()
      if (next) next()
      else this.reading--
    }
  }
}

/** What is in a folder, on every level; a link is one file, and is not followed. Not known when it is too much to look at. */
export async function readFolder(dir: string, onProgress: () => void): Promise<DocNow> {
  let files = 0
  let looked = 0
  let more = false
  let hidden = false
  const result = (): DocNow => ({ kind: 'folder', files, ...(more ? { more } : {}), ...(hidden ? { hidden } : {}) })
  const dirs = [dir]
  for (let d = dirs.pop(); d !== undefined; d = dirs.pop()) {
    try {
      for await (const e of await opendir(d)) {
        onProgress()
        // After the limit only a hidden file is looked for.
        if (more && hidden) return result()
        if (++looked > WALK_MAX) {
          if (!more) return NOT_KNOWN
          // Not all was looked at, so there may be some.
          hidden = true
          return result()
        }
        // The Finder leaves one in every folder that was looked at.
        if (e.name === '.DS_Store') continue
        if (e.name.startsWith('.')) hidden = true
        else if (e.isDirectory()) dirs.push(join(d, e.name))
        else if (files === DOC_FILES_MAX) more = true
        else files++
      }
    } catch (e) {
      // Only the folder itself can be gone.
      if (d === dir) throw e
      return NOT_KNOWN
    }
    onProgress()
  }
  return result()
}
