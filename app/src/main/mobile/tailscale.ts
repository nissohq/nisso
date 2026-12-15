import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { LocalizedError } from '../../shared/i18n/errors'
import { APP_PORTS } from '../../shared/coexist'
import { mobileEnv } from '../app-env'

export type Exec = (file: string, args: string[]) => Promise<{ stdout: string }>

/** Every tailscale CLI call gets this long. `serve` can block for good waiting on the admin console. */
export const EXEC_TIMEOUT_MS = 15_000
/** Our own guard fires a bit after the child's timeout, which normally wins and carries the partial output. */
const GUARD_MARGIN_MS = 1000
const ENABLE_URL = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/

/** child_process.execFile with a timeout; a killed child rejects with its partial stdout/stderr. */
export function execFileExec(timeoutMs: number = EXEC_TIMEOUT_MS): Exec {
  return (file, args) =>
    new Promise((resolve, reject) => {
      execFile(file, args, { timeout: timeoutMs, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
        if (err) return reject(Object.assign(err, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
        resolve({ stdout: String(stdout) })
      })
    })
}

export interface TailscaleState {
  installed: boolean
  running: boolean
  loginName: string | null
  dnsName: string | null
}

/** Own port, so an existing `tailscale serve` on 443/8443 (e.g. the engine dashboard) is left alone. Per identity
 * (shared/coexist.ts): the private build 8781, Nisso its own, so the two apps never share or overwrite a serve entry. */
export const HTTPS_PORT = APP_PORTS.tailscaleHttps
const BIN_CANDIDATES = [
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
]

export function defaultBin(): string {
  return BIN_CANDIDATES.find((p) => fs.existsSync(p)) ?? BIN_CANDIDATES[0]
}

interface StatusJson {
  BackendState?: string
  Self?: { UserID?: number | string; DNSName?: string }
  User?: Record<string, { LoginName?: string }>
}

/** The phone's and sharing's calls of `serve` and `funnel` change the same thing, so they come one after the other. */
let serving: Promise<unknown> = Promise.resolve()
export function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const p = serving.then(run)
  serving = p.catch(() => undefined)
  return p
}

/** Settles even if the exec never does (the controller queue must not wedge). */
export function guardedExec(execRaw: Exec, timeoutMs: number): Exec {
  return (file, args) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(
        () => reject(Object.assign(new Error('timeout'), { killed: true, code: 'ETIMEDOUT', stdout: '', stderr: '' })),
        timeoutMs + GUARD_MARGIN_MS
      )
      t.unref?.()
      execRaw(file, args).then(
        (r) => {
          clearTimeout(t)
          resolve(r)
        },
        (e) => {
          clearTimeout(t)
          reject(e)
        }
      )
    })
}

/** What the CLI says is to be opened to allow something on the tailnet, if its error holds such a link. */
export function enableLink(err: unknown): string | null {
  const e = err as { stdout?: string; stderr?: string; message?: string }
  return ENABLE_URL.exec([e.stdout, e.stderr, e.message].filter(Boolean).join('\n'))?.[0] ?? null
}

/**
 * `strict`: nothing is changed while it cannot be told what is served (sharing: guests come in there). Otherwise what
 * cannot be told is taken for our own, so that the phone is not cut off by a status that cannot be read.
 */
export function createTailscale(execRaw: Exec, bin: string = defaultBin(), timeoutMs: number = EXEC_TIMEOUT_MS, httpsPort: number = HTTPS_PORT, strict = false) {
  const exec = guardedExec(execRaw, timeoutMs)

  async function status(): Promise<TailscaleState> {
    let stdout: string
    try {
      ;({ stdout } = await exec(bin, ['status', '--json']))
    } catch (err) {
      const code = (err as { code?: string }).code
      // A non-zero exit (e.g. daemon stopped) still means the binary exists.
      if (code === 'ENOENT') return { installed: false, running: false, loginName: null, dnsName: null }
      const out = (err as { stdout?: string }).stdout
      if (typeof out !== 'string' || !out) return { installed: true, running: false, loginName: null, dnsName: null }
      stdout = out
    }
    let j: StatusJson
    try {
      j = JSON.parse(stdout) as StatusJson
    } catch {
      return { installed: true, running: false, loginName: null, dnsName: null }
    }
    const uid = j.Self?.UserID
    const loginName = uid !== undefined ? (j.User?.[String(uid)]?.LoginName ?? null) : null
    const dns = j.Self?.DNSName?.replace(/\.$/, '') || null
    return { installed: true, running: j.BackendState === 'Running', loginName, dnsName: dns }
  }

  /** The proxy targets now served on our port, those of `dnsName` only if one is given. Throws when it cannot be told. */
  async function servedTargets(dnsName?: string): Promise<string[]> {
    try {
      const { stdout } = await exec(bin, ['serve', 'status', '--json'])
      const j = JSON.parse(stdout) as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> } | null
      return Object.entries(j?.Web ?? {})
        .filter(([k]) => (dnsName === undefined ? k.endsWith(`:${httpsPort}`) : k === `${dnsName}:${httpsPort}`))
        .flatMap(([, v]) => Object.values(v.Handlers ?? {}).map((h) => h.Proxy ?? '?'))
    } catch (err) {
      throw serveError(err)
    }
  }

  function serveError(err: unknown): LocalizedError {
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean; code?: string }
    // Serve not yet allowed on the tailnet: the CLI prints the admin link and waits.
    const link = enableLink(err)
    if (link) return new LocalizedError('mobile.serveNotEnabled', { link })
    if (e.killed || e.code === 'ETIMEDOUT') return new LocalizedError('mobile.serveTimeout', { seconds: Math.round(timeoutMs / 1000) })
    const first = (e.stderr || e.message || '').split('\n').find((l) => l.trim())?.trim() ?? 'unknown error'
    return new LocalizedError('mobile.serveFailed', { reason: first })
  }

  const ours = (target: string, port: number): boolean => target.replace(/\/$/, '') === `http://127.0.0.1:${port}`

  async function publish(port: number): Promise<string> {
    const s = await status()
    if (!s.dnsName) throw new LocalizedError('mobile.noDnsName')
    const taken = (await (strict ? servedTargets() : servedTargets().catch(() => []))).find((t) => !ours(t, port))
    if (taken) throw new LocalizedError('mobile.portTaken', { port: httpsPort, taken })
    try {
      await exec(bin, ['serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${port}`])
    } catch (err) {
      throw serveError(err)
    }
    return `https://${s.dnsName}:${httpsPort}/`
  }

  /** Turns our port off — unless something else is served there now, which is not ours to remove. Says whether there was
   * something of ours, and if so whether it is gone. */
  async function takeBack(port: number): Promise<'none' | 'gone' | 'left'> {
    const targets = await servedTargets()
    if (!targets.some((t) => ours(t, port))) return 'none'
    if (targets.some((t) => !ours(t, port))) return 'left'
    await exec(bin, ['serve', `--https=${httpsPort}`, 'off'])
    return (await servedTargets()).some((t) => ours(t, port)) ? 'left' : 'gone'
  }

  async function unpublish(port: number): Promise<void> {
    if (strict) return void (await takeBack(port))
    const targets = await servedTargets().catch(() => null)
    if (targets && (targets.length === 0 || targets.some((t) => !ours(t, port)))) return
    await exec(bin, ['serve', `--https=${httpsPort}`, 'off'])
  }

  /** Whether this machine's name leads to that port now. */
  async function serves(port: number): Promise<boolean> {
    const { dnsName } = await status()
    const targets = dnsName ? await servedTargets(dnsName) : []
    return targets.length > 0 && targets.every((t) => ours(t, port))
  }

  return {
    status,
    publish: (port: number) => inTurn(() => publish(port)),
    unpublish: (port: number): Promise<void> => inTurn(() => unpublish(port)),
    takeBack: (port: number) => inTurn(() => takeBack(port)),
    serves: (port: number) => inTurn(() => serves(port))
  }
}

/**
 * Dev-only bridge port override (NISSO_MOBILE_PORT), so a dev run can sit next to an installed app that
 * owns the default port. Honored only when unpackaged and NISSO_MOBILE_DEV=1; null means "use the default".
 */
/** The packaged app's phone-bridge port. */
export const DEFAULT_MOBILE_PORT = APP_PORTS.mobile

export function mobileDevPort(env: Record<string, string | undefined>, packaged: boolean): number | null {
  if (packaged || mobileEnv('DEV', env) !== '1') return null
  const port = Number(mobileEnv('PORT', env))
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null
}

/** Dev stand-in for Tailscale: never runs the CLI, the bridge is reached on plain loopback. */
export function createLoopbackTailscale() {
  return {
    status: async (): Promise<TailscaleState> => ({ installed: true, running: true, loginName: null, dnsName: '127.0.0.1' }),
    publish: async (port: number): Promise<string> => `http://127.0.0.1:${port}/`,
    unpublish: async (_port: number): Promise<void> => undefined,
    takeBack: async (_port: number): Promise<'gone'> => 'gone',
    serves: async (_port: number): Promise<boolean> => true
  }
}
