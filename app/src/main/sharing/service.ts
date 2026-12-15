import { randomBytes } from 'node:crypto'
import { parse } from 'yaml'
import type { EngineMode, MemoryBackend } from '../../shared/engine'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { SHARE_PROFILE, toolsOf, type Share, type ShareRules } from '../../shared/sharing'
import { renderShareProfile, type GuestTools, type RenderedShare, type ShareSource } from './profile-files'
import type { ShareStore } from './store'

// Creating, changing and ending a share. Whatever is missing, unknown or fails leaves it stopped: a share is `ready`
// only after the engine was asked, with the share's present files in place.

/** Whether a share can use its source bot's memory: Nisso's always, Hindsight's with an engine that binds it. */
export function memoryShareable(backend: MemoryBackend, packKnowsHindsight: () => boolean): boolean {
  return backend === 'nisso' || (backend === 'hindsight' && packKnowsHindsight())
}

export interface ShareEngineOps {
  createProfile(name: string): Promise<void>
  /** Fine when there is none. */
  deleteProfile(name: string): Promise<void>
  /** The whole profile. `sourceHome`: the bot whose skills the share gets. */
  writeFiles(name: string, files: RenderedShare, sourceHome: string): Promise<void>
  /** Whether the config is still what writeFiles wrote. Only the first time that it is not: then it is as if never written. */
  configIntact(name: string): Promise<boolean>
  /** Takes every tool away. Fine when there is no such profile. */
  lock(name: string): Promise<void>
  /** Takes the keys out of a profile that is kept. Fine when there is no such profile. */
  forgetKeys(name: string): Promise<void>
  selfTest(): Promise<{ ok: boolean; failed: string[] }>
  /** Whether the running engine guards this share. */
  loaded(name: string): Promise<boolean>
  offeredToolsets(name: string): Promise<string[]>
  /** True once none is left. */
  stopProcesses(shareId: string): Promise<boolean>
  interruptTurns(profile: string): Promise<void>
}

/** What else the service needs to know. */
export interface ShareHost {
  ops: ShareEngineOps
  /** Null when there is no such bot. */
  source(profile: string, o: { memory: boolean }): Promise<ShareSource | null>
  mode(): EngineMode
  /** The process of the engine that takes the turns; null while it does not run. */
  servePid(): number | null
  /** The macOS version's first number; null when it cannot be told. */
  macos(): number | null
  memoryBackend(): MemoryBackend
  /** Whether the installed engine's plugins know sharing. */
  packKnowsSharing(): boolean
  /** Whether a share may use the source's Hindsight memory. */
  packKnowsHindsightShares(): boolean
  profileHome(name: string): string
  /** The share profiles on the disk. */
  shareProfiles(): string[]
  /** The folder's real path; throws when it may not be shared. */
  checkFolder(path: string, others: string[]): string
  /** Throws when there is a repository below the folder, or it cannot be told (folder.ts holdsRepo). */
  holdsRepo(path: string): Promise<void>
  /** The endpoint of the guest's own tools for this share; null while it is down. `fresh`: the share starts (its
   * processes go), so a new secret, which ends the one before. Otherwise the secret it has, so that an engine that runs
   * may open a session again; a new one if it has none. */
  guestTools(shareId: string, o: { fresh: boolean }): GuestTools | null
}

export const MIN_MACOS = 14
const NOT_CHECKED = 'sharing.notChecked'
/** A reason that may pass by itself, so that `checkPending` starts the share: the check did not get to an answer, the
 * endpoint of the guest's own tools was not up yet, or the engine had some trouble of its own. */
const mayPass = (reason: string | null): boolean => {
  const code = decodeError(reason)?.code
  return code !== undefined && ([NOT_CHECKED, 'sharing.checkFailed', 'sharing.guestToolsDown'].includes(code) || !code.startsWith('sharing.'))
}

const reasonOf = (code: string): string => new LocalizedError(code).message
const shareIdOf = (profile: string): string => profile.slice('share-'.length)

/** What is done about what ran under other rules. */
interface Before {
  interrupt: boolean
  kills: number
}

/** Whether the guest loses something. */
function takesAway(old: Share, now: Share): boolean {
  const tools = toolsOf(now)
  return (
    toolsOf(old).some((t) => !tools.includes(t)) ||
    old.mcp.some((name) => !now.mcp.includes(name)) ||
    (old.folder !== null && old.folder.path !== now.folder?.path) ||
    old.memory !== now.memory ||
    (old.guestMcp && !now.guestMcp)
  )
}

/** The toolsets these files give. */
function toolsetsOf(files: RenderedShare): string[] {
  const config = parse(files.config, { version: '1.1' }) as { platform_toolsets: { cli: string[] } }
  return config.platform_toolsets.cli
}

export class ShareService {
  private readonly queues = new Map<string, Promise<unknown>>()
  private recovery: Promise<void> | null = null
  private recovering = false
  /** The process of the engine that each share was found fit to run in. What the disk calls ready is not, without. */
  private readonly checkedIn = new Map<string, number>()
  private readonly listeners = new Set<(id: string) => void>()
  /** Aborted when a share is stopped or ended: whatever was asked for before that is not done any more. */
  private readonly asked = new Map<string, AbortController>()
  /** The shares whose profile is to be deleted, with how many ends that ask it wait. Holds also when it cannot be stored. */
  private readonly deleting = new Map<string, number>()

  constructor(
    private readonly store: ShareStore,
    private readonly host: ShareHost
  ) {}

  list(): Share[] {
    return this.store.list().map((s) => this.seen(s))
  }

  get(id: string): Share | null {
    const share = this.store.get(id)
    return share && this.seen(share)
  }

  /** Called with a share's id after everything that changes what `list` says of it. Gives what ends it. */
  onChange(cb: (id: string) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  /** The share is stopped, with a reason, when it was made but may not run. `id`: 16 hex digits, never used before. */
  async create(guest: { id: string; name: string }, sourceProfile: string, rules: ShareRules, id = randomBytes(8).toString('hex')): Promise<Share> {
    await this.recovered()
    if (SHARE_PROFILE.test(sourceProfile)) throw new LocalizedError('sharing.sourceGone')
    if (this.host.mode() !== 'builtin') throw new LocalizedError('sharing.builtinOnly')
    if (this.store.get(id)) throw new LocalizedError('sharing.usedId') // the put would replace it
    const checked = await this.lookedBelow(rules, id)
    // No await up to the put, or two shares could get the same folder.
    const share: Share = {
      ...this.cleaned(checked, id), id, guestId: guest.id, guestName: guest.name, sourceProfile, profile: `share-${id}`,
      revision: 1, promptRevision: 1, state: 'preparing', reason: null
    }
    this.put(share)
    const signal = this.signal(id)
    return this.queued(id, async () => {
      try {
        await this.host.ops.createProfile(share.profile)
      } catch (e) {
        await this.clearAway(share).catch((x) => this.log(share, x))
        throw e
      }
      return this.check(share, { interrupt: false, kills: 0 }, signal)
    })
  }

  /** `guestName`: when it changed too. Only a share that was ready is ready again afterwards. */
  async update(id: string, rules: ShareRules, guestName?: string): Promise<Share> {
    return this.locked(id, async (signal) => {
      const old = this.usable(id)
      const checked = await this.lookedBelow(rules, id)
      const name = guestName ?? old.guestName
      const newPrompt = rules.memory !== old.memory || name !== old.guestName
      const next: Share = {
        ...old, ...this.cleaned(checked, id), guestName: name, revision: old.revision + 1,
        promptRevision: (old.promptRevision ?? 1) + (newPrompt ? 1 : 0)
      }
      if (old.state !== 'ready') {
        this.put(next)
        return next
      }
      // From here on, also after a crash, it is not ready until it was checked under the new rules.
      const changing = this.stopped(next, reasonOf(NOT_CHECKED))
      const less = takesAway(old, next)
      // Twice: a command may just have been starting when its rules changed.
      return this.check(changing, { interrupt: less, kills: less ? 2 : 0 }, signal)
    })
  }

  /** Writes the share's files and checks everything. The share is `ready`, or `stopped` with a reason. */
  async start(id: string): Promise<Share> {
    return this.locked(id, async (signal) => (signal.aborted ? this.find(id) : this.startNow(this.usable(id), signal)))
  }

  async stop(id: string): Promise<{ stopped: boolean }> {
    this.drop(id)
    const first = this.overtake(id, (s) => {
      if (s.state !== 'ending' && s.state !== 'preparing') this.stopped(s, null)
    })
    await this.recovered()
    return this.queued(id, async () => {
      await first
      const share = this.find(id)
      // What runs is ended even when this cannot be put on record.
      let record: unknown
      try {
        if (share.state !== 'ending') this.stopped(share, null)
      } catch (e) {
        record = e
      }
      const stopped = await this.shutDown(share)
      if (record) throw record
      if (!stopped) this.put({ ...this.find(id), reason: reasonOf('sharing.stopFailed') })
      return { stopped }
    })
  }

  async end(id: string, o: { deleteProfile: boolean }): Promise<{ stopped: boolean }> {
    this.drop(id)
    if (!o.deleteProfile) return this.endNow(id, o)
    this.deleting.set(id, (this.deleting.get(id) ?? 0) + 1)
    try {
      return await this.endNow(id, o)
    } finally {
      const left = this.deleting.get(id)! - 1
      if (left > 0) this.deleting.set(id, left)
      else this.deleting.delete(id)
    }
  }

  private async endNow(id: string, o: { deleteProfile: boolean }): Promise<{ stopped: boolean }> {
    /** Once it is to be deleted, it is. */
    const ending = (s: Share): Share => ({ ...s, state: 'ending', reason: null, deleteProfile: o.deleteProfile || (s.state === 'ending' && s.deleteProfile === true) })
    const first = this.overtake(id, (s) => this.put(ending(s)))
    await this.recovered()
    return this.queued(id, async () => {
      await first
      if (first && !this.store.get(id)) return { stopped: true } // the one before ended it
      const share = ending(this.find(id))
      this.put(share)
      return this.finish(share)
    })
  }

  /** At app start, before anything may use a share: everything else waits for it. */
  recover(): Promise<void> {
    if (!this.recovery) {
      this.recovering = true
      this.recovery = this.doRecover().finally(() => { this.recovering = false })
    }
    return this.recovery
  }

  /** For when the engine's server went down, or runs again: from that moment on no share is ready until it was checked. */
  serveChanged(): Promise<void> {
    if (!this.store.exists()) return Promise.resolve()
    for (const s of this.store.list()) {
      if (s.state !== 'ready' || this.seen(s) === s) continue
      try {
        this.stopped(s, reasonOf(NOT_CHECKED))
      } catch (e) {
        this.log(s, e) // only the record says ready then
      }
    }
    return this.host.servePid() === null ? Promise.resolve() : this.checkPending()
  }

  /** Starts the shares that only wait for a check. */
  async checkPending(): Promise<void> {
    await this.recovered()
    if (!this.store.exists()) return
    for (const { id } of this.list()) {
      // Looked at only when its turn comes: the owner may be stopping it right now.
      await this.locked(id, async (signal) => {
        const stored = this.store.get(id)
        const s = stored && this.seen(stored)
        if (s?.state === 'stopped' && mayPass(s.reason)) await this.startNow(s, signal)
      }).catch((e) => this.log({ id }, e))
    }
  }

  // ---- one at a time

  private queued<T>(id: string, task: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(task, task)
    this.queues.set(id, run)
    const done = () => {
      if (this.queues.get(id) === run) this.queues.delete(id)
    }
    run.then(done, done)
    return run
  }

  private async locked<T>(id: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = this.signal(id)
    await this.recovered()
    return this.queued(id, () => task(signal))
  }

  private signal(id: string): AbortSignal {
    const asked = this.asked.get(id) ?? new AbortController()
    this.asked.set(id, asked)
    return asked.signal
  }

  /** What was asked of a share before now is not done any more. Before any await: what comes after this counts. */
  private drop(id: string): void {
    this.asked.get(id)?.abort()
    this.asked.delete(id)
  }

  /**
   * Takes the share down at once when something is in its queue, or recovery goes on, so that it need not be waited
   * for: a check can hang for a minute. Whoever calls this does it once more in the queue, as a file may just be being written.
   */
  private overtake(id: string, record: (s: Share) => void): Promise<unknown> | undefined {
    if (!this.queues.has(id) && !this.recovering) return undefined
    this.checkedIn.delete(id) // whatever becomes of the record
    try {
      const share = this.store.get(id)
      if (!share) return undefined
      try {
        record(share)
      } catch (e) {
        this.log(share, e)
      }
      return this.shutDown(share).catch((e) => this.log(share, e))
    } catch (e) {
      this.log({ id }, e)
      return undefined
    }
  }

  /** A failed recovery is no reason to wait: whoever comes next meets the same trouble. */
  private async recovered(): Promise<void> {
    await this.recovery?.catch(() => undefined)
  }

  // ---- the record

  /** The share as it is: ready only in the engine that it was checked in. */
  private seen(share: Share): Share {
    if (share.state !== 'ready') return share
    const pid = this.host.servePid()
    if (pid !== null && this.checkedIn.get(share.id) === pid) return share
    return { ...share, state: 'stopped', reason: reasonOf(NOT_CHECKED) }
  }

  private find(id: string): Share {
    const share = this.store.get(id)
    if (!share) throw new LocalizedError('sharing.unknown')
    return this.seen(share)
  }

  /** One that may still be used. */
  private usable(id: string): Share {
    const share = this.find(id)
    // Ending it again finishes it (end() works from both).
    if (share.state === 'ending' || share.state === 'preparing') throw new LocalizedError('sharing.inProgress')
    return share
  }

  private stopped(share: Share, reason: string | null): Share {
    this.checkedIn.delete(share.id) // whatever becomes of the record
    const next: Share = { ...share, state: 'stopped', reason }
    try {
      this.store.put(next)
    } finally {
      this.changed(share.id)
    }
    return next
  }

  private put(share: Share): void {
    this.store.put(share)
    this.changed(share.id)
  }

  private remove(id: string): void {
    this.store.remove(id)
    this.changed(id)
  }

  private changed(id: string): void {
    for (const cb of this.listeners) {
      try {
        cb(id)
      } catch (e) {
        this.log({ id }, e)
      }
    }
  }

  private log(share: Pick<Share, 'id'>, e: unknown): void {
    console.error(`Share ${share.id}:`, e instanceof Error ? e.message : e)
  }

  /** Only what rules are, with the folder's real path. Throws when the folder may not be shared. */
  private cleaned(r: ShareRules, id: string): ShareRules {
    const folder = r.folder && { path: this.folderOf(r.folder.path, id), write: r.folder.write }
    return { memory: r.memory, guestMcp: r.guestMcp, folder, terminal: r.terminal, webSearch: r.webSearch, mcp: [...new Set(r.mcp)], dailyLimit: r.dailyLimit }
  }

  /** The rules with the folder's real path, once it may be shared and nothing below it is a repository. Checked first,
   * so that what may not be shared (`~`, `/`) is refused for what it is and never looked through (each folder below
   * could ask the owner for access). `cleaned` checks it again after the wait. */
  private async lookedBelow(r: ShareRules, id: string): Promise<ShareRules> {
    if (!r.folder) return r
    const real = this.folderOf(r.folder.path, id)
    await this.host.holdsRepo(real)
    return { ...r, folder: { ...r.folder, path: real } }
  }

  private folderOf(path: string, id: string): string {
    const others = this.list().flatMap((s) => (s.id !== id && s.folder ? [s.folder.path] : []))
    return this.host.checkFolder(path, others)
  }

  // ---- what may run

  private startNow(share: Share, signal: AbortSignal): Promise<Share> {
    const running = share.state === 'ready'
    // Of one that did not run nothing should be left; if something is, it ran under other rules.
    return this.check(this.stopped(share, reasonOf(NOT_CHECKED)), { interrupt: running, kills: running ? 2 : 1 }, signal)
  }

  /** Comes to an end at once when it is overtaken, and then leaves the share to whoever did that. */
  private async check(share: Share, before: Before, signal: AbortSignal): Promise<Share> {
    let onAbort = (): void => undefined
    const overtaken = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('overtaken'))
    })
    overtaken.catch(() => undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    try {
      return await this.checkNow(share, before, signal, (p) => Promise.race([overtaken, p]))
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** `ask`: for what may be left to itself when the check is overtaken. Nothing that writes. */
  private async checkNow(share: Share, before: Before, signal: AbortSignal, ask: <T>(p: Promise<T>) => Promise<T>): Promise<Share> {
    const pid = this.host.servePid()
    let next: Share
    try {
      await this.prepare(share, before, ask)
      // What was checked is not what runs now.
      if (this.host.servePid() !== pid) throw new LocalizedError(NOT_CHECKED)
      next = { ...share, state: 'ready', reason: null }
    } catch (e) {
      if (signal.aborted) return this.get(share.id) ?? share
      this.log(share, e)
      const reason = decodeError(e) ? (e as Error).message : reasonOf('sharing.checkFailed')
      await ask(this.shutDown(share)).catch(() => undefined)
      next = { ...share, state: 'stopped', reason }
    }
    if (signal.aborted) return this.get(share.id) ?? share
    this.store.put(next)
    if (next.state === 'ready' && pid !== null) this.checkedIn.set(share.id, pid)
    this.changed(share.id) // only now does the list say ready
    return next
  }

  /** Throws unless the share may run. */
  private async prepare(share: Share, before: Before, ask: <T>(p: Promise<T>) => Promise<T>): Promise<void> {
    const { host } = this
    const { ops } = host
    const need = (good: boolean, code: string): void => {
      if (!good) throw new LocalizedError(code)
    }
    need(host.mode() === 'builtin', 'sharing.builtinOnly')
    need((host.macos() ?? 0) >= MIN_MACOS, 'sharing.macosOld')
    need(host.packKnowsSharing(), 'sharing.engineOld')
    need(share.memory === 'own' || memoryShareable(host.memoryBackend(), () => host.packKnowsHindsightShares()), 'sharing.memoryBackend')
    need(host.servePid() !== null, NOT_CHECKED)
    // The folder may have been replaced by a link since, or another share's put around it.
    if (share.folder) need(this.folderOf(share.folder.path, share.id) === share.folder.path, 'sharing.folderMissing')
    if (share.folder) await ask(host.holdsRepo(share.folder.path))
    const source = await ask(host.source(share.sourceProfile, { memory: share.memory !== 'own' }))
    if (!source) throw new LocalizedError('sharing.sourceGone')
    // A new secret at each start of the share; a check that stops nothing keeps the secret of the engine that runs.
    const guestTools = share.guestMcp ? host.guestTools(share.id, { fresh: before.kills > 0 }) : null
    const files = renderShareProfile(share, source, { guestName: share.guestName ?? '', home: host.profileHome(share.profile), guestTools })

    if (before.interrupt) await ask(ops.interruptTurns(share.profile))
    // The engine may be installing plugins there, which it switches on in the config.
    need(await ask(ops.configIntact(share.profile)), 'sharing.checkFailed')
    await ops.writeFiles(share.profile, files, source.home)
    await ask(Promise.resolve())
    for (let i = 0; i < before.kills; i++) need(await ask(ops.stopProcesses(share.id)), 'sharing.stopFailed')

    if (share.folder) {
      const test = await ask(ops.selfTest())
      if (!test.ok) console.error(`Share ${share.id}: the jail does not hold:`, test.failed.join(', '))
      need(test.ok, 'sharing.jailBroken')
    }
    need(await ask(ops.loaded(share.profile)), 'sharing.notGuarded')
    const allowed = toolsetsOf(files)
    const offered = await ask(ops.offeredToolsets(share.profile))
    need(offered.every((t) => allowed.includes(t)), 'sharing.extraTools')
    need(await ask(ops.configIntact(share.profile)), 'sharing.checkFailed')
  }

  // ---- what may not

  /**
   * No more tools, and nothing left running. The share is not ready any more by now, so no turn starts. Interrupting
   * one also refuses what waits for an approval; a call that had got further finds the new rules when it would start
   * something (nisso_jail/environment.py), or is killed. Twice: it may just have been starting.
   * `turns` false: at app start, when there can be no turn yet.
   */
  private async shutDown(share: Pick<Share, 'id' | 'profile'>, turns = true): Promise<boolean> {
    const { ops } = this.host
    const tried = (p: Promise<boolean>): Promise<boolean> => p.catch((e) => (this.log(share, e), false))
    if (turns) await tried(ops.interruptTurns(share.profile).then(() => true))
    const locked = await tried(ops.lock(share.profile).then(() => true))
    await tried(ops.stopProcesses(share.id))
    const killed = await tried(ops.stopProcesses(share.id))
    return locked && killed
  }

  private async finish(share: Share, turns = true): Promise<{ stopped: boolean }> {
    if (!(await this.shutDown(share, turns))) {
      this.put({ ...(this.store.get(share.id) ?? share), reason: reasonOf('sharing.stopFailed') })
      return { stopped: false }
    }
    // Not as it was: another end may have asked to delete it meanwhile.
    const deletes = (): boolean => this.deleting.has(share.id) || (this.store.get(share.id) ?? share).deleteProfile === true
    if (!deletes()) await this.host.ops.forgetKeys(share.profile)
    if (deletes()) await this.host.ops.deleteProfile(share.profile)
    this.remove(share.id)
    return { stopped: true }
  }

  /** A share that never ran. */
  private async clearAway(share: Share): Promise<void> {
    await this.host.ops.deleteProfile(share.profile)
    this.remove(share.id)
  }

  // ---- after a quit

  private async doRecover(): Promise<void> {
    // Without a list there may be shares all the same: it may have been lost.
    if (!this.store.exists()) return this.lockLost([])
    let shares: Share[]
    try {
      shares = this.store.list()
    } catch (e) {
      await this.lockLost([])
      throw e
    }
    for (const { id } of shares) await this.recoverOne(id).catch((e) => this.log({ id }, e))
    await this.lockLost(shares)
  }

  private async recoverOne(id: string): Promise<void> {
    const { ops } = this.host
    const share = this.store.get(id) // it may have been stopped meanwhile
    if (!share) return
    if (share.state === 'ending') {
      await this.finish(share, false)
      return
    }
    if (share.state === 'preparing') {
      if (await this.shutDown(share, false)) await this.clearAway(share)
      return
    }
    if (share.state === 'ready') this.stopped(share, reasonOf(NOT_CHECKED))
    if (!(await ops.stopProcesses(share.id))) this.log(share, 'some processes are left')
  }

  /** The share profiles that are not on record. */
  private async lockLost(known: Share[]): Promise<void> {
    for (const profile of this.host.shareProfiles()) {
      if (known.some((s) => s.profile === profile)) continue
      await this.shutDown({ id: shareIdOf(profile), profile }, false)
    }
  }
}
