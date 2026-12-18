import { describe, expect, it } from 'vitest'
import { assemble, splitBody } from './blocks'

const BODY = `## Goals

- 200 organic leads/month
-   Newsletter (odd indent)



| Channel    | Budget |
|:-----------|------:|
| Google Ads | $450 |

<div class="x">html</div>

Text[^1] with a footnote.

[^1]: The footnote.

[ref]: https://example.com
`

const id = (s: string) => s
const eq = (a: string, b: string) => a === b

describe('splitBody', () => {
  it('slices exact sources and marks what the editor cannot round-trip', () => {
    const s = splitBody(BODY)
    expect(s.blocks.map((b) => [b.type, b.supported])).toEqual([
      ['heading', true],
      ['list', true],
      ['table', true],
      ['html', false],
      ['paragraph', false],
      ['footnoteDefinition', false],
      ['definition', false]
    ])
    expect(s.blocks[1].src).toBe('- 200 organic leads/month\n-   Newsletter (odd indent)')
    expect(s.seps[1]).toBe('\n\n\n\n')
  })
})

describe('what the editor itself writes is read back', () => {
  const supported = (b: string) => splitBody(b).blocks.map((x) => x.supported)

  it('links without brackets and empty lines', () => {
    for (const b of ['See <https://a.b/c> now\n', 'See https://a.b/c and www.a.b\n', 'Write to <me@a.b>\n', '* [ ] one\n* [ ] <br />\n\n* [ ] two\n', '* a\n\n  <br />\n\n  b\n', '<br />\n']) expect([b, supported(b)]).toEqual([b, [true]])
  })

  it('other html stays raw, also next to them', () => {
    for (const b of ['<div>x</div>\n', 'one<br />two\n', 'See <https://a.b/c> and <b>this</b>\n', '* [ ] <br />\n* <span>x</span>\n', '<a href="https://a.b">x</a>\n']) expect([b, supported(b)]).toEqual([b, [false]])
  })
})

describe('assemble', () => {
  it('an untouched document comes back byte for byte', () => {
    const s = splitBody(BODY)
    const nodes = s.blocks.map((b) => b.src)
    expect(assemble(s, nodes, nodes, eq, () => 'SERIALIZED')).toBe(BODY)
  })

  it('only the edited block is re-serialised; separators of untouched neighbours stay', () => {
    const s = splitBody(BODY)
    const loaded = s.blocks.map((b) => b.src)
    const cur = [...loaded]
    cur[0] = '## Goals 2026'
    const out = assemble(s, loaded, cur, eq, id)
    expect(out).toBe(BODY.replace('## Goals\n', '## Goals 2026\n'))
    expect(out).toContain('|:-----------|------:|')
    expect(out).toContain('[ref]: https://example.com')
  })

  it('insertions, deletions and moves keep the other blocks verbatim', () => {
    const s = splitBody(BODY)
    const loaded = s.blocks.map((b) => b.src)
    const ins = [loaded[0], 'New paragraph', ...loaded.slice(1)]
    const a = assemble(s, loaded, ins, eq, id)
    expect(a).toContain('## Goals\n\nNew paragraph\n\n- 200')
    expect(a).toContain('-   Newsletter (odd indent)\n\n\n\n| Channel')
    const del = loaded.filter((_, i) => i !== 3)
    expect(assemble(s, loaded, del, eq, id)).not.toContain('<div')
    const moved = [loaded[2], loaded[0], loaded[1], ...loaded.slice(3)]
    const m = assemble(s, loaded, moved, eq, id)
    expect(m.startsWith('| Channel    | Budget |')).toBe(true)
    expect(m).toContain('[^1]: The footnote.')
  })

  it('empty documents', () => {
    expect(assemble(splitBody(''), [], [], eq, id)).toBe('')
    expect(assemble(splitBody(''), [], ['First'], eq, id)).toBe('First\n')
    const s = splitBody('x\n')
    expect(assemble(s, ['x'], [], eq, id)).toBe('')
  })
})

describe('assemble on a huge document', () => {
  it('stays fast and keeps the unchanged blocks verbatim', () => {
    const body = Array.from({ length: 4000 }, (_, i) => `Paragraph ${i}`).join('\n\n') + '\n'
    const s = splitBody(body)
    const loaded = s.blocks.map((b) => b.src)
    // Every other block changed: the middle is far above the LCS cap.
    const current = loaded.map((x, i) => (i % 2 ? x + ' Z' : x))
    const t = Date.now()
    const out = assemble(s, loaded, current, eq, id)
    expect(Date.now() - t).toBeLessThan(1500)
    expect(out).toBe(Array.from({ length: 4000 }, (_, i) => `Paragraph ${i}${i % 2 ? ' Z' : ''}`).join('\n\n') + '\n')
  })
})
