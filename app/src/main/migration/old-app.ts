// Is the old (pre-rename) app still running? From its SingletonLock and its fixed ports, not from a process list,
// so no other app's processes are read. Two instances would fight over the ports and the engine MCP registration.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { LEGACY_PORTS } from '../../shared/coexist'

/** Mobile bridge, app MCP, CDP relay, published apps: the old (legacy-identity) app's packaged defaults. */
export const OLD_APP_PORTS: number[] = [LEGACY_PORTS.mobile, LEGACY_PORTS.mcp, LEGACY_PORTS.relay, LEGACY_PORTS.apps]

/** Chromium's SingletonLock is a symlink to `<host>-<pid>`; the pid when the host is this Mac, else null. */
function lockPid(oldDir: string, hostname: string): number | null {
  try {
    const m = /^(.*)-(\d+)$/.exec(fs.readlinkSync(path.join(oldDir, 'SingletonLock')))
    if (!m || m[1] !== hostname) return null
    const pid = Number(m[2])
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

export async function oldAppRunning(o: { oldDir: string; isPidAlive: (pid: number) => boolean; portBusy: (port: number) => Promise<boolean>; ports: number[]; hostname?: string }): Promise<boolean> {
  const pid = lockPid(o.oldDir, o.hostname ?? os.hostname())
  if (pid !== null && o.isPidAlive(pid)) return true
  for (const port of o.ports) if (await o.portBusy(port)) return true
  return false
}

/** `kill(pid, 0)`. EPERM (another user's process, e.g. a reused pid) is not this user's old app. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** True when something accepts a connection on 127.0.0.1:<port> (within 500 ms). */
export function portBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port })
    const done = (v: boolean) => {
      s.destroy()
      resolve(v)
    }
    s.setTimeout(500, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}
