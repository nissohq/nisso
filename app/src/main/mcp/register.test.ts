// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { registerAppMcp } from './register'
import { APP_NAMES, APP_PORTS } from '../../shared/coexist'

const SECRET = 'c'.repeat(64)
const URL_ = `http://127.0.0.1:${APP_PORTS.mcp}/mcp/${SECRET}`
const KEY = `mcp_servers.${APP_NAMES.appMcp}`

/** A runner over an in-memory per-profile config. */
function fake(initial: Record<string, string> = {}, failOn: (args: string[]) => boolean = () => false) {
  const store: Record<string, string> = { ...initial }
  const calls: string[][] = []
  const run = vi.fn(async (args: string[]) => {
    calls.push(args)
    if (failOn(args)) return { stdout: 'boom', code: 1 }
    const p = args[0] === '-p' ? args[1] : 'default'
    const rest = args[0] === '-p' ? args.slice(2) : args
    if (rest[1] === 'get') return { stdout: store[`${p}:${rest[2]}`] ? `${store[`${p}:${rest[2]}`]}\n` : '', code: 0 }
    if (rest[1] === 'set') store[`${p}:${rest[3]}`] = rest[4]
    return { stdout: '', code: 0 }
  })
  return { run, calls, store }
}

describe('registerAppMcp', () => {
  it('writes each profile its own url, and skips one already on its own url', async () => {
    const own = (p: string) => `${URL_}/${p}`
    const f = fake({ [`nim:${KEY}.url`]: own('nim'), [`nim:${KEY}.enabled`]: 'true' })
    const r = await registerAppMcp(own, ['default', 'seo', 'nim'], f.run)
    expect(r).toEqual({ changed: ['default', 'seo'], failed: [] })
    expect(f.calls).toContainEqual(['config', 'set', '--force', `${KEY}.url`, own('default')])
    expect(f.calls).toContainEqual(['-p', 'seo', 'config', 'set', '--force', `${KEY}.url`, own('seo')])
    expect(f.calls.some((c) => c.includes('nim') && c.includes('set'))).toBe(false)
  })

  it('reads the url first, then sets url and enabled (default without -p)', async () => {
    const f = fake()
    const r = await registerAppMcp(() => URL_, ['default', 'nim'], f.run)
    expect(r).toEqual({ changed: ['default', 'nim'], failed: [] })
    expect(f.calls[0]).toEqual(['config', 'get', `${KEY}.url`])
    expect(f.calls).toContainEqual(['config', 'set', '--force', `${KEY}.url`, URL_])
    expect(f.calls).toContainEqual(['config', 'set', '--force', `${KEY}.enabled`, 'true'])
    expect(f.calls).toContainEqual(['-p', 'nim', 'config', 'get', `${KEY}.url`])
    expect(f.calls).toContainEqual(['-p', 'nim', 'config', 'set', '--force', `${KEY}.url`, URL_])
    expect(f.calls.filter((c) => c.includes('-p') && c.includes('default'))).toHaveLength(0)
  })

  it('does not write when the value already matches', async () => {
    const f = fake({ [`default:${KEY}.url`]: URL_, [`default:${KEY}.enabled`]: 'true' })
    const r = await registerAppMcp(() => URL_, ['default'], f.run)
    expect(r).toEqual({ changed: [], failed: [] })
    expect(f.calls.some((c) => c.includes('set'))).toBe(false)
  })

  it('writes enabled before url', async () => {
    const f = fake()
    await registerAppMcp(() => URL_, ['default'], f.run)
    const sets = f.calls.filter((c) => c.includes('set')).map((c) => c[3])
    expect(sets).toEqual([`${KEY}.enabled`, `${KEY}.url`])
  })

  it('re-writes only enabled when the url matches but enabled is unset', async () => {
    const f = fake({ [`default:${KEY}.url`]: URL_ })
    expect(await registerAppMcp(() => URL_, ['default'], f.run)).toEqual({ changed: ['default'], failed: [] })
    expect(f.calls.filter((c) => c.includes('set'))).toEqual([['config', 'set', '--force', `${KEY}.enabled`, 'true']])
  })

  it('respects an explicit enabled=false when the url matches, logging once', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const f = fake({ [`default:${KEY}.url`]: URL_, [`default:${KEY}.enabled`]: 'false' })
    expect(await registerAppMcp(() => URL_, ['default'], f.run)).toEqual({ changed: [], failed: [] })
    expect(f.calls.some((c) => c.includes('set'))).toBe(false)
    expect(info).toHaveBeenCalledTimes(1)
    info.mockRestore()
  })

  it('writes only the profiles whose value differs', async () => {
    const f = fake({ [`default:${KEY}.url`]: URL_, [`default:${KEY}.enabled`]: 'true', [`nim:${KEY}.url`]: 'http://127.0.0.1:1/mcp/old' })
    expect(await registerAppMcp(() => URL_, ['default', 'nim'], f.run)).toEqual({ changed: ['nim'], failed: [] })
  })

  it('collects a failing profile and continues with the others', async () => {
    const f = fake({}, (a) => a[0] === '-p' && a[1] === 'bad')
    const r = await registerAppMcp(() => URL_, ['bad', 'nim'], f.run)
    expect(r).toEqual({ changed: ['nim'], failed: ['bad'] })
  })

  it('treats a failing set as failed', async () => {
    const f = fake({}, (a) => a.includes('set') && a.includes(`${KEY}.enabled`))
    expect(await registerAppMcp(() => URL_, ['default'], f.run)).toEqual({ changed: [], failed: ['default'] })
  })

  it('never logs the url or secret', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    const f = fake({}, (a) => a[0] === '-p' && a[1] === 'bad')
    await registerAppMcp(() => URL_, ['default', 'bad'], f.run)
    const logged = spies.flatMap((s) => s.mock.calls).map((c) => c.map(String).join(' ')).join('\n')
    expect(logged).not.toContain(SECRET)
    vi.restoreAllMocks()
  })
})

describe('registerAppMcp on a built-in engine whose core pack is not active yet (coexist check, 2026-12-10)', () => {
  it('reproduces the failure: every profile fails while the pack is missing, and succeeds once it is there', async () => {
    const { engineRunner } = await import('../vault/cli')
    let active = false
    const store = new Map<string, string>()
    const cli = vi.fn(async (args: string[]) => {
      if (!active) throw new Error('engine.packInvalid')
      if (args[0] === 'config' && args[1] === 'get') return { code: store.has(args[2]) ? 0 : 1, stdout: store.get(args[2]) ?? '', stderr: '' }
      store.set(args[3], args[4])
      return { code: 0, stdout: '', stderr: '' }
    })
    const external = vi.fn()
    const run = engineRunner(() => ({ mode: 'builtin', cli }) as never, external as never)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await registerAppMcp(() => 'http://127.0.0.1:1/mcp/s', ['default'], run)).toEqual({ changed: [], failed: ['default'] })
    active = true
    expect(await registerAppMcp(() => 'http://127.0.0.1:1/mcp/s', ['default'], run)).toEqual({ changed: ['default'], failed: [] })
    expect(external).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('registerAppMcp and shares', () => {
  it('never registers the app MCP in a share, whatever it is handed', async () => {
    const f = fake()
    const r = await registerAppMcp((p) => `${URL_}/${p}`, ['default', 'share-anna', 'share-0123456789abcdef'], f.run)
    expect(r.changed).toEqual(['default', 'share-anna'])
    expect(f.calls.some((c) => c.includes('share-0123456789abcdef'))).toBe(false)
  })
})
