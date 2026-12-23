import { spawn as nodeSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { LocalizedError } from '../../shared/i18n/errors'
import { openLog } from './log-file'

export type ChildLike = EventEmitter & { pid?: number; stdout: Readable | null; stderr: Readable | null }

export type SpawnFn = (
  cmd: string,
  args: string[],
  o: { env: NodeJS.ProcessEnv; cwd: string; detached: true; stdio: ['ignore', 'pipe', 'pipe'] }
) => ChildLike

export type KillFn = (pid: number, sig: NodeJS.Signals) => void

export type ChildState = 'stopped' | 'starting' | 'running' | 'backoff' | 'degraded'

/** `memory-tunnel` never goes into state.json: an older Nisso would refuse the whole file for it. */
export type ChildName = 'hindsight' | 'serve' | 'gateway' | 'llm-bridge' | 'memory-tunnel'

const defaultSpawn: SpawnFn = (cmd, args, o) => nodeSpawn(cmd, args, o)

/** The whole process group (the child is spawned detached, so it leads its own group). */
const defaultKill: KillFn = (pid, sig) => {
  try {
    process.kill(-pid, sig)
  } catch {
    /* already gone */
  }
}

const START_POLL_MS = 500
const NULL_HEALTH_RUNNING_MS = 1_000
const RUNNING_POLL_MS = 10_000
const RUNNING_FAILED_POLLS = 3
const RESET_AFTER_RUNNING_MS = 60_000
const FAILURE_WINDOW_MS = 5 * 60_000
const FAILURES_TO_DEGRADE = 5
/** After SIGKILL, how long a stop still waits for the exit event before it gives up on it. */
const AFTER_KILL_MS = 500
export const DEFAULT_START_TIMEOUT_MS = 60_000
export const DEFAULT_GRACE_MS = 20_000

/** Spec §3: 1 s doubling, capped at 60 s; `n` counts failures since the last reset (from 0). */
export function backoffDelay(n: number): number {
  return Math.min(1_000 * 2 ** n, 60_000)
}

export interface SupervisedOptions {
  name: ChildName
  cmd: string
  args: string[]
  env: NodeJS.ProcessEnv
  cwd: string
  logFile: string
  /** null: the child counts as running 1 s after spawn. */
  health: (() => Promise<boolean>) | null
  spawn?: SpawnFn
  kill?: KillFn
  now?: () => number
  startTimeoutMs?: number
  /** Awaited before every spawn, also a restart's; a failure of it does not hold the spawn up. */
  before?: () => Promise<unknown>
  /** After each spawn: the child's pid (= its process group) and argv; the built-in engine records it for reaping. */
  onSpawn?: (pid: number, argv: string[]) => void
  /** When that child has exited (or was given up as hung). */
  onExit?: (pid: number) => void
}

interface Pending {
  resolve: () => void
  reject: (e: Error) => void
}

/**
 * One supervised child: spawn (own process group), health, restart with backoff, `degraded` after 5 failures in
 * 5 minutes, and a stop that signals the group with SIGTERM, then SIGKILL after the grace.
 */
export class Supervised extends EventEmitter {
  readonly name: ChildName
  private st: ChildState = 'stopped'
  private child: ChildLike | null = null
  /** Bumped on every spawn and stop: callbacks of an older attempt are ignored. */
  private gen = 0
  private exponent = 0
  private failures: number[] = []
  private timers = new Set<NodeJS.Timeout>()
  private pending: Pending[] = []
  private log: Writable | null = null
  private piped: Readable[] = []
  private stopping = false
  private readonly o: SupervisedOptions
  private readonly spawnFn: SpawnFn
  private readonly killFn: KillFn
  private readonly now: () => number

  constructor(o: SupervisedOptions) {
    super()
    this.o = o
    this.name = o.name
    this.spawnFn = o.spawn ?? defaultSpawn
    this.killFn = o.kill ?? defaultKill
    this.now = o.now ?? Date.now
  }

  state(): ChildState {
    return this.st
  }

  /** The present process; null while there is none. */
  pid(): number | null {
    return this.child?.pid ?? null
  }

  /** Resolves once running; rejects with `engine.startTimeout` (and backs off) or `engine.childDegraded`. A stop resolves it. */
  start(): Promise<void> {
    if (this.st === 'running') return Promise.resolve()
    const p = new Promise<void>((resolve, reject) => this.pending.push({ resolve, reject }))
    if (this.st === 'stopped' || this.st === 'degraded') {
      this.stopping = false
      this.spawnOnce()
    }
    return p
  }

  /** From `degraded`: reset the counters and start again. */
  retry(): void {
    if (this.st !== 'degraded') return
    this.failures = []
    this.exponent = 0
    void this.start().catch(() => undefined)
  }

  async stop(graceMs = DEFAULT_GRACE_MS): Promise<void> {
    this.stopping = true
    this.gen++
    this.clearTimers()
    this.settle(null)
    const child = this.child
    this.child = null
    if (child && child.pid !== undefined && !exited(child)) {
      const pid = child.pid
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(escalate)
          clearTimeout(giveUp)
          resolve()
        }
        let giveUp: NodeJS.Timeout | undefined
        child.once('exit', finish)
        const escalate = setTimeout(() => {
          this.killFn(pid, 'SIGKILL')
          giveUp = setTimeout(finish, AFTER_KILL_MS)
        }, graceMs)
        this.killFn(pid, 'SIGTERM')
      })
    }
    this.closeLog()
    this.setState('stopped')
  }

  private spawnOnce(): void {
    const gen = ++this.gen
    this.setState('starting')
    const before = this.o.before
    if (!before) return this.spawnNow(gen)
    const go = () => {
      if (gen === this.gen) this.spawnNow(gen) // else stopped meanwhile
    }
    void before().then(go, go)
  }

  private spawnNow(gen: number): void {
    if (!this.log) {
      try {
        this.log = openLog(this.o.logFile)
        // A full disk or a write after the stop must never crash the app.
        this.log.on('error', () => undefined)
      } catch {
        this.log = null
      }
    }
    this.log?.write(`--- ${this.name} start ${new Date(this.now()).toISOString()} ---\n`)
    let child: ChildLike
    try {
      child = this.spawnFn(this.o.cmd, this.o.args, { env: this.o.env, cwd: this.o.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      this.log?.write(`--- spawn failed: ${e instanceof Error ? e.message : String(e)} ---\n`)
      this.failure(gen)
      return
    }
    this.child = child
    const pid = child.pid
    if (pid !== undefined) this.hook(() => this.o.onSpawn?.(pid, [this.o.cmd, ...this.o.args]))
    const log = this.log
    const streams = [child.stdout, child.stderr].filter((r): r is Readable => !!r)
    if (log) {
      for (const r of streams) {
        r.pipe(log, { end: false })
        this.piped.push(r)
      }
    }
    const onEnd = (code: unknown, signal: unknown) => {
      if (exited(child)) return
      markExited(child)
      if (log) for (const r of streams) r.unpipe(log)
      this.piped = this.piped.filter((r) => !streams.includes(r))
      if (pid !== undefined) this.hook(() => this.o.onExit?.(pid))
      if (gen !== this.gen) return
      this.log?.write(`--- ${this.name} exited (code ${String(code)}, signal ${String(signal)}) ---\n`)
      this.child = null
      // The leader is gone, but its group may still hold children of its own: end them too.
      if (pid !== undefined) {
        try {
          this.killFn(pid, 'SIGTERM')
        } catch {
          /* the group is gone */
        }
      }
      this.failure(gen)
    }
    child.once('exit', onEnd)
    child.once('error', (e: unknown) => onEnd(e instanceof Error ? e.message : 'error', null))

    this.after(gen, this.o.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS, () => {
      this.log?.write(`--- ${this.name} start timed out ---\n`)
      this.killHung(gen)
      this.settle(new LocalizedError('engine.startTimeout', { name: this.name }))
    })
    const health = this.o.health
    if (!health) {
      this.after(gen, NULL_HEALTH_RUNNING_MS, () => this.becameRunning(gen))
      return
    }
    const poll = () =>
      this.after(gen, START_POLL_MS, () => {
        void check(health).then((ok) => {
          if (gen !== this.gen || this.st !== 'starting') return
          if (ok) this.becameRunning(gen)
          else poll()
        })
      })
    poll()
  }

  private becameRunning(gen: number): void {
    if (gen !== this.gen || this.st !== 'starting') return
    this.clearTimers()
    this.setState('running')
    this.settle(null)
    // Own decision: 60 s of running resets the backoff exponent (the failure window still counts).
    this.after(gen, RESET_AFTER_RUNNING_MS, () => {
      this.exponent = 0
    })
    const health = this.o.health
    if (!health) return
    let failed = 0
    const poll = () =>
      this.after(gen, RUNNING_POLL_MS, () => {
        void check(health).then((ok) => {
          if (gen !== this.gen || this.st !== 'running') return
          failed = ok ? 0 : failed + 1
          if (failed >= RUNNING_FAILED_POLLS) {
            this.log?.write(`--- ${this.name} failed ${RUNNING_FAILED_POLLS} health checks ---\n`)
            this.killHung(gen)
          } else poll()
        })
      })
    poll()
  }

  /** An unresponsive child: SIGKILL its group, forget it, and count a failure. */
  private killHung(gen: number): void {
    const child = this.child
    this.child = null
    if (child?.pid !== undefined && !exited(child)) {
      try {
        this.killFn(child.pid, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
    this.failure(gen)
  }

  /** A hook must never break supervision. */
  private hook(fn: () => void): void {
    try {
      fn()
    } catch {
      /* ignored */
    }
  }

  private failure(gen: number): void {
    if (gen !== this.gen || this.stopping) return
    this.gen++
    this.clearTimers()
    const t = this.now()
    this.failures = [...this.failures.filter((f) => t - f < FAILURE_WINDOW_MS), t]
    if (this.failures.length >= FAILURES_TO_DEGRADE) {
      this.setState('degraded')
      this.settle(new LocalizedError('engine.childDegraded', { name: this.name }))
      return
    }
    this.setState('backoff')
    const delay = backoffDelay(this.exponent++)
    const g = this.gen
    this.after(g, delay, () => this.spawnOnce())
  }

  /** A timer that only fires while attempt `gen` is current. */
  private after(gen: number, ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t)
      if (gen === this.gen && !this.stopping) fn()
    }, ms)
    this.timers.add(t)
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
  }

  /** Resolve (null) or reject every pending start. */
  private settle(err: Error | null): void {
    for (const p of this.pending.splice(0)) err ? p.reject(err) : p.resolve()
  }

  private closeLog(): void {
    const log = this.log
    this.log = null
    if (!log) return
    for (const r of this.piped.splice(0)) r.unpipe(log)
    log.end()
  }

  private setState(s: ChildState): void {
    if (this.st === s) return
    this.st = s
    this.emit('state', s)
  }
}

const EXITED = Symbol('exited')
const exited = (c: ChildLike): boolean => (c as unknown as Record<symbol, boolean>)[EXITED] === true
const markExited = (c: ChildLike): void => {
  ;(c as unknown as Record<symbol, boolean>)[EXITED] = true
}

async function check(health: () => Promise<boolean>): Promise<boolean> {
  try {
    return (await health()) === true
  } catch {
    return false
  }
}
