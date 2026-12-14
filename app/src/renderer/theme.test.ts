import { describe, expect, it } from 'vitest'
import { decls, readCss, rules, schemeTokens } from './test-utils/css-tokens'

const theme = readCss('theme.css')

const KEYS = [
  '--background', '--rail', '--side', '--card', '--hover', '--muted', '--input', '--foreground',
  '--muted-foreground', '--ink-3', '--border', '--edge', '--accent-blue', '--accent-text', '--ok',
  '--bad', '--warn', '--primary', '--primary-foreground'
]
const LIGHT = ['#fcfcfc', '#f5f5f5', '#f5f5f5', '#ffffff', '#e4e4e4', '#e3e3e3', '#e3e3e3', '#1c1c1c',
  '#1c1c1cad', '#1c1c1ca6', '#1c1c1c3d', '#1c1c1c1f', '#126fd4', '#0b69cc', '#007a44', '#cd2834', '#9c5b00',
  '#126fd4', '#ffffff']
const DARK = ['#121212', '#0e0e0e', '#0e0e0e', '#1f1f1f', '#2c2c2c', '#282828', '#282828', '#f5f5f5',
  '#f5f5f5a8', '#f5f5f591', '#383838', '#f5f5f514', '#1084fe', '#7fc0ff', '#38d591', '#ff5667', '#ff9800',
  '#1084fe', '#ffffff']
const zip = (v: string[]): Record<string, string> => Object.fromEntries(KEYS.map((k, i) => [k, v[i]]))

describe('theme tokens', () => {
  it('every spec colour token has its exact light value', () => {
    expect(schemeTokens(theme, 'light')).toMatchObject(zip(LIGHT))
  })

  it('every spec colour token has its exact dark value', () => {
    expect(schemeTokens(theme, 'dark')).toMatchObject(zip(DARK))
  })

  it('canvas and terminal readers get plain hex', () => {
    const keys = ['--card', '--text', '--muted-text', '--line', '--ok', '--warn', '--term-bg', '--term-fg']
    for (const scheme of ['light', 'dark'] as const) {
      const t = schemeTokens(theme, scheme)
      for (const k of keys) expect(t[k], `${scheme} ${k}`).toMatch(/^#[0-9a-f]{3,8}$|^rgba?\(/i)
    }
    expect(schemeTokens(theme, 'dark')['--term-bg']).toBe('#121212')
  })

  it('scheme blocks only flip the toggle', () => {
    for (const file of ['theme.css', 'mobile/mobile.css']) {
      for (const r of rules(readCss(file))) {
        if (!(r.media?.includes('prefers-color-scheme') || r.selector.includes('data-theme'))) continue
        const keys = Object.keys(decls(r.body))
        expect(keys.every((k) => k === '--is-dark' || k === 'color-scheme'), `${file} ${r.selector}`).toBe(true)
        if (r.media) expect(r.selector).toBe(":root:not([data-theme='light'])")
      }
    }
  })

  it('every --dk twin has a light counterpart', () => {
    const root = rules(theme).find((r) => r.selector === ':root' && !r.media)!
    const d = decls(root.body)
    for (const [k, v] of Object.entries(d)) {
      if (k.startsWith('--dk-')) expect(d['--' + k.slice(5)], k).toMatch(new RegExp(`^var\\(${k},`))
      else if (v.startsWith('var(--dk-')) expect(d['--dk-' + k.slice(2)], k).toBeDefined()
    }
  })

  it('shadows follow the spec', () => {
    const l = schemeTokens(theme, 'light', { resolve: false })
    const d = schemeTokens(theme, 'dark', { resolve: false })
    expect(l['--shadow-pop']).toBe('0 0 0 .5px var(--edge), 0 10px 20px -3px #1c1c1c1a, 0 4px 6px -4px #1c1c1c1a')
    expect(d['--shadow-pop']).toBe('0 0 0 .5px var(--edge), 0 14px 32px -10px #000b, 0 2px 8px #0006')
    expect(d['--shadow-card']).toBe('0 0 0 .5px var(--edge)')
    expect(l['--shadow-card']).toBe('0 0 0 .5px var(--edge), 0 1px 2px #1c1c1c0a')
  })
})
