import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'

type Run = (cmd: string, args: string[]) => string

const run: Run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })

/** The macOS account's full name (`id -F`, then dscl RealName); falls back to the login name. */
export function accountName(username: string = userInfo().username, exec: Run = run, platform: string = process.platform): string {
  if (platform === 'darwin') {
    try {
      const n = exec('id', ['-F']).trim()
      if (n) return n
    } catch {
      /* try dscl */
    }
    try {
      const out = exec('dscl', ['.', '-read', `/Users/${username}`, 'RealName'])
      const n = out.replace(/^RealName:/, '').trim()
      if (n) return n
    } catch {
      /* fall back to the login name */
    }
  }
  return username
}

let cached: string | null = null
export const userName = (): string => (cached ??= accountName())

/** The default Your name: Hungarian names put the given name last, others first. Empty gives the login name. */
export function defaultOwnerName(fullName: string, osLocale: string, login: string = userInfo().username): string {
  const words = String(fullName ?? '').trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return login
  const hu = String(osLocale ?? '').toLowerCase().startsWith('hu')
  return (hu ? words[words.length - 1] : words[0]).slice(0, 60)
}
