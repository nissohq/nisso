import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { isAbsolute, join } from 'node:path'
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
function strictOptions(t: SshTarget): string[] {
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

/** The argv of `ssh` for a connection that only carries ports (`-L`/`-R` among `args`), with the same strictness. */
export function forwardArgv(t: SshTarget, args: string[]): string[] {
  checkTarget(t)
  return ['-N', '-T', ...strictOptions(t), '-o', 'ExitOnForwardFailure=yes', ...args, dest(t)]
}

/** The argv of `ssh` for one command whose input and output the caller holds (a sign-in that waits for a code). */
export function commandArgv(t: SshTarget, argv: string[]): string[] {
  checkTarget(t)
  return ['-T', ...strictOptions(t), dest(t), '--', ...argv.map(shellQuote)]
}

/**
 * The folder for connections that are used again: short (a socket's path has room for about 100 characters), 0700 and ours,
 * the same at every start, so nothing piles up in /tmp. A connection left over ends by itself within SHARE_SECONDS.
 */
export function sshShareDir(dir = `/tmp/nisso-ssh-${process.getuid?.() ?? 0}`): string {
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch {
    /* there already: checked below */
  }
  const s = fs.lstatSync(dir)
  // Somebody else's, or a link: a folder of our own instead.
  return s.isDirectory() && s.uid === process.getuid?.() && (s.mode & 0o077) === 0 ? dir : fs.mkdtempSync('/tmp/nisso-ssh-')
}
const SHARE_SECONDS = 60
/** Waits between tries when the network is away for a moment (Wi-Fi changing over, a firewall's limit). */
export const SSH_AGAIN_MS = [1_000, 3_000, 6_000, 12_000]
const NOT_CONNECTED = /ssh: connect to host \S+ port \d+: (?:Connection refused|No route to host|Network is unreachable|Undefined error)/

/**
 * `share`: the commands to one target go over one connection. The server's firewall refuses an address that connects more
 * than six times in half a minute, and the memory's switch alone makes dozens of calls. The name holds everything the
 * connection was checked with, so another key or another known_hosts never rides on it.
 */
export function sshTransport(exec: Exec, o: { share?: string; again?: number[] } = {}): SshTransport {
  const share = o.share
  /** A connection that never came about is made again: nothing ran on the other side. Not after a timeout, that took long enough. */
  const connected = async (f: () => Promise<CliResult>): Promise<CliResult> => {
    let r = await f()
    for (const ms of o.again ?? []) {
      if (r.code === 0 || !NOT_CONNECTED.test(r.stderr)) return r
      await new Promise((done) => setTimeout(done, ms))
      r = await f()
    }
    return r
  }
  const sshOptions = (t: SshTarget): string[] => {
    const strict = strictOptions(t)
    if (!share) return strict
    const name = createHash('sha256').update(JSON.stringify([dest(t), strict])).digest('hex').slice(0, 16)
    return ['-o', 'ControlMaster=auto', '-o', `ControlPersist=${SHARE_SECONDS}`, '-o', `ControlPath=${join(share, name)}`, ...strict]
  }
  const rsync = async (t: SshTarget, from: string, to: string) => {
    const r = await connected(() => exec('rsync', ['-a', '--partial', '-e', ['ssh', ...sshOptions(t)].map(shellQuote).join(' '), from, to]))
    if (r.code !== 0) throw new LocalizedError('homebase.remoteFailed', { code: r.code, reason: r.stderr.trim().slice(0, 300) })
  }
  return {
    async run(t, argv, stdin, x = {}) {
      checkTarget(t)
      const once = (): Promise<CliResult> => exec('ssh', [...sshOptions(t), dest(t), '--', ...argv.map(shellQuote)], { stdin, ...(x.timeoutMs ? { timeoutMs: x.timeoutMs } : {}) })
      // A caller with a deadline wants to know now.
      return x.timeoutMs ? once() : connected(once)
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
