// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { buildSoul } from './soul'

describe('buildSoul', () => {
  it('buildSoul leaves the language to the owner (it can change later in Settings) and omits an empty business line', () => {
    const full = buildSoul({ name: 'Nisso', tone: 'concise', business: 'web development agency, 3 people', owner: 'Anna' })
    expect(full).toBe(
      [
        '# Nisso',
        '',
        'You are Nisso, the main assistant of Anna.',
        "Anna's work: web development agency, 3 people.",
        'Style: Short and to the point. Lead with the answer.',
        'Respond to Anna in the language Anna writes in.',
        ''
      ].join('\n')
    )
    const bare = buildSoul({ name: 'Ada', tone: 'friendly', business: '  ', owner: 'Ann' })
    expect(bare).not.toContain("'s work")
    expect(bare).toContain('Style: Warm and friendly, but still efficient.')
    expect(bare).toContain('Respond to Ann in the language Ann writes in.')
    expect(buildSoul({ name: 'A', tone: 'detailed', business: '', owner: 'B' })).toContain('Style: Thorough: explain your reasoning and list the steps.')
  })

  it('a trailing full stop in the business line is not doubled; newlines are flattened', () => {
    const s = buildSoul({ name: 'H', tone: 'concise', business: 'Bakery.\n# injected', owner: 'O' })
    expect(s).toContain("O's work: Bakery. # injected.")
    expect(s.split('\n').filter((l) => l.startsWith('#'))).toEqual(['# H'])
  })
})
