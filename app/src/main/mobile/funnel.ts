import { FUNNEL_PORTS } from '../../shared/mobile'
import { defaultBin, enableLink, EXEC_TIMEOUT_MS, guardedExec, inTurn, type Exec } from './tailscale'

// Tailscale Funnel: one loopback port of this Mac on the internet, under its Tailscale name. Strict: nothing is changed
// while it cannot be told what is served, and only what leads to our own port is ever taken back.

export type FunnelPort = (typeof FUNNEL_PORTS)[number]

export type FunnelProblem =
  | 'noTailscale' | 'tailscaleOff'
  | 'notAllowed' // the tailnet does not let this Mac use Funnel; `link`: where that is changed
  | 'noCerts' // HTTPS certificates are off in the tailnet
  | 'noFreePort' // `ports`: none is free; `reserved`: those of them that only another door of ours keeps it from
  | 'portTaken' // `ports`: the one where something else is now
  | 'failed'

export class FunnelError extends Error {
  readonly link?: string
  readonly ports?: number[]
  readonly reserved?: number[]
  readonly reason?: string

  constructor(readonly problem: FunnelProblem, more: { link?: string; ports?: number[]; reserved?: number[]; reason?: string } = {}) {
    super(`Funnel: ${problem}${more.reason ? ` (${more.reason})` : ''}`)
    Object.assign(this, more)
  }
}

interface StatusJson {
  BackendState?: string
  CertDomains?: string[] | null
  Self?: { DNSName?: string; CapMap?: Record<string, unknown> | null }
}
interface Served {
  TCP?: Record<string, unknown> | null
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> | null }> | null
  AllowFunnel?: Record<string, boolean> | null
  /** What runs in a terminal, by its session. */
  Foreground?: Record<string, Served> | null
}

/** `avoid`: ports that are kept for another door of ours, also while it is closed. */
export interface PortChoice {
  avoid?: readonly number[]
}

function pick(free: readonly FunnelPort[], o: PortChoice = {}): FunnelPort | undefined {
  return free.find((p) => !o.avoid?.includes(p))
}

function noFreePort(ports: readonly FunnelPort[], o: PortChoice = {}): FunnelError {
  const reserved = ports.filter((p) => o.avoid?.includes(p))
  return new FunnelError('noFreePort', { ports: [...ports], ...(reserved.length ? { reserved } : {}) })
}

const PORTS_CAP = /^https:\/\/tailscale\.com\/cap\/funnel-ports\?ports=([\d,-]+)$/
const portOf = (hostPort: string): number => Number(hostPort.slice(hostPort.lastIndexOf(':') + 1))

/** The ports the tailnet lets this Mac use; null: no Funnel at all. */
function allowedPorts(s: StatusJson): FunnelPort[] | null {
  const caps = Object.keys(s.Self?.CapMap ?? {})
  if (!caps.some((c) => c === 'funnel' || c === 'https://tailscale.com/cap/funnel')) return null
  const said = caps.flatMap((c) => PORTS_CAP.exec(c)?.[1].split(',') ?? [])
  return FUNNEL_PORTS.filter((p) =>
    said.some((r) => {
      const [from, to = from] = r.split('-').map(Number)
      return from <= p && p <= to
    })
  )
}

export function createFunnel(execRaw: Exec, bin: string = defaultBin(), timeoutMs: number = EXEC_TIMEOUT_MS) {
  const exec = guardedExec(execRaw, timeoutMs)

  function errorOf(err: unknown): FunnelError {
    const e = err as { stderr?: string; message?: string; killed?: boolean; code?: string }
    if (e.code === 'ENOENT') return new FunnelError('noTailscale')
    if (e.killed || e.code === 'ETIMEDOUT') return new FunnelError('failed', { reason: 'timeout' })
    return new FunnelError('failed', { reason: (e.stderr || e.message || '').split('\n').find((l) => l.trim())?.trim().slice(0, 300) ?? 'unknown error' })
  }

  async function json<T>(args: string[]): Promise<T> {
    try {
      return (JSON.parse((await exec(bin, args)).stdout) ?? {}) as T
    } catch (err) {
      throw errorOf(err)
    }
  }

  /** The status of a Tailscale that runs, and this Mac's name. */
  async function status(): Promise<{ s: StatusJson; name: string }> {
    const s = await json<StatusJson>(['status', '--json'])
    const name = s.Self?.DNSName?.replace(/\.$/, '')
    if (s.BackendState !== 'Running' || !name) throw new FunnelError('tailscaleOff')
    return { s, name }
  }

  /** Every configuration there is: the kept one, and those of terminals. */
  async function served(): Promise<Served[]> {
    const j = await json<Served>(['serve', 'status', '--json'])
    return [j, ...Object.values(j.Foreground ?? {})]
  }

  const isServed = (all: Served[], port: number): boolean =>
    all.some((c) => Object.keys(c.TCP ?? {}).some((p) => Number(p) === port) || [...Object.keys(c.Web ?? {}), ...Object.keys(c.AllowFunnel ?? {})].some((k) => portOf(k) === port))

  /** What is served on the port: nothing, our own only, or something else (also beside ours). */
  function whose(all: Served[], port: number, loopback: number): 'none' | 'ours' | 'other' {
    if (!isServed(all, port)) return 'none'
    const targets = all.flatMap((c) => Object.entries(c.Web ?? {}).filter(([k]) => portOf(k) === port).flatMap(([, w]) => Object.entries(w.Handlers ?? {})))
    const ours = targets.length > 0 && targets.every(([path, h]) => path === '/' && h.Proxy?.replace(/\/$/, '') === `http://127.0.0.1:${loopback}`)
    return ours ? 'ours' : 'other'
  }

  /** The first port on which nothing is served, on any path, by anyone, and which is not to be avoided. */
  async function choose(o?: PortChoice): Promise<FunnelPort> {
    const { s } = await status()
    // Not allowed yet: it would be one of these.
    const allowed = allowedPorts(s) ?? [...FUNNEL_PORTS]
    const all = await served()
    const free = pick(allowed.filter((p) => !isServed(all, p)), o)
    if (free === undefined) throw noFreePort(allowed, o)
    return free
  }

  /** Gives the address. Where Funnel is not allowed, the CLI says where to allow it, and waits until it is killed. */
  async function publish(port: FunnelPort, loopback: number): Promise<string> {
    const { s, name } = await status()
    if (whose(await served(), port, loopback) === 'other') throw new FunnelError('portTaken', { ports: [port] })
    const isAllowed = allowedPorts(s)?.includes(port) === true
    if (isAllowed && !s.CertDomains?.length) throw new FunnelError('noCerts')
    try {
      await exec(bin, ['funnel', '--bg', `--https=${port}`, `http://127.0.0.1:${loopback}`])
    } catch (err) {
      const link = enableLink(err)
      throw link || !isAllowed ? new FunnelError('notAllowed', link ? { link } : {}) : errorOf(err)
    }
    return `https://${name}${port === 443 ? '' : `:${port}`}`
  }

  /** Whether the port of this Mac's name leads to ours, from the internet, and nowhere else. */
  async function serves(port: FunnelPort, loopback: number): Promise<boolean> {
    const { name } = await status()
    const all = await served()
    return whose(all, port, loopback) === 'ours' && all.some((c) => c.AllowFunnel?.[`${name}:${port}`] === true && !!c.Web?.[`${name}:${port}`])
  }

  /** `left`: something else is there too, or it did not go. */
  async function takeBack(port: FunnelPort, loopback: number): Promise<'none' | 'gone' | 'left'> {
    const now = whose(await served(), port, loopback)
    // Something else, that is not ours to touch, unless ours is beside it.
    if (now === 'none') return 'none'
    if (now === 'other') return (await leadsHere(port, loopback)) ? 'left' : 'none'
    try {
      await exec(bin, ['funnel', `--https=${port}`, 'off'])
    } catch (err) {
      throw errorOf(err)
    }
    return (await leadsHere(port, loopback)) ? 'left' : 'gone'
  }

  async function leadsHere(port: number, loopback: number): Promise<boolean> {
    return (await served()).some((c) =>
      Object.entries(c.Web ?? {}).some(([k, w]) => portOf(k) === port && Object.values(w.Handlers ?? {}).some((h) => h.Proxy?.replace(/\/$/, '') === `http://127.0.0.1:${loopback}`))
    )
  }

  return {
    /** Whether the tailnet lets this Mac use Funnel. */
    allowed: async (): Promise<boolean> => allowedPorts((await status()).s) !== null,
    choose: (o?: PortChoice) => inTurn(() => choose(o)),
    publish: (port: FunnelPort, loopback: number) => inTurn(() => publish(port, loopback)),
    serves: (port: FunnelPort, loopback: number) => inTurn(() => serves(port, loopback)),
    takeBack: (port: FunnelPort, loopback: number) => inTurn(() => takeBack(port, loopback))
  }
}
export type Funnel = ReturnType<typeof createFunnel>

/** For a run from the sources: the "internet" is this machine, so nothing is published. */
export function createLoopbackFunnel(): Funnel {
  async function choose(o?: PortChoice): Promise<FunnelPort> {
    const port = pick(FUNNEL_PORTS, o)
    if (port === undefined) throw noFreePort(FUNNEL_PORTS, o)
    return port
  }
  return {
    allowed: async () => true, choose, publish: async (_port, loopback) => `http://127.0.0.1:${loopback}`,
    serves: async () => true, takeBack: async () => 'gone'
  }
}
