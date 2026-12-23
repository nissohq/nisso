// When a bot is done with its browser, the tabs it opened close. A conversation's turn that used the browser ends: they
// close a minute later, or, when the bot asked something or was stopped, only after half an hour (a half-filled form must
// still be there for "yes, send it"). A scheduled job or a board card is
// watched in the engine and closes them the same way when it ends. Work the app cannot see at all (the other machine's)
// counts as done once the browser has been left alone for ten minutes. The owner's own tabs are not touched (manager.ts).

/** After a finished turn. */
export const TIDY_DONE_MS = 60_000
/** After a turn that ended with a question, an error or a stop. */
export const TIDY_ASKED_MS = 1_800_000
/** Without a turn to go by: this long without a command. */
export const TIDY_QUIET_MS = 600_000
/** How often a running job is looked at. */
export const TIDY_WATCH_MS = 30_000
/** The engine's last commands of a tool call may arrive just after its end. */
const TOOL_SLACK_MS = 5_000

export const isBrowserTool = (name: unknown): boolean => typeof name === 'string' && /(^|[_.:-])browser_/.test(name)

/** Whether the bot's last words wait for an answer: the last paragraph has a question in it. */
export function asksSomething(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const last = text.trim().split(/\n\s*\n/).at(-1) ?? ''
  return /[?？](?=$|[\s*_"'”’)\]])/.test(last)
}

export interface TidyDeps {
  /** Closes the tabs the bot opened. */
  close(profile: string): void
  /** The owner drives, or is asked to take over: nothing closes now. */
  busy(profile: string): boolean
  /** A turn of this conversation runs. */
  running(storedId: string): boolean
  /** A scheduled job or a board card of the bot runs; rejects when that cannot be known. */
  jobRuns(profile: string): Promise<boolean>
  /** Something the bot asked since then (ms) still waits for the owner. */
  waits(profile: string, since: number): boolean
  now?(): number
}

interface Work {
  /** Conversations that used the browser since the tabs last closed. */
  talks: Set<string>
  /** Conversations that wait for the owner's answer, and until when their pages stay. */
  asked: Map<string, number>
  /** Browser tool calls that run now. */
  calls: Set<string>
  callEndedAt: number
  /** The last command that belongs to no conversation's tool call. */
  elsewhereAt: number
  since: number
  /** A job was seen running since the last such command. */
  jobSeen: boolean
  watch: NodeJS.Timeout | null
  due: number
  timer: NodeJS.Timeout | null
}

export class TabTidy {
  private readonly work = new Map<string, Work>()

  constructor(private readonly d: TidyDeps) {}

  /** The engine sent a command to the profile's browser. */
  command(profile: string): void {
    const w = this.of(profile)
    const now = this.now()
    if (w.calls.size === 0) {
      // The tail of a call or of a job that just ended is no new work.
      if (now - w.callEndedAt <= TOOL_SLACK_MS && w.timer) return
      w.elsewhereAt = now
      if (!w.watch) this.watch(profile, w, 0)
    }
    this.setDue(profile, w, Math.max(w.due, now + TIDY_QUIET_MS))
  }

  toolStart(profile: string, storedId: string, toolId: string): void {
    const w = this.of(profile)
    w.talks.add(storedId)
    w.calls.add(`${storedId} ${toolId}`)
  }

  toolEnd(profile: string, storedId: string, toolId: string): void {
    const w = this.work.get(profile)
    if (w?.calls.delete(`${storedId} ${toolId}`)) w.callEndedAt = this.now()
  }

  turnEnd(profile: string, storedId: string, waits: boolean): void {
    const w = this.work.get(profile)
    if (!w?.talks.has(storedId)) return
    for (const c of [...w.calls]) if (c.startsWith(`${storedId} `)) w.calls.delete(c)
    const now = this.now()
    if (waits) w.asked.set(storedId, now + TIDY_ASKED_MS)
    else w.asked.delete(storedId)
    this.setDue(profile, w, Math.max(now + TIDY_DONE_MS, w.elsewhereAt + TIDY_QUIET_MS, ...w.asked.values()))
  }

  forget(profile: string): void {
    const w = this.work.get(profile)
    if (w?.timer) clearTimeout(w.timer)
    if (w?.watch) clearTimeout(w.watch)
    this.work.delete(profile)
  }

  dispose(): void {
    for (const p of [...this.work.keys()]) this.forget(p)
  }

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  private of(profile: string): Work {
    let w = this.work.get(profile)
    if (!w) this.work.set(profile, (w = { talks: new Set(), asked: new Map(), calls: new Set(), callEndedAt: -Infinity, elsewhereAt: -Infinity, since: this.now(), jobSeen: false, watch: null, due: 0, timer: null }))
    return w
  }

  private watch(profile: string, w: Work, ms: number): void {
    w.watch = setTimeout(() => void this.lookAtJobs(profile, w), ms)
    w.watch.unref?.()
  }

  private async lookAtJobs(profile: string, w: Work): Promise<void> {
    const runs = await this.d.jobRuns(profile).catch(() => null)
    if (this.work.get(profile) !== w) return
    const now = this.now()
    if (runs) {
      w.jobSeen = true
      // It may think or write for long between two looks at a page.
      this.setDue(profile, w, Math.max(w.due, now + TIDY_QUIET_MS))
    } else if (runs === false && w.jobSeen) {
      w.jobSeen = false
      w.watch = null
      w.elsewhereAt = -Infinity
      w.callEndedAt = now
      this.setDue(profile, w, Math.max(now + (this.d.waits(profile, w.since) ? TIDY_ASKED_MS : TIDY_DONE_MS), ...w.asked.values()))
      return
    }
    this.watch(profile, w, TIDY_WATCH_MS)
  }

  private setDue(profile: string, w: Work, due: number): void {
    const sooner = due < w.due
    w.due = due
    // A later time needs no new timer: the running one looks again when it fires (a page load is hundreds of commands).
    if (w.timer && !sooner) return
    if (w.timer) clearTimeout(w.timer)
    this.arm(profile, w)
  }

  private arm(profile: string, w: Work): void {
    w.timer = setTimeout(() => this.look(profile, w), Math.max(0, w.due - this.now()))
    w.timer.unref?.()
  }

  private look(profile: string, w: Work): void {
    w.timer = null
    const now = this.now()
    if (now >= w.due) {
      if (!this.d.busy(profile) && ![...w.talks].some((id) => this.d.running(id))) {
        this.forget(profile)
        this.d.close(profile)
        return
      }
      w.due = now + TIDY_DONE_MS
    }
    this.arm(profile, w)
  }
}
