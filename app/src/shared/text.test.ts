import { afterEach, describe, expect, it, vi } from 'vitest'
import { cutWhole, wellFormed } from './text'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('cutWhole', () => {
  it('cuts between whole characters only', () => {
    expect(cutWhole('abcdef', 6)).toBe('abcdef')
    expect(cutWhole('abcdef', 5)).toBe('abcd…')
    expect(cutWhole('abc\u{1f600}de', 5)).toBe('abc…')
    expect(cutWhole('a\u{1f468}\u200d\u{1f4bb}bcdef', 5)).toBe('a…')
  })

  it('works where there is no Intl.Segmenter (the iPhone app), and still halves no emoji', async () => {
    vi.resetModules()
    vi.stubGlobal('Intl', {})
    const bare = await import('./text')
    expect(bare.cutWhole('abcdef', 5)).toBe('abcd…')
    expect(bare.cutWhole('abc\u{1f600}de', 5)).toBe('abc…')
  })

  it('works where there is no Intl at all', async () => {
    vi.resetModules()
    vi.stubGlobal('Intl', undefined)
    const bare = await import('./text')
    expect(bare.cutWhole('abcdef', 5)).toBe('abcd…')
  })
})

it('wellFormed replaces half characters only', () => {
  expect(wellFormed('a\ud83d\u{1f600}\udc00ñ')).toBe('a\ufffd\u{1f600}\ufffdñ')
})
