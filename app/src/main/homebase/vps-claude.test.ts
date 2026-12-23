// @vitest-environment node
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import type { SshTarget, SshTransport } from '../../core/ssh/transport'
import { vpsClaude } from './vps-claude'

const T: SshTarget = { host: '203.0.113.7', user: 'root', keyFile: '/k', knownHostsFile: '/h' }

function setup(o: { installed?: boolean; installFails?: boolean; code?: number; user?: string } = {}) {
  const s = { installed: o.installed ?? true, loggedIn: false }
  const ran: string[] = []
  const run = vi.fn(async (_t: SshTarget, argv: string[]) => {
    const line = argv.join(' ')
    ran.push(line)
    const out = (code: number, stdout = '') => ({ code, stdout, stderr: '' })
    if (o.code) return out(o.code)
    if (line.includes(' test -x ')) return out(s.installed ? 0 : 1)
    if (line.includes('install.sh')) return o.installFails ? out(1) : ((s.installed = true), out(0))
    if (line.includes('ln -sfn')) return out(0)
    if (line.endsWith('--version')) return out(0, '2.1.357 (Claude Code)')
    return out(s.loggedIn ? 0 : 1, JSON.stringify({ loggedIn: s.loggedIn, authMethod: s.loggedIn ? 'claude.ai' : 'none', apiProvider: 'firstParty', subscriptionType: 'max' }))
  })
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(() => void child.emit('exit', 1)) })
  const spawn = vi.fn((_argv: string[]) => child)
  const openExternal = vi.fn(async () => undefined)
  const c = vpsClaude({ ssh: { run } as unknown as SshTransport, target: () => ({ ...T, user: o.user ?? 'root' }), openExternal, spawn })
  return { c, s, ran, child, spawn, openExternal }
}

it('signs in on the VPS: its page opens here, the code goes back over the same connection', async () => {
  const m = setup()
  const done = m.c.login()
  await vi.waitFor(() => expect(m.spawn).toHaveBeenCalled())
  const argv = m.spawn.mock.calls[0][0].join(' ')
  expect(argv).toContain('root@203.0.113.7 -- runuser -u hermesapp -- env HOME=/home/hermesapp CLAUDE_CONFIG_DIR=/home/hermesapp/brain/engine/claude-config timeout 600 /home/hermesapp/.local/bin/claude auth login --claudeai')
  expect(m.c.open()).toBe(false)
  m.child.stdout.write('visit:\nhttps://claude.ai/oauth/authorize?x=1\n')
  await vi.waitFor(() => expect(m.openExternal).toHaveBeenCalledWith('https://claude.ai/oauth/authorize?x=1'))
  expect(m.c.open()).toBe(true)
  expect(m.openExternal).toHaveBeenCalledTimes(2)
  expect(m.c.code('bad code; rm')).toBe(false)
  expect(m.c.code('abcdefgh1234#state')).toBe(true)
  expect(String(m.child.stdin.read())).toBe('abcdefgh1234#state\n')
  m.s.loggedIn = true
  m.child.emit('exit', 0)
  expect(await done).toMatchObject({ loggedIn: true, plan: 'Claude Max' })
  expect(m.ran.some((l) => l.includes('install.sh'))).toBe(false)
})

it('installs Claude first when the VPS has none; status alone installs nothing', async () => {
  const m = setup({ installed: false, user: 'admin' })
  expect(await m.c.status()).toMatchObject({ installed: false, loggedIn: false })
  expect(m.ran.some((l) => l.includes('install.sh'))).toBe(false)
  void m.c.login()
  await vi.waitFor(() => expect(m.spawn).toHaveBeenCalled())
  expect(m.ran.find((l) => l.includes('install.sh'))).toMatch(/^sudo -n runuser -u hermesapp -- /)
  // Where the running engine finds it.
  expect(m.ran).toContain('sudo -n sh -c test -x /usr/local/bin/claude || ln -sfn /home/hermesapp/.local/bin/claude /usr/local/bin/claude')
  m.c.cancel()
  expect(m.child.kill).toHaveBeenCalled()
})

it('says what is the matter: an install that failed, a VPS that does not answer', async () => {
  await expect(setup({ installed: false, installFails: true }).c.login()).rejects.toThrow('homebase.vpsClaudeInstall')
  await expect(setup({ code: 255 }).c.status()).rejects.toThrow('homebase.edge.vpsDown')
})
