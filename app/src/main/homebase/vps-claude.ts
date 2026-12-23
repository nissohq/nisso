import { spawn as nodeSpawn } from 'node:child_process'
import { commandArgv, type SshTarget, type SshTransport } from '../../core/ssh/transport'
import { CLAUDE_INSTALL, CLAUDE_INSTALL_MS } from '../../core/vps/claude-install'
import { VPS_PATHS, VPS_USER } from '../../core/vps/units'
import { LocalizedError } from '../../shared/i18n/errors'
import type { ClaudeStatus } from '../../shared/onboarding'
import { createClaudeLogin, type Env, type LoginChild } from '../onboarding/claude-login'

/**
 * The Claude subscription on the VPS. Every machine has a sign-in of its own, and the server has no screen: the official
 * `claude` runs there over the app's SSH, its page opens in this Mac's browser, and the code that page shows goes back
 * to it. The sign-in stays on the VPS; this Mac keeps nothing of it.
 */
const HOME = `/home/${VPS_USER}`
const BIN = `${HOME}/.local/bin`
const CLAUDE = `${BIN}/claude`
/**
 * The engine looks for `claude` when it starts, and later only on its PATH: with this name a sign-in counts at once,
 * without a restart that would break off what the bots are doing. One that is there already stays.
 */
const ON_PATH = '/usr/local/bin/claude'
const RUN_MS = 45_000
const LOGIN_S = 600

export interface VpsClaude {
  status(): Promise<ClaudeStatus>
  /** Installs `claude` when it is missing or too old, then signs in; resolves when the sign-in ends. */
  login(): Promise<ClaudeStatus>
  cancel(): void
  code(code: string): boolean
  /** Opens the running sign-in's page again; false when there is none. */
  open(): boolean
}

export interface VpsClaudeDeps {
  ssh: SshTransport
  target: () => SshTarget
  openExternal: (url: string) => Promise<unknown>
  spawn?: (argv: string[]) => LoginChild
}

export function vpsClaude(d: VpsClaudeDeps): VpsClaude {
  const spawn = d.spawn ?? ((argv) => nodeSpawn('ssh', argv, { stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as LoginChild)
  const asRoot = (t: SshTarget, argv: string[]): string[] => (t.user === 'root' ? argv : ['sudo', '-n', ...argv])
  const asUser = (t: SshTarget, argv: string[], env: Env = {}): string[] => asRoot(t, [
    'runuser', '-u', VPS_USER, '--', 'env', `HOME=${HOME}`,
    ...Object.entries(env).flatMap(([k, v]) => (k === 'HOME' || k === 'PATH' || v === undefined ? [] : [`${k}=${v}`])),
    ...argv
  ])
  const ask = async (t: SshTarget, argv: string[], timeoutMs: number) => {
    const r = await d.ssh.run(t, argv, undefined, { timeoutMs })
    // 255: ssh itself failed; 124: it took too long. Neither says anything about Claude.
    if (r.code === 255 || r.code === 124) throw new LocalizedError('homebase.edge.vpsDown')
    return r
  }
  const remote = (argv: string[], timeoutMs: number, env?: Env) => {
    const t = d.target()
    return ask(t, asUser(t, argv, env), timeoutMs)
  }
  let cancelled = false
  const claude = createClaudeLogin({
    configDir: VPS_PATHS.claudeConfig,
    home: HOME,
    env: { PATH: BIN },
    exists: (p) => p === CLAUDE,
    run: async (cmd, args, env) => {
      const r = await remote([cmd, ...args], RUN_MS, env)
      return { code: r.code, stdout: r.stdout }
    },
    spawn: (cmd, args, env) => {
      const t = d.target()
      // `timeout`: a dropped connection does not leave the sign-in waiting on the server for ever.
      return spawn(commandArgv(t, asUser(t, ['timeout', String(LOGIN_S), cmd, ...args], env)))
    },
    onUrl: (url) => void d.openExternal(url).catch(() => undefined)
  })
  const status = async (): Promise<ClaudeStatus> => {
    const there = await remote(['test', '-x', CLAUDE], RUN_MS)
    return there.code === 0 ? claude.status() : { installed: false, outdated: false, loggedIn: false, plan: '', version: null }
  }
  let running: Promise<ClaudeStatus> | null = null
  const login = async (): Promise<ClaudeStatus> => {
    let s = await status()
    if (!s.installed || s.outdated) {
      const r = await remote(['bash', '-c', CLAUDE_INSTALL], CLAUDE_INSTALL_MS)
      if (r.code !== 0) throw new LocalizedError('homebase.vpsClaudeInstall')
      s = await status()
    }
    const t = d.target()
    const linked = await ask(t, asRoot(t, ['sh', '-c', `test -x ${ON_PATH} || ln -sfn ${CLAUDE} ${ON_PATH}`]), RUN_MS)
    if (linked.code !== 0) throw new LocalizedError('homebase.vpsClaudeInstall')
    return s.loggedIn || cancelled ? s : claude.login()
  }
  return {
    status,
    login: () => {
      if (running) return running
      cancelled = false
      return (running = login().finally(() => (running = null)))
    },
    cancel() {
      cancelled = true
      claude.cancel()
    },
    code: (c) => claude.submitCode(c),
    open() {
      const url = claude.loginUrl()
      if (url) void d.openExternal(url).catch(() => undefined)
      return !!url
    }
  }
}
