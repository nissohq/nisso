import { describe, expect, it } from 'vitest'
import type { Toolset } from '../../shared/admin'
import { createPlace } from './place'

const ts = (name: string, enabled: boolean): Toolset => ({ name, label: name, description: '', platformLabel: '', enabled, configured: true, tools: [] })

/** In-memory stand-in for the admin API: the real engine profiles are never touched. */
function fake(initial: Record<string, boolean>, failOn?: string) {
  const state = { ...initial }
  const writes: [string, boolean, string][] = []
  return {
    state,
    writes,
    deps: {
      toolsets: async () => Object.entries(state).map(([n, e]) => ts(n, e)),
      setToolset: async (name: string, enabled: boolean, profile: string) => {
        if (name === failOn) throw new Error('failed')
        writes.push([name, enabled, profile])
        state[name] = enabled
      }
    }
  }
}

describe('where the bot works (place ↔ toolsets)', () => {
  it('reads the place from the current toolsets', async () => {
    expect(await createPlace(fake({ browser: true, computer_use: false }).deps).get('sage')).toBe('browser')
    expect(await createPlace(fake({ browser: false, computer_use: false }).deps).get('sage')).toBe('off')
    expect(await createPlace(fake({ terminal: true }).deps).get('sage')).toBe('off')
  })
  it('writes only the toolsets that change, for the named profile', async () => {
    const f = fake({ browser: true, computer_use: false, terminal: true })
    const place = await createPlace(f.deps).set('vesper', 'local')
    expect(place).toBe('local')
    expect(f.writes).toEqual([['browser', false, 'vesper'], ['computer_use', true, 'vesper']])
    expect(f.state.terminal).toBe(true)
  })
  it('does nothing when the place already holds', async () => {
    const f = fake({ browser: true, computer_use: true })
    expect(await createPlace(f.deps).set('sage', 'auto')).toBe('auto')
    expect(f.writes).toEqual([])
  })
  it('rolls back and rejects when a write fails', async () => {
    const f = fake({ browser: false, computer_use: false }, 'computer_use')
    await expect(createPlace(f.deps).set('sage', 'auto')).rejects.toThrow()
    expect(f.state).toEqual({ browser: false, computer_use: false })
  })
  it('refuses a place whose toolset the profile does not have', async () => {
    const f = fake({ browser: true })
    await expect(createPlace(f.deps).set('sage', 'local')).rejects.toThrow(/computer_use/)
    expect(f.writes).toEqual([])
  })
  it('requires a profile and a selectable place (never a default profile)', async () => {
    const f = fake({ browser: true, computer_use: true })
    await expect(createPlace(f.deps).set('', 'off')).rejects.toThrow()
    await expect(createPlace(f.deps).set('sage', 'desktop' as never)).rejects.toThrow()
    expect(f.writes).toEqual([])
  })

  it('the browser part goes through "Use the browser" (toolset + cdp_url), never the bare toolset', async () => {
    const f = fake({ browser: false, computer_use: false })
    const browser: [string, boolean][] = []
    const place = createPlace({ ...f.deps, setBrowser: async (p, on) => void (browser.push([p, on]), (f.state.browser = on)) })
    await place.set('sage', 'auto')
    expect(browser).toEqual([['sage', true]])
    expect(f.writes).toEqual([['computer_use', true, 'sage']])
    await place.set('sage', 'off')
    expect(browser).toEqual([['sage', true], ['sage', false]])
  })

  it('a failing browser switch rolls the other toolset back', async () => {
    const f = fake({ browser: false, computer_use: false })
    const place = createPlace({ ...f.deps, setBrowser: async () => { throw new Error('it failed in the engine') } })
    await expect(place.set('sage', 'auto')).rejects.toThrow(/failed/)
    expect(f.state).toEqual({ browser: false, computer_use: false })
  })
})
