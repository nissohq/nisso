/** Brings the chosen things over, in the background, and goes on after a quit. One run at a time; the app has one ImportRun. */
import { EventEmitter } from 'node:events'
import { setImmediate as soon, setTimeout as sleep } from 'node:timers/promises'
import type { MemoryBackend } from '../../shared/engine'
import { decodeError, LocalizedError } from '../../shared/i18n/errors'
import { IMPORT_PHASES, type AgentChoice, type ImportAgent, type ImportChoice, type ImportPhase, type ImportSource, type ImportState } from '../../shared/importer'
import { MAIN_BOT } from '../../shared/main-bot'
import { conversationBytes } from '../engine/import-sources'
import { stateFilesFrozen, type StateFile } from '../state-file'
import { newJournal, readJournal, type Journal } from './journal'
import { isChosen, withChannels, withFailure, withReport, type PhaseReport } from './result'
import { logFailure, WriterStopped } from './stage'
import { Staging, sweepStaging } from './staging'
import { hasBot, REDONE, writePhase, type StepDeps } from './steps'
import { ENGINE_FELL, passingFault, pauseAfter, unlessAborted } from './tries'

export interface RunDeps extends StepDeps {
  /** `<userData>/import-run.json`. */
  journal: StateFile
  findSources(): ImportSource[]
  /** Whether the engine answers and may be written to. False also while an update of it is being installed. */
  engineUp(): Promise<boolean>
  /** How often the engine has come up so far. A writer that fails while this changes is repeated. */
  engineStarts(): number
  /** How often the app itself took the engine down so far, e.g. to restart it. Such an end is not the writer's doing. */
  engineStops(): number
  /** Resolves once the choice is final, see `MemoryDeps.backend`. */
  backend(): Promise<MemoryBackend>
  /** For tests. Ends early when the signal is aborted; a rejection counts as that. */
  wait?(ms: number, signal: AbortSignal): Promise<unknown>
  now?(): number
}

/** Between two looks at an engine that is not up, or at a move. Whoever knows earlier calls `resume()`. */
const POLL_MS = 2_000
/** How long `stop()` waits for the item at hand. */
const STOP_MS = 1_000
/** At least so long between two 'state' events. */
const EMIT_MS = 250

export const IDLE: ImportState = { status: 'idle', waitingFor: null, phase: null, agent: null, done: 0, total: 0, result: null }

interface EngineCounts {
  starts: number
  stops: number
}

/** The run at work, from `start()` or `resume()` until it ended or was stopped. */
interface Active {
  control: AbortController
  /** Why `control` was aborted. */
  ending: 'cancelled' | 'stopped' | null
  choice: ImportChoice
  /** Null while the source is still being read. */
  run: Journal | null
  live: Omit<ImportState, 'result'>
  /** Settled once nothing is going on any more. Never rejects. */
  over: Promise<unknown>
}

/**
 * Emits 'state' (ImportState), a few times a second at most.
 *
 * The phases go in the order of IMPORT_PHASES, each for all agents. A phase that fails is listed and the others go on. What can
 * pass (the engine is away, the disk is full) puts the run in status `waiting`; it tries again by itself, with growing pauses.
 */
export class ImportRun extends EventEmitter {
  private last: Journal | null
  private active: Active | null = null
  /** `stop()` was called: nothing begins any more. */
  private isClosed = false
  /** Ends the pause that the run is in. */
  private wake: (() => void) | null = null
  /** What changes bots and is going on: renames, deletions, a pass of the sync. None of them rejects. */
  private readonly changes = new Set<Promise<unknown>>()
  private scanned: { source: ImportSource; agents: ImportAgent[] } | null = null
  private readonly swept: Promise<void>
  private timer: NodeJS.Timeout | null = null
  private emittedAt = 0

  constructor(private readonly d: RunDeps) {
    super()
    this.last = readJournal(d.journal)
    this.swept = sweepStaging(d.layout, this.last?.status === 'running' ? this.last.runId : null)
  }

  state(): ImportState {
    if (this.active) return { ...this.active.live, result: this.active.run?.result ?? null }
    if (!this.last) return IDLE
    const { status, phase, result } = this.last
    if (status === 'running') return { ...IDLE, status: 'waiting', waitingFor: 'importer.engineAway', phase, result }
    return { ...IDLE, status, result }
  }

  /** Something is being read or written right now, so an engine update has to wait. Not while the run itself waits: an
   * update may be just what it needs, and `engineUp` keeps it from going on meanwhile. */
  busy(): boolean {
    return this.active?.live.status === 'running'
  }

  sources(): ImportSource[] {
    return this.d.findSources()
  }

  async scan(s: ImportSource, signal?: AbortSignal): Promise<ImportAgent[]> {
    const agents = await this.d.helper.scan(s, signal)
    this.scanned = { source: s, agents }
    return agents
  }

  /** By the last scan, when that was of this source. */
  async agentsOf(s: ImportSource, signal?: AbortSignal): Promise<ImportAgent[]> {
    const last = this.scanned
    return last?.source.kind === s.kind && last.source.path === s.path ? last.agents : this.scan(s, signal)
  }

  /** Resolves when the agents and personas are written, or the run ended before; the rest continues. Rejects when nothing was
   * begun: `importer.alreadyRunning` (also for a run that waits to be resumed), `importer.noAgent`, `importer.noSpace`, an
   * error of the scan, `importer.moving`, `importer.notStarted`, `importer.diskFull`, or `importer.cancelled`. */
  async start(c: ImportChoice): Promise<ImportState> {
    if (this.active || this.last?.status === 'running') throw new LocalizedError('importer.alreadyRunning')
    if (this.isClosed) throw new LocalizedError('importer.cancelled')
    const a = this.begin(null, c)
    const prepared = this.prepare(c, a.control.signal)
    a.over = prepared.catch(() => undefined)
    try {
      a.run = await prepared
    } catch (e) {
      this.end()
      throw a.ending ? new LocalizedError('importer.cancelled') : e
    }
    this.last = a.run
    return new Promise((resolve) => {
      const started = () => resolve(this.state())
      a.over = this.work(a, a.run!, started).then(started)
    })
  }

  /** Goes on with a run that a quit or a crash cut off, and ends the pause of one that waits. Call it at the start of the app
   * and whenever the engine comes up. Resolves at once. */
  async resume(): Promise<void> {
    if (this.isClosed) return
    if (this.active) this.wake?.()
    else if (this.last?.status === 'running') {
      const a = this.begin(this.last, this.last.choice)
      a.over = this.work(a, this.last, () => undefined)
    }
  }

  /** Ends the run for good, after the item at hand. What is in stays, and so does the result. */
  async cancel(): Promise<ImportState> {
    if (this.active) await this.halt(this.active, 'cancelled')
    if (this.last?.status === 'running') await this.close(this.last, 'cancelled')
    return this.state()
  }

  /** Renames or deletes a bot by `fn`. Refused while a run that is not over brings things to it, also one that waits: the
   * writers would make the old folder again. A run that starts meanwhile waits for the end of `fn`. */
  async changeBot<T>(bot: string, fn: () => Promise<T>): Promise<T> {
    if (bot === MAIN_BOT) return fn() // it keeps its id, and cannot be deleted
    if (this.fills(bot)) throw new LocalizedError('importer.botInUse')
    return this.holdingRuns(fn)
  }

  /** Runs a pass of the sync with the owner's other machine, which changes the files of all bots, also renames and deletes
   * them. Null, with nothing done, while a run is not over, also one that waits. A run that starts meanwhile waits for it. */
  async betweenRuns<T>(pass: () => Promise<T>): Promise<T | null> {
    if (this.active || this.last?.status === 'running') return null
    return this.holdingRuns(pass)
  }

  private async holdingRuns<T>(fn: () => Promise<T>): Promise<T> {
    const change = fn()
    const over = change.catch(() => undefined)
    this.changes.add(over)
    try {
      return await change
    } finally {
      this.changes.delete(over)
    }
  }

  /** Whether a run that is not over brings things to this bot. */
  private fills(bot: string): boolean {
    const choice = this.active?.choice ?? (this.last?.status === 'running' ? this.last.choice : null)
    if (!choice) return false
    const { map } = this.d
    const isIts = (agent: string) => map.get(choice.source, agent) === bot || map.pending(choice.source, agent) === bot
    return choice.agents.some((c) => isIts(c.id)) || !!this.state().result?.agents.some((a) => a.bot === bot)
  }

  /** For the app's exit, before the engine is stopped: the journal and the staging stay, and the next start of the app can
   * `resume()`. Waits a second at most for the item at hand; what that still brings later is found again then. */
  async stop(): Promise<void> {
    this.isClosed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.active) await Promise.race([this.halt(this.active, 'stopped'), sleep(STOP_MS)])
  }

  // --- beginning and ending

  private begin(run: Journal | null, choice: ImportChoice): Active {
    // One that goes on does so when the engine is up.
    const status = run ? { status: 'waiting' as const, waitingFor: 'importer.engineAway' } : { status: 'running' as const }
    const live = { ...IDLE, ...status, phase: run?.phase ?? 'agents' }
    this.active = { control: new AbortController(), ending: null, choice, run, live, over: Promise.resolve() }
    this.changed()
    return this.active
  }

  private end(): void {
    this.active = null
    this.wake = null
    this.changed()
  }

  private async halt(a: Active, how: 'cancelled' | 'stopped'): Promise<void> {
    if (a.ending !== 'cancelled') a.ending = how
    a.control.abort()
    this.wake?.()
    await a.over
  }

  /** Looks at everything that can refuse a run. Writes the journal as its last step, and nothing before. */
  private async prepare(c: ImportChoice, signal: AbortSignal): Promise<Journal> {
    if (stateFilesFrozen()) throw new LocalizedError('importer.moving')
    await unlessAborted(signal, Promise.all([this.swept, ...this.changes]))
    const { source } = c
    const scan = await this.agentsOf(source, signal)
    const found = new Map(scan.map((x) => [x.id, x]))
    if (!c.agents.length || c.agents.some((x) => !found.has(x.id)) || new Set(c.agents.map((x) => x.id)).size < c.agents.length) throw new LocalizedError('importer.noAgent')

    // One copy to read from, and one of what is written.
    const needed = 2 * c.agents.reduce((n, x) => n + (isChosen(x, 'conversations') ? conversationBytes(source, x.id) : 0), 0)
    if (needed > (await this.freeSpace(signal))) throw new LocalizedError('importer.noSpace', { gb: Math.ceil(needed / 1e9) })

    const ids = c.agents.filter((x) => x.memories).map((x) => x.id)
    const facts = ids.length ? await this.d.helper.hindsight(source, ids, signal) : {}
    const run = newJournal(c, scan, facts, (this.d.now ?? Date.now)())
    if (signal.aborted) throw new LocalizedError('importer.cancelled')
    if (stateFilesFrozen()) throw new LocalizedError('importer.moving') // it would not be written
    try {
      this.d.journal.write(run, 0o600)
    } catch (e) {
      logFailure('the journal could not be written', e)
      throw new LocalizedError((e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'importer.diskFull' : 'importer.notStarted')
    }
    return run
  }

  /** Never rejects. */
  private async work(a: Active, run: Journal, agentsWritten: () => void): Promise<void> {
    const staging = new Staging(this.d.layout, this.d.helper, run)
    try {
      await unlessAborted(a.control.signal, this.swept)
      for (const phase of IMPORT_PHASES) {
        const chosen = run.choice.agents.filter((c) => isChosen(c, phase))
        run.phase = phase
        for (const [i, c] of chosen.entries()) {
          // These two count their own pieces, once they know them.
          const isCounted = phase === 'memories' || phase === 'conversations'
          this.show(a, { phase, agent: c.id, done: isCounted ? 0 : i, total: isCounted ? 0 : chosen.length })
          try {
            await this.step(a, run, staging, phase, c)
          } catch (e) {
            this.stopIfEnding(a)
            this.giveUp(run, phase, c, `${c.id}/${phase}`, e)
          }
        }
        if (phase === 'agents') agentsWritten()
      }
      // Its last entry is not on the disk yet when the home began to move meanwhile.
      while (this.d.journal.isHeldBack()) await this.pause(a, 'importer.moving', POLL_MS)
      await this.close(run, 'done')
    } catch (e) {
      if (!a.ending) logFailure('the run broke off', e)
      if (a.ending !== 'stopped') await this.close(run, a.ending ?? 'done')
    }
    this.end()
  }

  private async close(run: Journal, status: 'done' | 'cancelled'): Promise<void> {
    Object.assign(run, { status, phase: null, tries: {} })
    const isSaved = this.save(run)
    await new Staging(this.d.layout, this.d.helper, run).clean()
    // There may be room again now. A cancelled run must not come back, so better no journal than the old one.
    if (!isSaved && !this.save(run) && status === 'cancelled' && !this.d.journal.isHeldBack()) {
      try {
        this.d.journal.remove()
      } catch (e) {
        logFailure('the journal of a cancelled run is still there', e)
      }
    }
    this.changed()
  }

  /** The run goes on without it: what is done twice after a quit adds nothing twice. */
  private save(run: Journal): boolean {
    if (this.d.journal.isHeldBack()) return false
    try {
      this.d.journal.write(run, 0o600)
      return true
    } catch (e) {
      logFailure('the journal could not be written', e)
      return false
    }
  }

  // --- one phase of one agent

  /** Returns when it is brought or listed as failed. */
  private async step(a: Active, run: Journal, staging: Staging, phase: ImportPhase, c: AgentChoice): Promise<void> {
    const agent = run.agents.find((x) => x.id === c.id)!
    const there = () => run.result.agents.find((x) => x.id === c.id)!
    let wasRedone = false
    for (;;) {
      this.stopIfEnding(a)
      let key = `${c.id}/${phase}`
      // Without a bot there is nothing to write to; its own phase has listed that.
      if (run.finished.includes(key) || (phase !== 'agents' && !there().bot)) return
      let report: PhaseReport | null = null
      let error: unknown = null
      let since = this.engineCounts()
      try {
        await this.untilReady(a)
        const backend = phase === 'memories' ? await this.memory(a) : 'none'
        if (phase === 'memories') key += `/${backend}`
        if (run.finished.includes(key)) return
        const bot = phase === 'agents' ? '' : this.botOf(run, c, there().bot!)
        since = this.engineCounts()
        const progress = (done: number, total: number) => this.show(a, { done, total })
        report = await writePhase(this.d, { run, staging, phase, c, bot, backend, signal: a.control.signal, progress, save: () => this.save(run) })
      } catch (e) {
        error = e
        if (e instanceof WriterStopped) report = e.report
      }
      if (report) run.result = withReport(run.result, agent, c, phase, report)

      if (error === null) {
        // Most writers list what fails one by one, and then that can be the engine's doing. A bot's steps are tried twice in any
        // case: nobody does them later.
        const isFailing = report!.skipped.some((s) => s.reason === 'failed')
        const isUnfinished = phase === 'agents' && (agent.isNew || agent.main) && !!report!.warnings?.some((w) => REDONE.includes(w.code))
        const fell = (isFailing || isUnfinished) && (await this.engineFell(a, since))
        const isRepeated = a.ending ? fell : fell ? this.isAgainAfterFall(run, key, report, since) : isUnfinished && !wasRedone
        if (!isRepeated) {
          // Also when the run is ending: a second call would not say again what this one did.
          this.finish(run, phase, c, key)
          if (phase === 'conversations') await staging.dropSessions(c).catch((e) => logFailure('a staged file is still there', e))
          return
        }
        wasRedone = true
        this.save(run)
        continue
      }
      this.save(run)
      this.stopIfEnding(a)
      if (!(await this.triesAgain(a, run, key, report, error, since))) return this.giveUp(run, phase, c, key, error)
    }
  }

  private finish(run: Journal, phase: ImportPhase, c: AgentChoice, key: string): void {
    if (phase === 'agents') run.result = withChannels(run.result, run.agents.find((x) => x.id === c.id)!, c)
    run.finished.push(key)
    delete run.tries[key]
    this.save(run)
  }

  private giveUp(run: Journal, phase: ImportPhase, c: AgentChoice, key: string, e: unknown): void {
    logFailure(`a phase was given up: ${phase}`, e)
    run.result = withFailure(run.result, run.agents.find((x) => x.id === c.id)!, c, phase, e)
    this.finish(run, phase, c, key)
  }

  /** The bot as it is called now: it can have been renamed since. Throws when it was deleted, or its folder would come back. */
  private botOf(run: Journal, c: AgentChoice, before: string): string {
    const { source } = run.choice
    const bot = this.d.map.get(source, c.id) ?? before
    // By its id alone it could be another bot, made since.
    if (this.d.map.isGone(source, c.id) || !hasBot(this.d, bot)) throw new LocalizedError('importer.noAgent')
    if (bot !== before) run.result = { agents: run.result.agents.map((x) => (x.id === c.id ? { ...x, bot } : x)) }
    return bot
  }

  /** Waits until a failed phase is worth another try; false when it is not, or had enough of them. */
  private async triesAgain(a: Active, run: Journal, key: string, report: PhaseReport | null, error: unknown, since: EngineCounts): Promise<boolean> {
    if (await this.engineFell(a, since)) {
      this.stopIfEnding(a)
      const isAgain = this.isAgainAfterFall(run, key, report, since)
      this.save(run)
      return isAgain // it is waited for anyway, as long as it takes
    }
    const code = await passingFault(error, () => this.freeSpace(a.control.signal))
    this.stopIfEnding(a)
    if (!code) return false
    const ms = pauseAfter(run, key, code, report)
    this.save(run)
    if (ms === null) return false
    await this.pause(a, code, ms)
    return true
  }

  // --- waiting

  /** Not knowing it holds nothing up. */
  private freeSpace(signal: AbortSignal): Promise<number> {
    return unlessAborted(signal, this.d.freeSpace()).catch(() => Infinity)
  }

  /** False also when the run is ending. */
  private isUp(a: Active): Promise<boolean> {
    return unlessAborted(a.control.signal, this.d.engineUp()).catch(() => false)
  }

  private engineCounts(): EngineCounts {
    return { starts: this.d.engineStarts(), stops: this.d.engineStops() }
  }

  /** Whether the engine went down since, or is about to. True also when the run is ending. */
  private async engineFell(a: Active, since: EngineCounts): Promise<boolean> {
    return !(await this.isUp(a)) || this.d.engineStarts() !== since.starts || this.d.engineStops() !== since.stops
  }

  /** Only so often when nobody took it down: what is written may be what brings it down. */
  private isAgainAfterFall(run: Journal, key: string, report: PhaseReport | null, since: EngineCounts): boolean {
    return this.d.engineStops() !== since.stops || pauseAfter(run, key, ENGINE_FELL, report) !== null
  }

  /** As long as it takes: nothing can be written without the engine, and nothing may be during a move. */
  private async untilReady(a: Active): Promise<void> {
    for (;;) {
      const waitingFor = stateFilesFrozen() ? 'importer.moving' : (await this.isUp(a)) ? null : 'importer.engineAway'
      this.stopIfEnding(a)
      if (!waitingFor) return this.show(a, { status: 'running', waitingFor })
      await this.pause(a, waitingFor, POLL_MS)
    }
  }

  /** The run stays `waiting` after it, until `untilReady`. */
  private async pause(a: Active, waitingFor: string, ms: number): Promise<void> {
    this.stopIfEnding(a)
    const pause = new AbortController()
    this.wake = () => pause.abort()
    this.show(a, { status: 'waiting', waitingFor })
    await (this.d.wait ?? ((n, signal) => sleep(n, undefined, { signal })))(ms, pause.signal).catch(() => undefined)
    this.wake = null
    this.stopIfEnding(a)
  }

  /** The memory that the user chose, which may still be downloading. */
  private async memory(a: Active): Promise<MemoryBackend> {
    const { signal } = a.control
    const backend = this.d.backend()
    if (!(await unlessAborted(signal, Promise.race([backend.then(() => true), soon(false)])))) this.show(a, { status: 'waiting', waitingFor: 'importer.memoryNotReady' })
    const chosen = await unlessAborted(signal, backend)
    await this.untilReady(a)
    return chosen
  }

  private stopIfEnding(a: Active): void {
    if (a.ending) throw new LocalizedError('importer.cancelled')
  }

  // --- telling

  private show(a: Active, o: Partial<Active['live']>): void {
    a.live = { ...a.live, ...o }
    this.changed()
  }

  private changed(): void {
    if (this.timer || this.isClosed) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.emittedAt = Date.now()
      this.emit('state', this.state())
    }, Math.max(0, this.emittedAt + EMIT_MS - Date.now()))
  }
}
