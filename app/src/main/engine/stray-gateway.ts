import fs from 'node:fs'
import { join, sep } from 'node:path'
import type { BuiltinLayout } from './paths'
import { processAlive, psCommand } from './reap'

/**
 * A gateway of the built-in engine that is not the app's child. The engine starts one by itself when a client of it (a
 * board worker, a scheduled run) finds none, e.g. while the app quits. It outlives the app, holds the home, keeps the
 * app's own gateway from starting, and stays on the old pack over an upgrade, whose copy of the home it writes into.
 */

export interface StrayGatewayOptions {
  commandOf?: (pid: number) => string | null
  alive?: (pid: number) => boolean
  /** Signals ONE process. */
  killPid?: (pid: number, sig: NodeJS.Signals) => void
  /** How long its own shutdown may take before SIGKILL. */
  waitMs?: number
  sleep?: (ms: number) => Promise<void>
}

const POLL_MS = 100

/** The pid in the home's `gateway.pid`, or null. */
function gatewayPid(layout: BuiltinLayout): number | null {
  try {
    const pid = (JSON.parse(fs.readFileSync(join(layout.home, 'gateway.pid'), 'utf8')) as { pid?: unknown } | null)?.pid
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 1 && pid !== process.pid ? pid : null
  } catch {
    return null
  }
}

/**
 * Stops the gateway that the home's `gateway.pid` names, only while that process is alive and its command line is a
 * `gateway run` of a pack under this engine's own `runtime/` (a reused pid or another engine is never touched). Call it
 * only while the app's own gateway is not running. SIGTERM, then SIGKILL after `waitMs`. True when there was one.
 */
export async function stopStrayGateway(layout: BuiltinLayout, o: StrayGatewayOptions = {}): Promise<boolean> {
  const commandOf = o.commandOf ?? psCommand
  const alive = o.alive ?? processAlive
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const waitMs = o.waitMs ?? 25_000
  const signal = (pid: number, sig: NodeJS.Signals) => {
    try {
      ;(o.killPid ?? process.kill.bind(process))(pid, sig)
    } catch {
      /* already gone */
    }
  }
  const pid = gatewayPid(layout)
  if (pid === null) return false
  const ours = () => {
    if (!alive(pid)) return false
    const cmd = commandOf(pid) ?? ''
    return cmd.includes(join(layout.root, 'runtime') + sep) && /\sgateway run(\s|$)/.test(cmd)
  }
  if (!ours()) return false
  signal(pid, 'SIGTERM')
  for (let waited = 0; alive(pid) && waited < waitMs; waited += POLL_MS) await sleep(POLL_MS)
  if (ours()) signal(pid, 'SIGKILL')
  return true
}
