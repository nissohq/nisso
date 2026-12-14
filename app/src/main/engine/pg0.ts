import fs from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import type { BuiltinLayout } from './paths'
import { processAlive, psCommand } from './reap'

/**
 * The engine's own pg0 postgres (Hindsight's database). hindsight-api 0.9.1 starts it through the pg0 CLI
 * (hindsight_api/pg0.py, pg0-embedded 0.18.1 `pg0 start --name hindsight [--port N]`), which daemonises postgres OUT of
 * Hindsight's process group: stopping the group does not stop it (nisse kit R27). The engine therefore stops it itself,
 * by the pid in its own data dir's postmaster.pid, and gives it an explicit port.
 */

/** pg0 keeps instance `hindsight` under `$PG0_HOME/instances/hindsight/data` (PG0_HOME = layout.hindsightPg0, env.ts). */
export function enginePgDataDir(layout: BuiltinLayout): string {
  return join(layout.hindsightPg0, 'instances', 'hindsight', 'data')
}

/** The postmaster pid (first line of `<dataDir>/postmaster.pid`), or null when there is none or it is not a pid. */
export function readPostmasterPid(dataDir: string): number | null {
  let text: string
  try {
    text = fs.readFileSync(join(dataDir, 'postmaster.pid'), 'utf8')
  } catch {
    return null
  }
  const first = text.split('\n')[0]?.trim() ?? ''
  if (!/^\d+$/.test(first)) return null
  const pid = Number(first)
  return pid > 1 ? pid : null
}

/** Whether the engine's own postgres is alive now: its postmaster.pid names a live process whose command line holds the
 * engine data dir (a stale file or a reused pid does not count). */
export function enginePostgresRunning(layout: BuiltinLayout, o: Pick<PgStopOptions, 'commandOf' | 'alive'> = {}): boolean {
  const dataDir = enginePgDataDir(layout)
  const pid = readPostmasterPid(dataDir)
  if (pid === null || pid === process.pid) return false
  return (o.alive ?? processAlive)(pid) && ((o.commandOf ?? psCommand)(pid) ?? '').includes(dataDir)
}

export interface PgStopOptions {
  commandOf?: (pid: number) => string | null
  alive?: (pid: number) => boolean
  /** Signals ONE process (the postmaster), not a group. */
  killPid?: (pid: number, sig: NodeJS.Signals) => void
  /** How long the fast shutdown may take before the last-resort SIGKILL. */
  waitMs?: number
  sleep?: (ms: number) => Promise<void>
}

const POLL_MS = 100

const defaultKillPid = (pid: number, sig: NodeJS.Signals): void => {
  try {
    process.kill(pid, sig)
  } catch {
    /* already gone */
  }
}

/**
 * Stops the engine's postgres: the pid its own postmaster.pid names, only while that process is alive AND its command
 * line holds the engine data dir (a reused pid, or another user's/app's postgres, is never touched). SIGINT = postgres'
 * fast shutdown (what `pg_ctl stop -m fast` sends); done once postmaster.pid is gone or the process has exited; after
 * `waitMs` SIGKILL as a last resort, again only when the file still names that same live engine postgres.
 * 'none': no pid file; 'stale': a pid file naming no engine postgres; 'stopped'; 'killed'.
 */
export async function stopEnginePostgres(layout: BuiltinLayout, o: PgStopOptions = {}): Promise<'none' | 'stale' | 'stopped' | 'killed'> {
  const commandOf = o.commandOf ?? psCommand
  const alive = o.alive ?? processAlive
  const killPid = o.killPid ?? defaultKillPid
  const waitMs = o.waitMs ?? 15_000
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const dataDir = enginePgDataDir(layout)
  const pidFile = join(dataDir, 'postmaster.pid')
  const pid = readPostmasterPid(dataDir)
  if (pid === null) return 'none'
  const ours = (p: number) => p !== process.pid && alive(p) && (commandOf(p) ?? '').includes(dataDir)
  if (!ours(pid)) return 'stale'
  killPid(pid, 'SIGINT')
  let waited = 0
  while (fs.existsSync(pidFile) && alive(pid) && waited < waitMs) {
    await sleep(POLL_MS)
    waited += POLL_MS
  }
  if (!fs.existsSync(pidFile) || !alive(pid)) return 'stopped'
  if (readPostmasterPid(dataDir) !== pid || !ours(pid)) return 'stopped'
  killPid(pid, 'SIGKILL')
  return 'killed'
}

/** True when something accepts a TCP connection on `port` at 127.0.0.1 or ::1 (a listener a 127.0.0.1 bind test can
 * miss, e.g. on the wildcard address). */
export async function loopbackPortInUse(port: number, timeoutMs = 500): Promise<boolean> {
  const tryHost = (host: string) =>
    new Promise<boolean>((resolve) => {
      const s = net.connect({ port, host })
      const done = (v: boolean) => {
        s.destroy()
        resolve(v)
      }
      s.setTimeout(timeoutMs, () => done(false))
      s.once('connect', () => done(true))
      s.once('error', () => done(false))
    })
  return (await tryHost('127.0.0.1')) || (await tryHost('::1'))
}

/** The postgres port: the persisted one when it is free, else another free loopback port that nothing answers on.
 * Called after the engine's own leftover postgres is stopped, so a port still answering belongs to someone else. */
export async function pickDbPort(
  persisted: number | null,
  o: { pick: (preferred: number | null) => Promise<number>; inUse?: (port: number) => Promise<boolean> }
): Promise<number> {
  const inUse = o.inUse ?? loopbackPortInUse
  let preferred = persisted
  for (let i = 0; i < 10; i++) {
    const p = await o.pick(preferred)
    if (!(await inUse(p))) return p
    preferred = null
  }
  throw new LocalizedError('engine.noFreePort')
}
