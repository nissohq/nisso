// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { Runner } from '../main/mcp/register'
import { APP_NAMES } from '../shared/coexist'
import { vpsBotsMcp } from './bots-mcp'

const KEY = `mcp_servers.${APP_NAMES.appMcp}`

/** An engine CLI that keeps `config set` values per profile and answers `config get` from them. */
function fakeEngine(start: Record<string, Record<string, string>> = {}) {
  const store: Record<string, Record<string, string>> = structuredClone(start)
  const sets: string[] = []
  const run: Runner = async (args) => {
    const profile = args[0] === '-p' ? args[1] : 'default'
    const rest = args[0] === '-p' ? args.slice(2) : args
    const mine = (store[profile] ??= {})
    if (rest[1] === 'get') return mine[rest[2]] === undefined ? { stdout: '', code: 1 } : { stdout: `${mine[rest[2]]}\n`, code: 0 }
    if (rest[1] === 'set') {
      mine[rest[3]] = rest[4]
      sets.push(`${profile} ${rest[3].slice(KEY.length + 1)}`)
      return { stdout: '', code: 0 }
    }
    return { stdout: '', code: 1 }
  }
  return { run, store, sets }
}

const urlFor = (p: string) => `http://127.0.0.1:1/mcp/s/${p}`

describe('vpsBotsMcp', () => {
  it('registers what was collected only on flush, once the server is up; never a share or a bot that is gone', async () => {
    const e = fakeEngine()
    let up: ((p: string) => string) | null = null
    const bots = vpsBotsMcp({ urlFor: () => up, profiles: () => ['default', 'seo', 'share-0123456789abcdef'], run: e.run })
    for (const b of ['default', 'seo', 'share-0123456789abcdef', 'gone']) bots.changed(b)
    await bots.flush()
    expect(e.sets).toEqual([]) // the server is not up yet: kept
    up = urlFor
    await bots.flush()
    expect(Object.keys(e.store).sort()).toEqual(['default', 'seo'])
    expect(e.store.seo[`${KEY}.url`]).toBe(urlFor('seo'))
    expect(e.store.default[`${KEY}.enabled`]).toBe('true')
    e.sets.length = 0
    await bots.flush()
    expect(e.sets).toEqual([])
  })

  it("rewrites an old url without a bot and a copied bot's url; leaves one already right alone", async () => {
    const e = fakeEngine({
      default: { [`${KEY}.url`]: urlFor('default'), [`${KEY}.enabled`]: 'true' },
      seo: { [`${KEY}.url`]: 'http://127.0.0.1:1/mcp/s', [`${KEY}.enabled`]: 'true' },
      // A new profile copies the main bot's config.yaml, entry and all.
      nova: { [`${KEY}.url`]: urlFor('default'), [`${KEY}.enabled`]: 'true' }
    })
    const bots = vpsBotsMcp({ urlFor: () => urlFor, profiles: () => ['default', 'nova', 'seo'], run: e.run })
    for (const b of ['default', 'nova', 'seo']) bots.changed(b)
    await bots.flush()
    expect(e.store.seo[`${KEY}.url`]).toBe(urlFor('seo'))
    expect(e.store.nova[`${KEY}.url`]).toBe(urlFor('nova'))
    expect(e.sets.filter((s) => s.startsWith('default'))).toEqual([])
  })

  it('a failed registration is tried again by retryFailed; a bot the pairing seed laid down is registered at the next flush', async () => {
    const e = fakeEngine()
    let broken = true
    const run: Runner = async (args) => (broken && args[1] === 'seo' && args.includes('set') ? { stdout: '', code: 1 } : e.run(args))
    const profiles = ['default', 'seo']
    const bots = vpsBotsMcp({ urlFor: () => urlFor, profiles: () => profiles, run })
    for (const b of profiles) bots.changed(b)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    await bots.flush()
    expect(e.store.seo?.[`${KEY}.url`]).toBeUndefined()
    broken = false
    await bots.flush()
    expect(e.store.seo?.[`${KEY}.url`]).toBeUndefined()
    await bots.retryFailed()
    expect(e.store.seo[`${KEY}.url`]).toBe(urlFor('seo'))
    // The seed makes a profile without the sync telling anyone.
    profiles.push('kutato')
    await bots.flush()
    expect(e.store.kutato[`${KEY}.url`]).toBe(urlFor('kutato'))
    warn.mockRestore()
  })

  it('a renamed bot gets its own url under the new name', async () => {
    const e = fakeEngine({ kutato: { [`${KEY}.url`]: urlFor('kuto'), [`${KEY}.enabled`]: 'true' } })
    const bots = vpsBotsMcp({ urlFor: () => urlFor, profiles: () => ['default', 'kutato'], run: e.run })
    bots.changed('kutato')
    await bots.flush()
    expect(e.store.kutato[`${KEY}.url`]).toBe(urlFor('kutato'))
  })
})
