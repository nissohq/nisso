// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLoopbackTailscale, createTailscale, execFileExec, mobileDevPort, type Exec } from './tailscale'
import { APP_PORTS, APP_NAMES } from '../../shared/coexist'

const running = JSON.stringify({
  BackendState: 'Running',
  Self: { UserID: 7, DNSName: 'mac.tail.ts.net.' },
  User: { '7': { LoginName: 'g@x' } }
})

function fake(stdout: string) {
  const calls: string[][] = []
  const exec: Exec = async (_f, args) => { calls.push(args); return { stdout } }
  return { exec, calls }
}

describe('tailscale', () => {
  it('status reads login and DNS name from status --json', async () => {
    const { exec, calls } = fake(running)
    expect(await createTailscale(exec, 'ts').status()).toEqual({
      installed: true, running: true, loginName: 'g@x', dnsName: 'mac.tail.ts.net'
    })
    expect(calls[0]).toEqual(['status', '--json'])
  })

  it('stopped backend -> running false', async () => {
    const { exec } = fake(JSON.stringify({ BackendState: 'Stopped', Self: { UserID: 7, DNSName: 'mac.tail.ts.net.' }, User: { '7': { LoginName: 'g@x' } } }))
    expect((await createTailscale(exec, 'ts').status()).running).toBe(false)
  })

  it('missing binary -> installed false', async () => {
    const exec: Exec = async () => { throw Object.assign(new Error('spawn ts ENOENT'), { code: 'ENOENT' }) }
    expect(await createTailscale(exec, 'ts').status()).toEqual({
      installed: false, running: false, loginName: null, dnsName: null
    })
  })

  it('unparseable output -> installed but not running', async () => {
    const { exec } = fake('not json')
    expect(await createTailscale(exec, 'ts').status()).toEqual({
      installed: true, running: false, loginName: null, dnsName: null
    })
  })

  it('publish runs serve with the fixed https port', async () => {
    const calls: string[][] = []
    const exec: Exec = async (_f, args) => { calls.push(args); return { stdout: args[0] === 'status' ? running : '' } }
    const url = await createTailscale(exec, 'ts').publish(APP_PORTS.mobile)
    expect(calls).toContainEqual(['serve', '--bg', `--https=${APP_PORTS.tailscaleHttps}`, `http://127.0.0.1:${APP_PORTS.mobile}`])
    expect(url).toBe(`https://mac.tail.ts.net:${APP_PORTS.tailscaleHttps}/`)
  })

  it('serves on another https port when given one, and turns off only that one', async () => {
    const calls: string[][] = []
    const port = APP_PORTS.sharingHttps
    const web = { [`mac.tail.ts.net:${APP_PORTS.tailscaleHttps}`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:1' } } }, [`mac.tail.ts.net:${port}`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:2' } } } }
    const exec: Exec = async (_f, args) => {
      calls.push(args)
      return { stdout: args[1] === 'status' ? JSON.stringify({ Web: web }) : args[0] === 'status' ? running : '' }
    }
    const ts = createTailscale(exec, 'ts', undefined, port)
    expect(await ts.publish(2)).toBe(`https://mac.tail.ts.net:${port}/`)
    await ts.unpublish(2)
    await ts.unpublish(1)
    expect(calls.filter((c) => c[0] === 'serve' && c[1] !== 'status')).toEqual([['serve', '--bg', `--https=${port}`, 'http://127.0.0.1:2'], ['serve', `--https=${port}`, 'off']])
  })

  it('publish failure is rethrown with Hungarian copy', async () => {
    const exec: Exec = async (_f, args) => {
      if (args[0] === 'status') return { stdout: running }
      throw Object.assign(new Error('x'), { stderr: 'serve denied\nmore' })
    }
    await expect(createTailscale(exec, 'ts').publish(APP_PORTS.mobile)).rejects.toThrow('⟦mobile.serveFailed⟧{"reason":"serve denied"}')
  })

  /** Exec where `serve status --json` reports `web`; every other call answers `running`. */
  function withServe(web: Record<string, unknown>) {
    const calls: string[][] = []
    const exec: Exec = async (_f, args) => {
      calls.push(args)
      if (args[0] === 'serve' && args[1] === 'status') return { stdout: JSON.stringify({ Web: web }) }
      return { stdout: args[0] === 'status' ? running : '' }
    }
    return { exec, calls }
  }
  const served = (proxy: string) => ({ [`mac.tail.ts.net:${APP_PORTS.tailscaleHttps}`]: { Handlers: { '/': { Proxy: proxy } } } })

  it('publish refuses a port another service already serves, and leaves it alone', async () => {
    const { exec, calls } = withServe(served('http://127.0.0.1:9119'))
    await expect(createTailscale(exec, 'ts').publish(APP_PORTS.mobile)).rejects.toThrow(
      `⟦mobile.portTaken⟧{"port":${APP_PORTS.tailscaleHttps},"taken":"http://127.0.0.1:9119"}`
    )
    expect(calls.some((c) => c.includes('--bg'))).toBe(false)
  })

  it('publish ignores other ports and re-publishes its own stale entry', async () => {
    const other = { 'mac.tail.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9119' } } } }
    const a = withServe(other)
    await expect(createTailscale(a.exec, 'ts').publish(APP_PORTS.mobile)).resolves.toBe(`https://mac.tail.ts.net:${APP_PORTS.tailscaleHttps}/`)
    const b = withServe(served(`http://127.0.0.1:${APP_PORTS.mobile}`))
    await expect(createTailscale(b.exec, 'ts').publish(APP_PORTS.mobile)).resolves.toBe(`https://mac.tail.ts.net:${APP_PORTS.tailscaleHttps}/`)
  })

  it('unpublish turns its own port off', async () => {
    const { exec, calls } = withServe(served(`http://127.0.0.1:${APP_PORTS.mobile}`))
    await createTailscale(exec, 'ts').unpublish(APP_PORTS.mobile)
    expect(calls).toContainEqual(['serve', `--https=${APP_PORTS.tailscaleHttps}`, 'off'])
  })

  it('unpublish leaves a port that now serves something else, or nothing', async () => {
    for (const web of [served('http://127.0.0.1:9119'), {}]) {
      const { exec, calls } = withServe(web)
      await createTailscale(exec, 'ts').unpublish(APP_PORTS.mobile)
      expect(calls.some((c) => c.includes('off'))).toBe(false)
    }
  })

  it('unpublish still turns the port off when the serve config cannot be read', async () => {
    const { exec, calls } = fake('')
    await createTailscale(exec, 'ts').unpublish(APP_PORTS.mobile)
    expect(calls).toContainEqual(['serve', `--https=${APP_PORTS.tailscaleHttps}`, 'off'])
  })

  it.each(['', 'not json', null])('the phone goes on without knowing what is served: %j', async (out) => {
    const calls: string[][] = []
    const exec: Exec = async (_f, args) => {
      calls.push(args)
      if (args[0] === 'status') return { stdout: running }
      if (args[1] === 'status' && out === null) throw Object.assign(new Error('x'), { killed: true })
      return { stdout: out ?? '' }
    }
    const ts = createTailscale(exec, 'ts')
    expect(await ts.publish(1)).toContain('https://mac.')
    await ts.unpublish(1)
    expect(calls.filter((c) => c[0] === 'serve' && c[1] !== 'status')).toEqual([
      ['serve', '--bg', `--https=${APP_PORTS.tailscaleHttps}`, 'http://127.0.0.1:1'], ['serve', `--https=${APP_PORTS.tailscaleHttps}`, 'off']
    ])
  })

  it.each(['', 'not json', null])('for sharing nothing is changed while the serve config cannot be read: %j', async (out) => {
    const calls: string[][] = []
    const exec: Exec = async (_f, args) => {
      calls.push(args)
      if (args[0] === 'status') return { stdout: running }
      if (args[1] === 'status' && out === null) throw new Error('x')
      return { stdout: out ?? '' }
    }
    const ts = createTailscale(exec, 'ts', undefined, undefined, true)
    await expect(ts.publish(1)).rejects.toThrow('mobile.serveFailed')
    await expect(ts.unpublish(1)).rejects.toThrow('mobile.serveFailed')
    await expect(ts.serves(1)).rejects.toThrow('mobile.serveFailed')
    expect(calls.filter((c) => c[0] === 'serve' && c[1] !== 'status')).toEqual([])
  })

  it('no serve config at all is none', async () => {
    const exec: Exec = async (_f, args) => ({ stdout: args[0] === 'status' ? running : 'null' })
    const ts = createTailscale(exec, 'ts')
    expect(await ts.serves(1)).toBe(false)
    await expect(ts.publish(1)).resolves.toContain('https://mac.')
  })

  it('tells whether what is ours is gone', async () => {
    const run = (after: (web: Record<string, unknown>) => Record<string, unknown>, before: Record<string, unknown>) => {
      let web = before
      const calls: string[] = []
      const exec: Exec = async (_f, args) => {
        if (args[1] === 'status') return { stdout: JSON.stringify({ Web: web }) }
        if (args.includes('off')) { calls.push('off'); web = after(web) }
        return { stdout: running }
      }
      return createTailscale(exec, 'ts').takeBack(5).then((r) => [r, calls.length])
    }
    const ours = served('http://127.0.0.1:5')
    const others = { [`old.tail.ts.net:${APP_PORTS.tailscaleHttps}`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9' } } } }
    expect(await run(() => ({}), ours)).toEqual(['gone', 1])
    expect(await run((w) => w, ours)).toEqual(['left', 1])
    expect(await run(() => ({}), others)).toEqual(['none', 0])
    expect(await run(() => ({}), {})).toEqual(['none', 0])
    expect(await run((w) => w, { ...ours, ...others })).toEqual(['left', 0])
  })

  it('tells whether this machine’s name leads to that port', async () => {
    const at = (key: string, proxy: string) => withServe({ [`${key}:${APP_PORTS.tailscaleHttps}`]: { Handlers: { '/': { Proxy: proxy } } } }).exec
    expect(await createTailscale(at('mac.tail.ts.net', 'http://127.0.0.1:5'), 'ts').serves(5)).toBe(true)
    expect(await createTailscale(at('mac.tail.ts.net', 'http://127.0.0.1:6'), 'ts').serves(5)).toBe(false)
    expect(await createTailscale(at('old.tail.ts.net', 'http://127.0.0.1:5'), 'ts').serves(5)).toBe(false)
  })

  it('the phone and sharing change it one after the other, whatever the first comes to', async () => {
    let running2 = 0
    let most = 0
    const exec: Exec = async (_f, args) => {
      if (args[0] === 'status') return { stdout: running }
      most = Math.max(most, ++running2)
      await new Promise((r) => setTimeout(r, 5))
      running2--
      if (args.includes('--https=1') && args.includes('--bg')) throw new Error('x')
      return { stdout: '{}' }
    }
    const [a, b] = [createTailscale(exec, 'ts', undefined, 1), createTailscale(exec, 'ts', undefined, 2)]
    const all = await Promise.allSettled([a.publish(1), b.publish(2), a.unpublish(1), b.serves(2)])
    expect(all.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled'])
    expect(most).toBe(1)
  })

  describe('timeouts', () => {
    afterEach(() => vi.useRealTimers())
    const never: Exec = () => new Promise(() => {})

    it('a serve that never returns rejects with a Hungarian timeout error', async () => {
      vi.useFakeTimers()
      const exec: Exec = (_f, args) =>
        args[0] === 'status' ? Promise.resolve({ stdout: running }) : args[1] === 'status' ? Promise.resolve({ stdout: '{}' }) : never('', [])
      const p = createTailscale(exec, 'ts').publish(APP_PORTS.mobile)
      const settled = vi.fn()
      p.catch(settled)
      await vi.advanceTimersByTimeAsync(15_999)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await expect(p).rejects.toThrow('⟦mobile.serveTimeout⟧{"seconds":15}')
    })

    it('a status that never returns settles as not running', async () => {
      vi.useFakeTimers()
      const p = createTailscale(never, 'ts').status()
      await vi.advanceTimersByTimeAsync(16_000)
      await expect(p).resolves.toEqual({ installed: true, running: false, loginName: null, dnsName: null })
    })

    it('a killed serve that printed the enable link surfaces it', async () => {
      const exec: Exec = async (_f, args) => {
        if (args[0] === 'status') return { stdout: running }
        throw Object.assign(new Error('Command failed'), {
          killed: true,
          signal: 'SIGKILL',
          stdout: 'Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=abc123\n',
          stderr: ''
        })
      }
      await expect(createTailscale(exec, 'ts').publish(APP_PORTS.mobile)).rejects.toThrow(
        '⟦mobile.serveNotEnabled⟧{"link":"https://login.tailscale.com/f/serve?node=abc123"}'
      )
    })

    it('execFileExec kills a hung child and keeps its partial output', async () => {
      const exec = execFileExec(300)
      const t0 = Date.now()
      const err = (await exec('/bin/sh', ['-c', 'echo https://login.tailscale.com/f/serve?node=x; sleep 10']).catch((e) => e)) as {
        killed?: boolean
        stdout?: string
      }
      expect(Date.now() - t0).toBeLessThan(5000)
      expect(err.killed).toBe(true)
      expect(err.stdout).toContain('https://login.tailscale.com/f/serve?node=x')
      await expect(exec('/bin/sh', ['-c', 'echo ok'])).resolves.toEqual({ stdout: 'ok\n' })
    })
  })
})

describe('dev loopback override', () => {
  it('mobileDevPort is honored only in an unpackaged dev run with NISSO_MOBILE_DEV=1', () => {
    expect(mobileDevPort({ [`${APP_NAMES.mobileEnvPrefix}DEV`]: '1', [`${APP_NAMES.mobileEnvPrefix}PORT`]: '9782' }, false)).toBe(9782)
    expect(mobileDevPort({ [`${APP_NAMES.mobileEnvPrefix}DEV`]: '1', [`${APP_NAMES.mobileEnvPrefix}PORT`]: '9782' }, true)).toBeNull()
    expect(mobileDevPort({ [`${APP_NAMES.mobileEnvPrefix}PORT`]: '9782' }, false)).toBeNull()
    expect(mobileDevPort({ [`${APP_NAMES.mobileEnvPrefix}DEV`]: '1', [`${APP_NAMES.mobileEnvPrefix}PORT`]: 'abc' }, false)).toBeNull()
    expect(mobileDevPort({ [`${APP_NAMES.mobileEnvPrefix}DEV`]: '1', [`${APP_NAMES.mobileEnvPrefix}PORT`]: '80' }, false)).toBeNull()
    expect(mobileDevPort({ [`${APP_NAMES.mobileEnvPrefix}DEV`]: '1' }, false)).toBeNull()
  })

  it('the loopback stub never runs the tailscale CLI and publishes the plain loopback URL', async () => {
    const ts = createLoopbackTailscale()
    expect(await ts.status()).toEqual({ installed: true, running: true, loginName: null, dnsName: '127.0.0.1' })
    expect(await ts.publish(APP_PORTS.apps)).toBe(`http://127.0.0.1:${APP_PORTS.apps}/`)
    await expect(ts.unpublish(APP_PORTS.apps)).resolves.toBeUndefined()
  })
})
