import { execFile, spawn as nodeSpawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { LocalizedError } from '../../shared/i18n/errors'
import type { ClaudeStatus } from '../../shared/onboarding'

/** The Claude subscription of the built-in engine: the official `claude` CLI, logged in under the engine's own
 * CLAUDE_CONFIG_DIR (`<engine>/claude-config`), which the claude-subscription-directsdk plugin then uses. The user's
 * own Claude Code login (~/.claude, its Keychain item) is never read or touched. */

/** The plugin refuses an older CLI (claude-subscription-directsdk `_MIN_CLAUDE_VERSION`). */
export const MIN_CLAUDE_VERSION: readonly [number, number, number] = [2, 1, 280]
/** Where `claude` is looked for after PATH (the plugin's own list): a GUI app inherits a bare PATH. */
const HOME_PREFIXES = ['.local/bin', '.claude/local', 'bin', '.npm-global/bin', '.bun/bin', '.volta/bin']
const SYSTEM_PREFIXES = ['/opt/homebrew/bin', '/usr/local/bin']
/** Env that would make `claude` sign in some other way than the engine's own login. */
const INHERITED_AUTH = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL']
/** Metered logins (`auth status` authMethod): they bill API usage, not the subscription (plugin `_METERED_AUTH`). */
const METERED = new Set(['api_key', 'api_key_helper', 'third_party'])
const LOGIN_TIMEOUT_MS = 10 * 60_000
const RUN_TIMEOUT_MS = 20_000

export type Env = Record<string, string | undefined>
export interface RunResult {
  code: number | null
  stdout: string
}
export interface LoginChild extends EventEmitter {
  stdout: Readable | null
  stdin?: Writable | null
  kill(): void
}

export interface ClaudeLoginDeps {
  configDir: string
  home: string
  env?: Env
  exists?: (p: string) => boolean
  run?: (cmd: string, args: string[], env: Env) => Promise<RunResult>
  spawn?: (cmd: string, args: string[], env: Env) => LoginChild
  /** The running login printed its page's address (once per login). */
  onUrl?: (url: string) => void
}

export interface ClaudeLogin {
  status(): Promise<ClaudeStatus>
  /** Runs `claude auth login --claudeai` (it opens the browser and waits on its loopback callback); resolves with the
   * status once it ends. A second call while one runs joins it. */
  login(): Promise<ClaudeStatus>
  /** Ends a running login (leaving the step, or the user gives up). */
  cancel(): void
  /** The sign-in URL the running login printed (to open it again), else null. */
  loginUrl(): string | null
  /** Hands the code claude.ai shows to the running login; false when none runs or the code is not one. */
  submitCode(code: string): boolean
}

const defaultRun = (cmd: string, args: string[], env: Env): Promise<RunResult> =>
  new Promise((resolve) => {
    execFile(cmd, args, { env: env as NodeJS.ProcessEnv, timeout: RUN_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0
      resolve({ code, stdout: String(stdout ?? '') })
    })
  })

/** The code claude.ai shows after sign-in (`<code>#<state>`): one line, URL-safe characters only. */
const CODE_RE = /^[A-Za-z0-9_\-.~#]{8,1024}$/

const defaultSpawn = (cmd: string, args: string[], env: Env): LoginChild =>
  nodeSpawn(cmd, args, { env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as LoginChild

function parseVersion(out: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(out)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function older(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] < min[i]
  return false
}

function planLabel(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return ''
  return /^claude/i.test(s) ? s : `Claude ${s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}`
}

export function createClaudeLogin(d: ClaudeLoginDeps): ClaudeLogin {
  const exists = d.exists ?? ((p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  })
  const run = d.run ?? defaultRun
  const spawn = d.spawn ?? defaultSpawn
  let running: { child: LoginChild; done: Promise<ClaudeStatus> } | null = null
  let url: string | null = null

  const childEnv = (): Env => {
    const env: Env = { ...(d.env ?? process.env) }
    for (const k of INHERITED_AUTH) delete env[k]
    env.HOME = d.home
    env.CLAUDE_CONFIG_DIR = d.configDir
    return env
  }

  const resolveClaude = (env: Env): string | null => {
    const dirs = [
      ...String(env.PATH ?? '').split(delimiter).filter((p) => p && isAbsolute(p)),
      ...HOME_PREFIXES.map((p) => join(d.home, p)),
      ...SYSTEM_PREFIXES
    ]
    for (const dir of dirs) {
      const p = join(dir, 'claude')
      if (exists(p)) return p
    }
    return null
  }

  const status = async (): Promise<ClaudeStatus> => {
    const env = childEnv()
    const cmd = resolveClaude(env)
    if (!cmd) return { installed: false, outdated: false, loggedIn: false, plan: '', version: null }
    const v = parseVersion((await run(cmd, ['--version'], env)).stdout)
    const version = v ? v.join('.') : null
    const outdated = !!v && older(v, MIN_CLAUDE_VERSION)
    let auth: Record<string, unknown> = {}
    try {
      const r = await run(cmd, ['auth', 'status'], env)
      const parsed = JSON.parse(r.stdout) as unknown
      if (parsed && typeof parsed === 'object') auth = parsed as Record<string, unknown>
    } catch {
      auth = {}
    }
    const provider = typeof auth.apiProvider === 'string' ? auth.apiProvider : 'firstParty'
    const metered = METERED.has(String(auth.authMethod)) || provider !== 'firstParty'
    const loggedIn = auth.loggedIn === true && !metered
    return { installed: true, outdated, loggedIn, plan: loggedIn ? planLabel(auth.subscriptionType) : '', version }
  }

  const login = (): Promise<ClaudeStatus> => {
    if (running) return running.done
    const env = childEnv()
    const cmd = resolveClaude(env)
    if (!cmd) return Promise.reject(new LocalizedError('onboarding.claudeMissing'))
    const child = spawn(cmd, ['auth', 'login', '--claudeai'], env)
    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk: string | Buffer) => {
      const m = /https:\/\/claude\.ai\/oauth\/authorize\S*/.exec(String(chunk).replace(/\u001b\]8;;[^\u0007\u001b]*(\u0007|\u001b\\)?/g, ' '))
      if (!m || m[0] === url) return
      const first = !url
      url = m[0]
      if (first) d.onUrl?.(url)
    })
    const timer = setTimeout(() => child.kill(), LOGIN_TIMEOUT_MS)
    const done = new Promise<ClaudeStatus>((resolve) => {
      let settled = false
      const end = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        running = null
        url = null
        resolve(status())
      }
      child.once('exit', end)
      child.once('error', end)
    })
    running = { child, done }
    return done
  }

  return {
    status,
    login,
    cancel() {
      running?.child.kill()
    },
    loginUrl: () => url,
    submitCode(code) {
      const c = code.trim()
      if (!running || !CODE_RE.test(c)) return false
      running.child.stdin?.write(`${c}\n`)
      return true
    }
  }
}
