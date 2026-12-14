import { describe, expect, it, vi } from 'vitest'
import { envOverrides, readCdpUrl, readRegistration, setRegistration, type RegisterDeps } from './register'

const URL = `ws://127.0.0.1:9178/cdp/${'a'.repeat(64)}/devtools/browser/b1`

/** A fake `hermes` CLI over an in-memory config: never the real one. */
function fake(initial: Record<string, string> = {}, env = '') {
  const cfg: Record<string, Record<string, string>> = {}
  const calls: string[][] = []
  const toolsets: Record<string, boolean> = {}
  const run = vi.fn(async (args: string[]) => {
    calls.push(args)
    const p = args[0] === '-p' ? args[1] : 'default'
    const rest = args[0] === '-p' ? args.slice(2) : args
    const c = (cfg[p] ??= { ...initial })
    if (rest[0] === 'config' && rest[1] === 'get') return { stdout: c[rest[2]] ?? '', code: 0 }
    if (rest[0] === 'config' && rest[1] === 'set') {
      c[rest[3]] = rest[4]
      return { stdout: '', code: 0 }
    }
    if (rest[0] === 'config' && rest[1] === 'unset') {
      delete c[rest[2]]
      return { stdout: '', code: 0 }
    }
    return { stdout: '', code: 1 }
  })
  const deps: RegisterDeps = {
    run,
    admin: {
      toolsets: async (p) => [{ name: 'browser', enabled: toolsets[p] === true }, { name: 'web', enabled: true }],
      setToolset: vi.fn(async (name, on, p) => {
        if (name === 'browser') toolsets[p] = on
      })
    },
    readEnv: async () => env
  }
  return { deps, cfg, calls, toolsets }
}

describe('register', () => {
  it('on: writes our url (profile-scoped) and switches the browser toolset on', async () => {
    const f = fake()
    expect(await setRegistration('mira', URL, true, f.deps)).toEqual({ enabled: true })
    expect(f.calls).toContainEqual(['-p', 'mira', 'config', 'set', '--force', 'browser.cdp_url', URL])
    expect(f.toolsets.mira).toBe(true)
    expect(await readRegistration('mira', URL, f.deps)).toEqual({ enabled: true })
  })

  it('on: an unchanged url is not written again', async () => {
    const f = fake({ 'browser.cdp_url': URL })
    await setRegistration('default', URL, true, f.deps)
    expect(f.calls.filter((c) => c.includes('set'))).toEqual([])
  })

  it('off: removes only our own url and switches the toolset off', async () => {
    const f = fake({ 'browser.cdp_url': URL })
    await setRegistration('default', URL, true, f.deps)
    expect(await setRegistration('default', URL, false, f.deps)).toEqual({ enabled: false })
    expect(f.calls).toContainEqual(['config', 'unset', 'browser.cdp_url'])
    expect(f.toolsets.default).toBe(false)
    const g = fake({ 'browser.cdp_url': 'ws://elsewhere:9222' })
    await setRegistration('default', URL, false, g.deps)
    expect(g.calls.some((c) => c.includes('unset'))).toBe(false)
  })

  it('a BROWSER_CDP_URL in .env is Anna’s own choice: reported, never overwritten', async () => {
    const f = fake({}, 'FOO=1\nBROWSER_CDP_URL=http://127.0.0.1:9222\n')
    expect(await setRegistration('default', URL, true, f.deps)).toEqual({ enabled: false, overridden: 'env' })
    expect(f.calls.some((c) => c.includes('set'))).toBe(false)
    expect((await readRegistration('default', URL, f.deps)).overridden).toBe('env')
  })

  it('a failure throws a Hungarian message without the url', async () => {
    const f = fake()
    f.deps.run = vi.fn(async (args: string[]) => (args.includes('set') ? { stdout: URL, code: 2 } : { stdout: '', code: 0 }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(setRegistration('default', URL, true, f.deps)).rejects.toThrow('browser.enableFailed')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('a'.repeat(64))
    warn.mockRestore()
  })

  it('envOverrides and readCdpUrl', async () => {
    expect(envOverrides('BROWSER_CDP_URL=')).toBe(false)
    expect(envOverrides('# BROWSER_CDP_URL=x')).toBe(false)
    expect(envOverrides('export BROWSER_CDP_URL="ws://x"')).toBe(true)
    expect(envOverrides('BROWSER_CDP_URL_OTHER=x')).toBe(false)
    expect(await readCdpUrl('x', async () => ({ stdout: 'None\n', code: 0 }))).toBe('')
    expect(await readCdpUrl('x', async () => ({ stdout: '', code: 1 }))).toBe('')
  })
})
