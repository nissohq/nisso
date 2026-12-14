// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createClaudeLogin, type LoginChild, type RunResult } from './claude-login'

const CLAUDE = '/Users/u/.local/bin/claude'

function deps(o: { exists?: string[]; status?: Record<string, unknown>; version?: string } = {}) {
  const runs: { cmd: string; args: string[]; env: Record<string, string | undefined> }[] = []
  const spawned: (LoginChild & { stdout: PassThrough; stdin: PassThrough; args: string[]; env: Record<string, string | undefined>; finish(code: number): void; killed: boolean })[] = []
  let status = o.status ?? { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }
  const exists = new Set(o.exists ?? [CLAUDE])
  const d = {
    configDir: '/eng/claude-config',
    home: '/Users/u',
    pathEnv: '/usr/bin:/bin',
    env: { PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'sk-x', CLAUDE_CODE_OAUTH_TOKEN: 't', HOME: '/Users/u' } as Record<string, string | undefined>,
    exists: (p: string) => exists.has(p),
    run: async (cmd: string, args: string[], env: Record<string, string | undefined>): Promise<RunResult> => {
      runs.push({ cmd, args, env })
      if (args[0] === '--version') return { code: 0, stdout: `${o.version ?? '2.1.346'} (Claude Code)\n` }
      return { code: 0, stdout: JSON.stringify(status) }
    },
    spawn: (cmd: string, args: string[], env: Record<string, string | undefined>): LoginChild => {
      const c = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stdin: new PassThrough(),
        args,
        env,
        killed: false,
        kill() {
          c.killed = true
          c.emit('exit', null)
        },
        finish(code: number) {
          c.emit('exit', code)
        }
      })
      spawned.push(c)
      return c
    }
  }
  return { d, runs, spawned, setStatus: (s: Record<string, unknown>) => (status = s) }
}

describe('claude login (built-in engine, its own CLAUDE_CONFIG_DIR)', () => {
  it('no claude anywhere: not installed, nothing run', async () => {
    const t = deps({ exists: [] })
    expect(await createClaudeLogin(t.d).status()).toMatchObject({ installed: false, loggedIn: false })
    expect(t.runs).toEqual([])
  })

  it('finds claude in ~/.local/bin and runs auth status with the engine config dir, no inherited auth', async () => {
    const t = deps({ status: { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' } })
    const s = await createClaudeLogin(t.d).status()
    expect(s).toEqual({ installed: true, outdated: false, loggedIn: true, plan: 'Claude Max', version: '2.1.346' })
    const st = t.runs.find((r) => r.args[0] === 'auth')!
    expect(st.cmd).toBe(CLAUDE)
    expect(st.args).toEqual(['auth', 'status'])
    expect(st.env.CLAUDE_CONFIG_DIR).toBe('/eng/claude-config')
    expect(st.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(st.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
  })

  it('an API-key (metered) login is not a subscription login', async () => {
    const t = deps({ status: { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' } })
    expect((await createClaudeLogin(t.d).status()).loggedIn).toBe(false)
  })

  it('a claude older than 2.1.280 is outdated', async () => {
    const t = deps({ version: '2.1.100' })
    expect(await createClaudeLogin(t.d).status()).toMatchObject({ installed: true, outdated: true })
  })

  it('login runs `claude auth login --claudeai`, keeps the URL it prints, and ends logged in after exit 0', async () => {
    const t = deps()
    const c = createClaudeLogin(t.d)
    const p = c.login()
    await new Promise((r) => setImmediate(r))
    const child = t.spawned[0]
    expect(child.args).toEqual(['auth', 'login', '--claudeai'])
    expect(child.env.CLAUDE_CONFIG_DIR).toBe('/eng/claude-config')
    child.stdout.write('Opening browser to sign in…\nIf the browser didn\'t open, visit:\nhttps://claude.ai/oauth/authorize?code=true&x=1\n')
    await new Promise((r) => setImmediate(r))
    expect(c.loginUrl()).toBe('https://claude.ai/oauth/authorize?code=true&x=1')
    t.setStatus({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' })
    child.finish(0)
    expect(await p).toMatchObject({ loggedIn: true, plan: 'Claude Pro' })
    expect(c.loginUrl()).toBeNull()
  })

  it('a second login while one runs joins it; cancel kills the child and the status stays logged out', async () => {
    const t = deps()
    const c = createClaudeLogin(t.d)
    const a = c.login()
    const b = c.login()
    await new Promise((r) => setImmediate(r))
    expect(t.spawned).toHaveLength(1)
    c.cancel()
    expect(t.spawned[0].killed).toBe(true)
    expect((await a).loggedIn).toBe(false)
    expect((await b).loggedIn).toBe(false)
  })

  it('the code the browser shows goes to the running login (one line on its stdin); junk is refused', async () => {
    const t = deps()
    const c = createClaudeLogin(t.d)
    expect(c.submitCode('abc123def456#state789')).toBe(false)
    void c.login()
    await new Promise((r) => setImmediate(r))
    let got = ''
    t.spawned[0].stdin.on('data', (b: Buffer) => (got += b.toString()))
    expect(c.submitCode('bad code\nrm -rf')).toBe(false)
    expect(c.submitCode('  abc123def456#state789 ')).toBe(true)
    await new Promise((r) => setImmediate(r))
    expect(got).toBe('abc123def456#state789\n')
  })

  it('login without claude throws claudeMissing', async () => {
    const t = deps({ exists: [] })
    await expect(createClaudeLogin(t.d).login()).rejects.toThrow()
  })
})
