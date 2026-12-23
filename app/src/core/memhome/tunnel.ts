import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { forwardArgv, type SshTarget, type SshTransport } from '../ssh/transport'
import { VPS_PORTS } from '../vps/units'

/** This Mac's ends: its gate and Postgres, and where the VPS's two answer here. */
export interface TunnelPorts {
  gate: number
  postgres: number
  peerGate: number
  peerPostgres: number
}

/** Every end on 127.0.0.1, on both machines: nothing of the memory is ever open to a network. */
export function tunnelForwards(p: TunnelPorts, vps: Pick<typeof VPS_PORTS, 'hindsight' | 'memoryPostgres' | 'peerGate' | 'peerPostgres'> = VPS_PORTS): string[] {
  const at = (port: number, to: number): string => `127.0.0.1:${port}:127.0.0.1:${to}`
  return ['-L', at(p.peerGate, vps.hindsight), '-L', at(p.peerPostgres, vps.memoryPostgres), '-R', at(vps.peerGate, p.gate), '-R', at(vps.peerPostgres, p.postgres)]
}

/**
 * A connection that broke without a goodbye (the Mac slept, the network changed) may hold the VPS's two ports for long:
 * ends the sshd that still listens there. $@ = the ports.
 */
export const FREE_PORTS =
  'for p in "$@"; do for i in $(ss -Hltnp "sport = :$p" 2>/dev/null | grep sshd | grep -o "pid=[0-9]*" | cut -d= -f2 | sort -u); do kill "$i" 2>/dev/null || true; done; done'

const FIRST_WAIT_MS = 1_000
const MAX_WAIT_MS = 30_000
/** With ExitOnForwardFailure an ssh that lives this long has all four ports. */
const UP_AFTER_MS = 4_000

export interface Tunnel {
  up(): boolean
  /** Resolves once it is up; rejects after `ms`. */
  ready(ms?: number): Promise<void>
  /** Try now instead of at the next turn (the Mac woke up). */
  nudge(): void
  stop(): void
}

/** The one connection between the two machines' memories, made by the Mac and kept up for as long as Nisso runs. */
export function startTunnel(o: {
  ssh: Pick<SshTransport, 'run'>
  target: () => SshTarget | null
  ports: () => Promise<TunnelPorts>
  vps?: Parameters<typeof tunnelForwards>[1]
  onChange?: (up: boolean) => void
  spawn?: (cmd: string, args: string[]) => ChildProcess
}): Tunnel {
  const vps = o.vps ?? VPS_PORTS
  const spawn = o.spawn ?? ((cmd, args) => nodeSpawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }))
  let child: ChildProcess | null = null
  let up = false
  let stopped = false
  let wake: (() => void) | null = null
  const set = (v: boolean): void => {
    if (v === up) return
    up = v
    o.onChange?.(v)
  }

  const once = async (): Promise<{ lived: boolean; err: string }> => {
    const target = o.target()
    if (!target) return { lived: false, err: '' }
    const args = forwardArgv(target, tunnelForwards(await o.ports(), vps))
    if (stopped) return { lived: false, err: '' }
    return new Promise((done) => {
      const c = spawn('ssh', args)
      child = c
      let err = ''
      let lived = false
      const timer = setTimeout(() => {
        lived = true
        set(true)
      }, UP_AFTER_MS)
      const end = (): void => {
        clearTimeout(timer)
        if (child === c) child = null
        set(false)
        done({ lived, err })
      }
      c.stderr?.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-2_000)))
      c.once('error', end)
      c.once('exit', end)
    })
  }

  const loop = async (): Promise<void> => {
    let wait = FIRST_WAIT_MS
    while (!stopped) {
      let r = { lived: false, err: '' }
      try {
        r = await once()
        if (!stopped && /remote port forwarding failed/.test(r.err)) {
          const t = o.target()
          if (t) await o.ssh.run(t, [...(t.user === 'root' ? [] : ['sudo', '-n']), 'sh', '-c', FREE_PORTS, 'sh', String(vps.peerGate), String(vps.peerPostgres)], undefined, { timeoutMs: 30_000 })
        }
      } catch (e) {
        console.error('Memory tunnel:', e instanceof Error ? e.message : e)
      }
      if (stopped) return
      wait = r.lived ? FIRST_WAIT_MS : Math.min(wait * 2, MAX_WAIT_MS)
      await new Promise<void>((done) => {
        const t = setTimeout(done, wait)
        wake = () => {
          clearTimeout(t)
          wait = FIRST_WAIT_MS
          done()
        }
      })
      wake = null
    }
  }
  void loop()

  return {
    up: () => up,
    async ready(ms = 60_000) {
      const end = Date.now() + ms
      wake?.()
      while (!up) {
        if (stopped || Date.now() > end) throw new Error('the connection between the two machines did not come up')
        await new Promise((r) => setTimeout(r, 250))
      }
    },
    nudge: () => wake?.(),
    stop() {
      stopped = true
      wake?.()
      child?.kill()
      set(false)
    }
  }
}
