import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { CLAUDE_INSTALL, CLAUDE_INSTALL_MS } from '../core/vps/claude-install'
import { createClaudeLogin, type ClaudeLogin } from '../main/onboarding/claude-login'
import { LocalizedError } from '../shared/i18n/errors'
import type { ClaudeStatus } from '../shared/onboarding'

const install = (): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile('/bin/bash', ['-c', CLAUDE_INSTALL], { timeout: CLAUDE_INSTALL_MS, maxBuffer: 16 * 1024 * 1024 }, (e) => (e ? reject(new LocalizedError('homebase.vpsClaudeInstall')) : resolve()))
  })

/**
 * The Claude subscription as this server's own page signs in to it: a `claude` that is missing or too old is installed by
 * the same press, so the page is never told that something has to be installed first.
 */
export function serverClaude(configDir: string, d: { claude?: ClaudeLogin; install?: () => Promise<void> } = {}): ClaudeLogin {
  const claude = d.claude ?? createClaudeLogin({ configDir, home: homedir() })
  const usable = (s: ClaudeStatus): boolean => s.installed && !s.outdated
  let running: Promise<ClaudeStatus> | null = null
  let cancelled = false
  const login = async (): Promise<ClaudeStatus> => {
    let s = await claude.status()
    if (!usable(s)) {
      await (d.install ?? install)()
      s = await claude.status()
      if (!usable(s)) throw new LocalizedError('homebase.vpsClaudeInstall')
    }
    return s.loggedIn || cancelled ? s : claude.login()
  }
  return {
    ...claude,
    status: async () => {
      const s = await claude.status()
      return usable(s) ? s : { installed: true, outdated: false, loggedIn: false, plan: '', version: s.version }
    },
    login: () => {
      if (running) return running
      cancelled = false
      return (running = login().finally(() => (running = null)))
    },
    cancel: () => {
      cancelled = true
      claude.cancel()
    }
  }
}
