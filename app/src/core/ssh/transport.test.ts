// @vitest-environment node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decodeError } from '../../shared/i18n/errors'
import type { Exec } from '../exec'
import { forwardArgv, shellQuote, sshShareDir, sshTransport, type SshTarget } from './transport'

const TARGET: SshTarget = { host: 'nisso-vps.tail1234.ts.net', user: 'hermesapp', keyFile: '/tmp/k/id_ed25519', knownHostsFile: '/tmp/ud/homebase/known_hosts', port: 2222 }

function recorder() {
  const calls: { file: string; args: string[]; stdin?: string }[] = []
  const exec: Exec = async (file, args, o) => {
    calls.push({ file, args, stdin: o?.stdin })
    return { code: 0, stdout: 'out', stderr: '' }
  }
  return { calls, exec }
}

/** What a POSIX shell makes of a command line (the remote side of ssh). */
function shellSplit(cmd: string): string[] {
  const out = execFileSync('/bin/sh', ['-c', 'eval "set -- $1"; for a in "$@"; do printf "%s\\0" "$a"; done', 'sh', cmd])
  return out.toString('utf8').split('\0').slice(0, -1)
}

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile="/tmp/ud/homebase/known_hosts"', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-i', '/tmp/k/id_ed25519', '-p', '2222']

describe('sshTransport', () => {
  it('ssh argv is strict and quoted', async () => {
    const { calls, exec } = recorder()
    const argv = ['/home/hermesapp/bin/hermesapp-brain', 'move', 'pending', `{"name":"it's a space","x":"$(rm -rf /)"}`, 'a b', '']
    const r = await sshTransport(exec).run(TARGET, argv, 'in')
    expect(r).toEqual({ code: 0, stdout: 'out', stderr: '' })
    expect(calls).toHaveLength(1)
    const { file, args, stdin } = calls[0]
    expect(file).toBe('ssh')
    expect(stdin).toBe('in')
    expect(args.slice(0, SSH_OPTS.length)).toEqual(SSH_OPTS)
    expect(args.slice(SSH_OPTS.length, SSH_OPTS.length + 2)).toEqual(['hermesapp@nisso-vps.tail1234.ts.net', '--'])
    // The remote shell gets back exactly the argv (a space, a quote, a substitution and an empty string survive).
    expect(shellSplit(args.slice(SSH_OPTS.length + 2).join(' '))).toEqual(argv)
  })

  it('shared: the commands to one target use one connection; another key gets its own; the port tunnel never shares', async () => {
    const { calls, exec } = recorder()
    const ssh = sshTransport(exec, { share: '/tmp/s' })
    await ssh.run(TARGET, ['true'])
    await ssh.push(TARGET, '/tmp/a', '/home/hermesapp/x')
    await ssh.run({ ...TARGET, keyFile: '/tmp/k/other' }, ['true'])
    const path = (c: { args: string[] }) => /ControlPath=(\S+)/.exec(c.args.join(' '))?.[1]
    expect(path(calls[0])).toMatch(/^\/tmp\/s\/[0-9a-f]{16}$/)
    expect(path(calls[1])).toBe(path(calls[0]))
    expect(path(calls[2])).not.toBe(path(calls[0]))
    expect(calls[0].args).toEqual(expect.arrayContaining(SSH_OPTS))
    expect(forwardArgv(TARGET, []).join(' ')).not.toContain('ControlPath')
  })

  it('a connection that never came about is made again; a command that ran, a timeout or a caller with a deadline is not', async () => {
    const answers = (...stderr: string[]) => {
      let n = 0
      const exec: Exec = async () => {
        const e = stderr[Math.min(n++, stderr.length - 1)]
        return { code: e ? 255 : 0, stdout: '', stderr: e }
      }
      return { ssh: sshTransport(exec, { again: [1, 1] }), count: () => n }
    }
    const refused = 'ssh: connect to host 203.0.113.7 port 22: Connection refused'
    const back = answers(refused, refused, '')
    expect((await back.ssh.run(TARGET, ['true'])).code).toBe(0)
    expect(back.count()).toBe(3)
    const gone = answers(refused)
    expect((await gone.ssh.run(TARGET, ['true'])).code).toBe(255)
    expect(gone.count()).toBe(3)
    for (const e of ['ssh: connect to host 203.0.113.7 port 22: Operation timed out', 'Connection closed by 203.0.113.7', 'curl: (7) Connection refused']) {
      const a = answers(e)
      await a.ssh.run(TARGET, ['true'])
      expect(a.count()).toBe(1)
    }
    const quick = answers(refused)
    await quick.ssh.run(TARGET, ['true'], undefined, { timeoutMs: 5 })
    expect(quick.count()).toBe(1)
    const push = answers(refused, '')
    await push.ssh.push(TARGET, '/tmp/a', '/home/x')
    expect(push.count()).toBe(2)
  })

  it('the shared folder is ours alone; one that others can open is not used', () => {
    const base = fs.mkdtempSync(join(os.tmpdir(), 'share-'))
    const mine = join(base, 'a')
    expect([sshShareDir(mine), sshShareDir(mine)]).toEqual([mine, mine])
    expect(fs.statSync(mine).mode & 0o777).toBe(0o700)
    fs.symlinkSync(mine, join(base, 'link'))
    fs.mkdirSync(join(base, 'open'))
    fs.chmodSync(join(base, 'open'), 0o755)
    for (const n of ['link', 'open']) {
      const other = sshShareDir(join(base, n))
      expect(other).not.toBe(join(base, n))
      fs.rmdirSync(other)
    }
    fs.rmSync(base, { recursive: true })
  })

  it('I1: a known_hosts path with a space (Application Support) stays one value, for ssh and for rsync -e', async () => {
    const { calls, exec } = recorder()
    const t = { ...TARGET, knownHostsFile: '/Users/x/Library/Application Support/nisso/homebase/known_hosts' }
    await sshTransport(exec).run(t, ['true'])
    expect(calls[0].args).toContain('UserKnownHostsFile="/Users/x/Library/Application Support/nisso/homebase/known_hosts"')
    await sshTransport(exec).push(t, '/tmp/a b/dir', '/home/hermesapp/brain/engine/move/x')
    const e = calls[1].args[calls[1].args.indexOf('-e') + 1]
    // rsync splits -e like a shell (single and double quotes); the option arrives as one word, quotes for ssh intact.
    expect(shellSplit(e)).toContain('UserKnownHostsFile="/Users/x/Library/Application Support/nisso/homebase/known_hosts"')
    await expect(sshTransport(exec).run({ ...t, knownHostsFile: '/tmp/a"b' }, ['true'])).rejects.toThrow(/homebase\.sshTarget/)
  })

  it('run passes a timeout to the ssh process when asked', async () => {
    const seen: (number | undefined)[] = []
    const exec: Exec = async (_f, _a, o) => (seen.push(o?.timeoutMs), { code: 0, stdout: '', stderr: '' })
    await sshTransport(exec).run(TARGET, ['true'], undefined, { timeoutMs: 4000 })
    await sshTransport(exec).run(TARGET, ['true'])
    expect(seen).toEqual([4000, undefined])
  })

  it('shellQuote leaves plain words alone and quotes everything else', () => {
    expect(shellQuote('move')).toBe('move')
    expect(shellQuote('/a/b-c_d.e')).toBe('/a/b-c_d.e')
    expect(shellQuote("it's")).toBe(`'it'\\''s'`)
    expect(shellQuote('')).toBe("''")
  })

  it('rsync uses the same ssh options', async () => {
    const { calls, exec } = recorder()
    const t = sshTransport(exec)
    await t.push(TARGET, '/tmp/ud/engine/move/m 1', '/home/hermesapp/brain/engine/move/m-1')
    await t.pull(TARGET, '/home/hermesapp/brain/engine/move/m-1', '/tmp/local dir')
    const [push, pull] = calls
    expect(push.file).toBe('rsync')
    expect(push.args.slice(0, 3)).toEqual(['-a', '--partial', '-e'])
    expect(shellSplit(push.args[3])).toEqual(['ssh', ...SSH_OPTS])
    expect(push.args.slice(4)).toEqual(['/tmp/ud/engine/move/m 1/', 'hermesapp@nisso-vps.tail1234.ts.net:/home/hermesapp/brain/engine/move/m-1/'])
    expect(shellSplit(pull.args[3])).toEqual(['ssh', ...SSH_OPTS])
    expect(pull.args.slice(4)).toEqual(['hermesapp@nisso-vps.tail1234.ts.net:/home/hermesapp/brain/engine/move/m-1/', '/tmp/local dir/'])
  })

  it('refuses a target or a remote path that could become an option or a shell word', async () => {
    const { calls, exec } = recorder()
    const t = sshTransport(exec)
    const code = async (p: Promise<unknown>) => p.then(() => null, (e) => decodeError(e)?.code)
    expect(await code(t.run({ ...TARGET, host: '-oProxyCommand=x' }, ['x']))).toBe('homebase.sshTarget')
    expect(await code(t.run({ ...TARGET, user: 'a b' }, ['x']))).toBe('homebase.sshTarget')
    expect(await code(t.run({ ...TARGET, keyFile: 'relative/key' }, ['x']))).toBe('homebase.sshTarget')
    expect(await code(t.run({ ...TARGET, port: 0 }, ['x']))).toBe('homebase.sshTarget')
    expect(await code(t.push(TARGET, '/a', '/x/../etc'))).toBe('homebase.sshTarget')
    expect(await code(t.push(TARGET, '/a', '/x y'))).toBe('homebase.sshTarget')
    expect(await code(t.push(TARGET, '/a', 'relative'))).toBe('homebase.sshTarget')
    expect(calls).toEqual([])
  })
})
