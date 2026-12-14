import { execFileSync } from 'node:child_process'

/** A built-in child group as recorded in state.json while it runs (spawned detached: its pid is its pgid). */
export interface ChildRecord {
  name: 'hindsight' | 'serve' | 'gateway' | 'llm-bridge'
  pgid: number
  startedAt: number
  /** The argv it was spawned with, joined by spaces. */
  cmd: string
}

/** The command line of `pid` (`ps -o command= -p`), or null when there is no such process. */
export function psCommand(pid: number): string | null {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim()
    return out || null
  } catch {
    return null
  }
}

/** True for a live, non-zombie process. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
  try {
    return !execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim().startsWith('Z')
  } catch {
    return false
  }
}

const killGroup = (pgid: number, sig: NodeJS.Signals): void => {
  try {
    process.kill(-pgid, sig)
  } catch {
    /* already gone */
  }
}

export interface ReapOptions {
  commandOf?: (pid: number) => string | null
  alive?: (pid: number) => boolean
  /** Signals the whole group. */
  kill?: (pgid: number, sig: NodeJS.Signals) => void
  /** How long a group gets between SIGTERM and SIGKILL. */
  waitMs?: number
  sleep?: (ms: number) => Promise<void>
}

const POLL_MS = 100

/**
 * Ends the recorded groups a crashed app left behind. A group is signalled only when its leader is alive and its
 * command line still contains the recorded argv (which holds the engine's own path and port): a reused pid that
 * now belongs to something else is never touched. SIGTERM, then SIGKILL after `waitMs`. Returns the reaped pgids.
 */
export async function reapOrphans(records: ChildRecord[], o: ReapOptions = {}): Promise<number[]> {
  const commandOf = o.commandOf ?? psCommand
  const alive = o.alive ?? processAlive
  const kill = o.kill ?? killGroup
  const waitMs = o.waitMs ?? 3000
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const reaped: number[] = []
  for (const r of records) {
    const pgid = r.pgid
    if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid || !r.cmd) continue
    if (!alive(pgid)) continue
    const actual = commandOf(pgid)
    if (!actual || !actual.includes(r.cmd)) continue
    kill(pgid, 'SIGTERM')
    reaped.push(pgid)
    let waited = 0
    while (alive(pgid) && waited < waitMs) {
      await sleep(POLL_MS)
      waited += POLL_MS
    }
    if (alive(pgid)) kill(pgid, 'SIGKILL')
  }
  return reaped
}
