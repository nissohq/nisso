import { describe, expect, it } from 'vitest'
import { changeSummary, diffUnits, docMeta, docSizeLabel, groupedNumber, mergeRows, patchFrontMatter, splitFrontMatter, tableRows, units, wordCount } from './markdown'

const DOC = `---
icon: 🎯
cover: blue
# a comment that must survive
tags: [marketing, q1]
---
# Q1 marketing plan

## Goals

- 200 organic leads/month
- Newsletter: 1500 subscribers

| Channel | Budget |
| --- | --- |
| Google Ads | $450 |

\`\`\`js
const a = 1

const b = 2
\`\`\`

[^1]: a footnote that the editor does not know
`

describe('front matter', () => {
  it('splits and reads it', () => {
    const fm = splitFrontMatter(DOC)
    expect(fm.data).toMatchObject({ icon: '🎯', cover: 'blue', tags: ['marketing', 'q1'] })
    expect(fm.raw + fm.body).toBe(DOC)
    expect(fm.body.startsWith('# Q1')).toBe(true)
  })

  it('patches keys and keeps comments, order and unknown keys', () => {
    const { raw } = splitFrontMatter(DOC)
    const out = patchFrontMatter(raw, { icon: '💰', cover: null })
    expect(out).toContain('icon: 💰')
    expect(out).not.toContain('cover:')
    expect(out).toContain('# a comment that must survive')
    expect(out).toMatch(/tags: \[ ?marketing, q1 ?\]/)
    expect(out.startsWith('---\n') && out.endsWith('---\n')).toBe(true)
  })

  it('adds front matter only when something is set; drops an emptied one', () => {
    expect(patchFrontMatter('', { icon: '📄' })).toBe('---\nicon: 📄\n---\n')
    expect(patchFrontMatter('---\nicon: x\n---\n', { icon: null })).toBe('')
  })

  it('never rewrites broken yaml', () => {
    const bad = '---\nicon: [unclosed\n---\n'
    expect(patchFrontMatter(bad, { icon: 'x' })).toBe(bad)
  })

  it('meta: title from front matter, else the first H1', () => {
    expect(docMeta(DOC)).toEqual({ title: 'Q1 marketing plan', icon: '🎯', cover: 'blue' })
    expect(docMeta('---\ntitle: Else\n---\n# Title\n').title).toBe('Else')
    expect(docMeta('text').title).toBeUndefined()
  })
})

describe('sizes', () => {
  it('counts words without markup', () => {
    expect(wordCount('# Title\n\nOne two [three](x.md) ![image](a.png)\n')).toBe(5)
  })
  it('table-heavy docs count rows', () => {
    const t = '| Name | Company |\n| --- | --- |\n| A | B |\n| C | D |\n| E | F |\n'
    expect(tableRows(t)).toBe(3)
    expect(docSizeLabel(t)).toBe('3 rows')
    expect(docSizeLabel('one two three')).toBe('3 words')
    expect(docSizeLabel(Array(1240).fill('word').join(' '))).toBe('1,240 words')
    expect(groupedNumber(1240, 'hu')).toBe('1\u00a0240')
    expect(groupedNumber(1240, 'en')).toBe('1,240')
    expect(groupedNumber(1240, 'de')).toBe('1.240') // any language: its Intl grouping, not a hu/en table
    expect(groupedNumber(999, 'hu')).toBe('999')
  })
})

describe('units', () => {
  it('round-trips the body exactly', () => {
    for (const s of [DOC, '', '\n\nx', 'a\nb\n\n\n- c\n- d\n', '```\nx\n```']) {
      expect(units(s).map((u) => u.text + u.sep).join('')).toBe(s)
    }
  })
  it('one unit per list item, table row and code fence', () => {
    const u = units(splitFrontMatter(DOC).body).map((x) => x.text)
    expect(u).toContain('- 200 organic leads/month')
    expect(u).toContain('| Google Ads | $450 |')
    expect(u.find((x) => x.startsWith('```js'))).toContain('const b = 2')
  })
})

describe('diff and merge', () => {
  const mine = '## Goals\n\n200 leads, with a speed-up.\n\nNewsletter\n\n![Image](assets/k.png)\n'
  const theirs = '## Goals\n\n200 leads.\n\nNewsletter\n\nA new line from Mira\n'
  it('aligns same and different units', () => {
    const rows = diffUnits(units(mine), units(theirs))
    expect(rows.map((r) => r.kind)).toEqual(['same', 'diff', 'same', 'diff'])
    const last = rows[3]
    expect(last.kind === 'diff' && last.a?.text).toBe('![Image](assets/k.png)')
    expect(last.kind === 'diff' && last.b?.text).toBe('A new line from Mira')
  })
  it('merges by picking a side per row; nothing of either side is lost when picked', () => {
    const rows = diffUnits(units(mine), units(theirs))
    expect(mergeRows(rows, () => 'a')).toBe(mine)
    expect(mergeRows(rows, () => 'b')).toBe(theirs)
    const mixed = mergeRows(rows, (i) => (i === 1 ? 'b' : 'a'))
    expect(mixed).toContain('200 leads.')
    expect(mixed).toContain('![Image](assets/k.png)')
  })
  it('summarises touched sections', () => {
    expect(changeSummary(mine, theirs)).toContain('Goals')
    expect(changeSummary('# A\n\nx\n', '# A\n\nx\n\ny\n')).toBe('A (+1 paragraph)')
    expect(changeSummary('x', 'x')).toBe('')
  })
})

describe('review fixes: BOM, CRLF front matter, big diffs', () => {
  it('a front matter behind a BOM is recognised and the BOM stays in raw', () => {
    const t = '\uFEFF---\nicon: 🎯\n---\n# Title\n'
    const fm = splitFrontMatter(t)
    expect(fm.data).toMatchObject({ icon: '🎯' })
    expect(fm.raw + fm.body).toBe(t)
    expect(docMeta(t)).toMatchObject({ title: 'Title', icon: '🎯' })
    expect(docMeta('\uFEFF# Title\n\nText\n').title).toBe('Title')
    expect(patchFrontMatter(fm.raw, { icon: '💰' })).toBe('\uFEFF---\nicon: 💰\n---\n')
  })

  it('patching the front matter keeps CRLF, flow lists and long values as they were', () => {
    const raw = '---\r\n# comment\r\ntags: [a, b]\r\nlong: ' + 'x '.repeat(60) + 'end\r\n---\r\n'
    const out = patchFrontMatter(raw, { icon: '🎯' })
    expect(out).toBe(raw.replace('end\r\n---', 'end\r\nicon: 🎯\r\n---'))
  })

  it('diffs a 40 000-row table quickly (common head/tail, capped middle)', () => {
    const rows = Array.from({ length: 40000 }, (_, i) => `| r${i} | ${i} |`)
    const a = '| h | v |\n|--|--|\n' + rows.join('\n')
    const b = '| h | v |\n|--|--|\n' + rows.map((r, i) => (i % 1000 === 5 ? r.replace('|', '| x') : r)).join('\n') + '\n| new | 1 |'
    const t = Date.now()
    expect(changeSummary(a, b)).toContain('paragraph')
    expect(Date.now() - t).toBeLessThan(2000)
    const d = diffUnits(units('a\n\nb\n\nc\n'), units('a\n\nX\n\nc\n'))
    expect(d.map((r) => r.kind)).toEqual(['same', 'diff', 'same'])
  })
})
