import { describe, expect, it } from 'vitest'
import { contrast, readCss, schemeTokens } from './test-utils/css-tokens'

const theme = readCss('theme.css')

describe.each(['light', 'dark'] as const)('contrast (%s)', (scheme) => {
  const t = schemeTokens(theme, scheme)

  it('neutral ink is readable on every surface', () => {
    for (const ink of ['--foreground', '--muted-foreground', '--ink-3'])
      for (const bg of ['--background', '--rail', '--card', '--hover', '--muted'])
        expect(contrast(t[ink], t[bg]), `${ink} on ${bg}`).toBeGreaterThanOrEqual(4.5)
  })

  it('coloured ink is readable on page surfaces', () => {
    for (const ink of ['--accent-text', '--ok', '--bad', '--warn']) {
      for (const bg of ['--background', '--rail', '--card'])
        expect(contrast(t[ink], t[bg]), `${ink} on ${bg}`).toBeGreaterThanOrEqual(4.5)
      for (const bg of ['--hover', '--muted'])
        expect(contrast(t[ink], t[bg]), `${ink} on ${bg}`).toBeGreaterThanOrEqual(4.0)
    }
  })

  it('primary button label', () => {
    expect(contrast('#ffffff', t['--primary'])).toBeGreaterThanOrEqual(scheme === 'light' ? 4.5 : 3.0)
  })
})
