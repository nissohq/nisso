import { isAbsolute } from 'node:path'
import { LocalizedError } from '../../shared/i18n/errors'
import type { CliResult, Exec } from '../exec'

/**
 * A machine reached over SSH. `knownHostsFile` is the app's own (`<userData>/homebase/known_hosts`, filled once when
 * the VPS is added), never the user's `~/.ssh/known_hosts`; `keyFile` is the key the user picked.
 */
export interface SshTarget {
  host: string
  user: string
  keyFile: string
  knownHostsFile: string
  port?: number
}

export interface SshTransport {
  /** `timeoutMs`: the ssh process is killed after it (code 124); none by default (a move step may take minutes). */
  run(target: SshTarget, argv: string[], stdin?: string, o?: { timeoutMs?: number }): Promise<CliResult>
  /** rsync `<localDir>/` to `<remoteDir>/` on the target. */
  push(target: SshTarget, localDir: string, remoteDir: string): Promise<void>
  /** rsync `<remoteDir>/` on the target to `<localDir>/`. */
  pull(target: SshTarget, remoteDir: string, localDir: string): Promise<void>
}

const PLAIN = /^[A-Za-z0-9_/.,:=@%+-]+$/

/** One POSIX-shell word: plain words stay, anything else goes in single quotes (`'` as `'\''`). */
export function shellQuote(s: string): string {
  return s !== '' && PLAIN.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

const HOST = /^[A-Za-z0-9][A-Za-z0-9.:_-]*$/
const USER = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/
/** Remote dirs are plain absolute paths: no quoting is needed on the remote side, whatever rsync version runs there. */
const REMOTE_DIR = /^\/[A-Za-z0-9._/-]*$/

function checkTarget(t: SshTarget): void {
  const ok =
    HOST.test(t.host) &&
    USER.test(t.user) &&
    isAbsolute(t.keyFile) &&
    isAbsolute(t.knownHostsFile) &&
    !/["\\\n]/.test(t.knownHostsFile) &&
    (t.port === undefined || (Number.isInteger(t.port) && t.port > 0 && t.port < 65536))
  if (!ok) throw new LocalizedError('homebase.sshTarget')
}

function checkRemoteDir(d: string): void {
  if (!REMOTE_DIR.test(d) || d.split('/').includes('..')) throw new LocalizedError('homebase.sshTarget')
}

function checkLocalDir(d: string): void {
  if (!isAbsolute(d)) throw new LocalizedError('homebase.sshTarget')
}

/** Strict: no password prompt, only a known host key, only our known_hosts and the given key. */
function sshOptions(t: SshTarget): string[] {
  return [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    // ssh splits this option's value on whitespace ("Application Support"): its own parser honours double quotes (I1).
    '-o', `UserKnownHostsFile="${t.knownHostsFile}"`,
    '-o', 'ConnectTimeout=15',
    // A peer that stalls after connecting is dropped within ~10 s.
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=2',
    '-i', t.keyFile,
    ...(t.port ? ['-p', String(t.port)] : [])
  ]
}

const dest = (t: SshTarget) => `${t.user}@${t.host}`
const slash = (d: string) => (d.endsWith('/') ? d : `${d}/`)

export function sshTransport(exec: Exec): SshTransport {
  const rsync = async (t: SshTarget, from: string, to: string) => {
    const r = await exec('rsync', ['-a', '--partial', '-e', ['ssh', ...sshOptions(t)].map(shellQuote).join(' '), from, to])
    if (r.code !== 0) throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: r.stderr.trim().slice(0, 300) })
  }
  return {
    async run(t, argv, stdin, o = {}) {
      checkTarget(t)
      return exec('ssh', [...sshOptions(t), dest(t), '--', ...argv.map(shellQuote)], { stdin, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) })
    },
    async push(t, localDir, remoteDir) {
      checkTarget(t)
      checkLocalDir(localDir)
      checkRemoteDir(remoteDir)
      await rsync(t, slash(localDir), `${dest(t)}:${slash(remoteDir)}`)
    },
    async pull(t, remoteDir, localDir) {
      checkTarget(t)
      checkLocalDir(localDir)
      checkRemoteDir(remoteDir)
      await rsync(t, `${dest(t)}:${slash(remoteDir)}`, slash(localDir))
    }
  }
}
