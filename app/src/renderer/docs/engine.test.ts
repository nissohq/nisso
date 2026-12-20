import { afterEach, describe, expect, it, vi } from 'vitest'
import { undo } from '@milkdown/kit/prose/history'
import { NodeSelection, TextSelection } from '@milkdown/kit/prose/state'
import { DocEngine, filterSlash, SLASH_ITEMS } from './engine'

const BODY = `## Goals

- 200 organic leads/month   
* Newsletter: **1500** subscribers

> 💡 In the December campaign the **north region** brought 58% of the orders.

| Channel | Monthly budget |
|:--|--:|
| Google Ads | $450 |

- [x] Google Ads copy
- [ ] Landing page

![Campaign dashboard](assets/campaign-dashboard.png)

<details><summary>Hidden</summary>html</details>

Footnote[^1] and $x_1$ math.

[^1]: Comment.

\`\`\`js
const a  =  1
\`\`\`
`

let engines: DocEngine[] = []
afterEach(() => {
  engines.forEach((e) => e.destroy())
  engines = []
})

function make() {
  const root = document.createElement('div')
  document.body.append(root)
  const e = new DocEngine(root, {
    onChange: vi.fn(),
    onSlash: vi.fn(),
    onSlashKey: () => false,
    onSelection: vi.fn(),
    onHover: vi.fn(),
    resolveImage: async () => null,
    onImageFiles: vi.fn(),
    placeholder: 'Write…'
  })
  engines.push(e)
  return e
}

describe('a to-do list with links and an empty item', () => {
  const TODO = '* [ ] Rewrite the website\n* [ ] Articles, as on <https://openbot.run/>\\\n  **Compare**\n\n  * [One](https://openbot.run/one)\n* [ ] <br />\n\n* [ ] Newsletter\n'

  it('stays a list after it is saved and opened again', async () => {
    const e = make()
    await e.load(TODO)
    expect(e.view!.dom.querySelector('.doc-raw')).toBeNull()
    expect(e.view!.dom.querySelectorAll("li[data-item-type='task']")).toHaveLength(4)
    expect(e.markdown()).toBe(TODO)

    e.view!.dispatch(e.view!.state.tr.insertText('!', 3))
    const saved = e.markdown()
    const again = make()
    await again.load(saved)
    expect(again.view!.dom.querySelector('.doc-raw')).toBeNull()
    expect(again.view!.dom.querySelectorAll("li[data-item-type='task']")).toHaveLength(4)
    expect(again.view!.dom.querySelector('a[href="https://openbot.run/"]')).not.toBeNull()
  })

  it('an empty line between two paragraphs does not turn into raw text', async () => {
    const e = make()
    await e.load('one\n\n<br />\n\ntwo\n')
    expect(e.view!.dom.querySelector('.doc-raw')).toBeNull()
    expect(e.markdown()).toBe('one\n\n<br />\n\ntwo\n')
  })
})

describe('DocEngine round trip', () => {
  it('an untouched document is written back byte for byte (unknown syntax included)', async () => {
    const e = make()
    await e.load(BODY)
    expect(e.markdown()).toBe(BODY)
  })

  it('editing one block keeps every other block verbatim', async () => {
    const e = make()
    await e.load(BODY)
    const view = e.view!
    // Type at the end of the heading.
    let end = 0
    view.state.doc.forEach((n, pos) => {
      if (n.type.name === 'heading' && !end) end = pos + n.nodeSize - 1
    })
    view.dispatch(view.state.tr.insertText(' 2026', end))
    const out = e.markdown()
    expect(out.startsWith('## Goals 2026\n')).toBe(true)
    expect(out.slice(out.indexOf('\n'))).toBe(BODY.slice(BODY.indexOf('\n')))
  })

  it('unknown blocks are raw blocks', async () => {
    const e = make()
    await e.load(BODY)
    const names: string[] = []
    e.view!.state.doc.forEach((n) => names.push(n.type.name))
    expect(names.filter((n) => n === 'md_raw').length).toBe(3)
  })

  it('a new block is serialised as markdown', async () => {
    const e = make()
    await e.load('First\n')
    e.insertAfter(0, 'Second')
    expect(e.markdown()).toBe('First\n\nSecond\n')
  })
})

describe('task checkbox', () => {
  const press = (el: Element, x: number, y = 10) => {
    const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y })
    el.dispatchEvent(ev)
    return ev
  }

  it('toggles on every press in the box, also in quick succession, and leaves the text alone', async () => {
    const e = make()
    await e.load('- [ ] First\n- [x] Second\n')
    const items = () => [...e.view!.dom.querySelectorAll("li[data-item-type='task']")]
    expect(press(items()[0], 5).defaultPrevented).toBe(true)
    expect(e.markdown()).toBe('- [x] First\n- [x] Second\n')
    press(items()[0], 5)
    press(items()[1], 12)
    expect(e.markdown()).toBe('- [ ] First\n- [ ] Second\n')
    // Outside the box the press is the editor's own (jsdom has no layout to resolve it).
    vi.spyOn(e.view!, 'posAtCoords').mockReturnValue(null)
    press(items()[0], 60)
    press(items()[0], 5, 80)
    expect(e.markdown()).toBe('- [ ] First\n- [ ] Second\n')
  })
})

describe('slash menu', () => {
  it('has the 13 blocks of the design', () => {
    expect(SLASH_ITEMS.map((i) => i.titleKey)).toEqual(['text', 'h1', 'h2', 'h3', 'bullet', 'ordered', 'todo', 'quote', 'code', 'table', 'image', 'divider', 'callout'].map((k) => `docs.block.${k}.title`))
    expect(filterSlash('cim').map((i) => i.kind)).toEqual(['h1', 'h2', 'h3'])
    expect(filterSlash('image').map((i) => i.kind)).toEqual(['image'])
  })
})

// Cases from the final review's markdown probe: the untouched round trip is byte-exact, and editing a block keeps
// everything the editor did not touch (and never drops characters).
function editBlock(e: DocEngine, idx: number, add = 'Z') {
  const v = e.view!
  let at = -1
  let i = 0
  v.state.doc.forEach((n, pos) => {
    if (i++ !== idx) return
    n.descendants((c, p) => {
      if (at < 0 && c.isText) {
        at = pos + 1 + p + c.nodeSize
        return false
      }
      return true
    })
  })
  if (at < 0) throw new Error('no text')
  v.dispatch(v.state.tr.insertText(add, at))
}

const FENCE = '```'
const PROBE: Record<string, string> = {
  crlf: '## Title\r\n\r\nFirst paragraph\r\nsecond line\r\n\r\n- a\r\n- b\r\n',
  noTrailingNl: 'First\n\nSecond',
  table: 'Introduction\n\n| Name | Value \\| unit |\n|:--|--:|\n| `a \\| b` | **1** |\n',
  codeMeta: `Text\n\n${FENCE}js title="a.js" {1,3}\nconst a = 1\n${FENCE}\n`,
  indentedCode: 'Text\n\n    indented code\n    line2\n',
  setext: 'Title\n===\n\nText\n',
  underscoreEm: 'This is _italic_ and __bold__ and \\*not\\* and &amp; and &nbsp;x',
  hardBreak: 'line one  \nline two\\\nline three\n',
  autolink: 'See https://example.com/a_b_c and the www.x.hu page',
  refLink: 'See [this][r] and [that].\n\n[r]: https://e.com "T"\n[that]: https://a.com',
  orderedStart: '3) third\n4) fourth\n',
  starList: '* one\n* two\n  * inner\n',
  taskNested: '- [ ] one\n  - [x] inner\n- [x] two\n',
  imageTitle: '![alt text](assets/a%20b.png "Title") after\n',
  linkAngle: '[link](<my file.md>) and [x](a.md#szakasz)',
  math: 'Formula $x_1 + y_2$ here\n',
  htmlComment: 'Text\n\n<!-- comment -->\n\nEnd\n',
  wikiLink: 'See [[Other document]] here\n',
  bom: '﻿# Title\n\nText\n',
  numberedPara: '2024. first item of the year\n',
  plusSign: '+ plus list\n+ second\n'
}

const kinds = (e: DocEngine): string[] => {
  const names: string[] = []
  e.view!.state.doc.forEach((n) => names.push(n.type.name))
  return names
}

describe('markdown probe cases', () => {
  for (const [k, body] of Object.entries(PROBE))
    it(`${k}: untouched round trip is byte-exact`, async () => {
      const e = make()
      await e.load(body)
      expect(e.markdown()).toBe(body)
    })

  it('BOM: editing the first or the last block keeps the BOM and every character', async () => {
    const a = make()
    await a.load(PROBE.bom)
    editBlock(a, 1)
    expect(a.markdown()).toBe('﻿# Title\n\nTextZ\n')
    const b = make()
    await b.load(PROBE.bom)
    editBlock(b, 0)
    expect(b.markdown()).toBe('﻿# TitleZ\n\nText\n')
  })

  it('a code fence info string is kept (the block stays raw)', async () => {
    const e = make()
    await e.load(PROBE.codeMeta)
    expect(kinds(e)).toEqual(['paragraph', 'md_raw'])
    editBlock(e, 0)
    expect(e.markdown()).toBe(PROBE.codeMeta.replace('Text', 'TextZ'))
  })

  it('bare URLs survive an edit of their paragraph as they are written', async () => {
    for (const body of [PROBE.autolink, 'See <https://x.hu> and me@x.hu, [www.x.hu](http://www.x.hu/a) too']) {
      const e = make()
      await e.load(body)
      expect(kinds(e)).toEqual(['paragraph'])
      e.view!.dispatch(e.view!.state.tr.insertText('Z', 1))
      expect(e.markdown().trimEnd()).toBe(`Z${body}`)
    }
  })

  it('text typed right behind a bare URL does not become a part of it', async () => {
    const e = make()
    await e.load('See https://x.hu/a')
    const view = e.view!
    const end = view.state.doc.content.size - 1
    view.dispatch(view.state.tr.insert(end, view.state.schema.text('bc')))
    expect(e.markdown()).toBe('See <https://x.hu/a>bc\n')
  })

  it('wikilinks survive an edit of their paragraph (they stay raw)', async () => {
    const k = make()
    await k.load(PROBE.wikiLink)
    expect(kinds(k)).toEqual(['md_raw'])
    const w = make()
    await w.load('First\n\nSee [[Other document]] and <https://x.hu>')
    editBlock(w, 0)
    expect(w.markdown()).toBe('FirstZ\n\nSee [[Other document]] and <https://x.hu>')
    // A normal [text](url) link is still editable.
    const e = make()
    await e.load('[link](a.md) itt\n')
    expect(kinds(e)).toEqual(['paragraph'])
    editBlock(e, 0)
    expect(e.markdown()).toBe('[link](a.md)Z itt\n')
  })

  it('CRLF: an edited block and new separators use CRLF too', async () => {
    const e = make()
    await e.load(PROBE.crlf)
    editBlock(e, 1)
    const out = e.markdown()
    expect(out).toBe('## Title\r\n\r\nFirst paragraphZ\r\nsecond line\r\n\r\n- a\r\n- b\r\n')
    const f = make()
    await f.load(PROBE.crlf)
    f.insertAfter(0, 'New')
    expect(f.markdown().replace(/\r\n/g, '')).not.toContain('\n')
  })

  it('editing the last block keeps the first block of every probe case verbatim', async () => {
    for (const [k, body] of Object.entries(PROBE)) {
      const e = make()
      await e.load(body)
      const n = e.view!.state.doc.childCount
      if (n < 2) continue
      try {
        editBlock(e, n - 1)
      } catch {
        continue
      }
      const out = e.markdown().replace(/^﻿/, '')
      const first = body.replace(/^﻿/, '').split(/\r?\n\r?\n/)[0]
      expect(out.startsWith(first), k).toBe(true)
      expect(out.includes('Z'), k).toBe(true)
    }
  })
})

describe('insertText', () => {
  const at = (e: DocEngine, text: string): number => {
    let pos = -1
    e.view!.state.doc.descendants((n, p) => void (n.isText && n.text!.includes(text) && (pos = p + n.text!.indexOf(text) + text.length)))
    return pos
  }
  const select = (e: DocEngine, from: number, to = from) => e.view!.dispatch(e.view!.state.tr.setSelection(TextSelection.create(e.view!.state.doc, from, to)))

  it('puts plain text at the cursor, with the spaces it needs, and the cursor behind it', async () => {
    const e = make()
    await e.load('One two\n\nThree\n')
    select(e, at(e, 'One'))
    e.insertText('and *a* half')
    expect(e.view!.state.doc.firstChild!.textContent).toBe('One and *a* half two')
    expect(e.markdown()).toBe('One and \\*a\\* half two\n\nThree\n')
    expect(e.view!.state.selection.from).toBe(at(e, 'half'))
  })

  it('is one undo step, apart from what was typed before and after it', async () => {
    const e = make()
    await e.load('One\n')
    const v = e.view!
    const type = (text: string) => v.dispatch(v.state.tr.insertText(text))
    select(e, at(e, 'One'))
    type(' typed')
    e.insertText('said this')
    type(' more')
    const text = () => v.state.doc.textContent
    expect(text()).toBe('One typed said this more')
    undo(v.state, v.dispatch.bind(v))
    expect(text()).toBe('One typed said this')
    undo(v.state, v.dispatch.bind(v))
    expect(text()).toBe('One typed')
  })

  it('replaces selected text, but never a picture', async () => {
    const e = make()
    await e.load('One two ![a](b.png)\n')
    select(e, at(e, 'One '), at(e, 'two'))
    e.insertText('2')
    expect(e.view!.state.doc.textContent).toBe('One 2 ')
    let image = -1
    e.view!.state.doc.descendants((n, p) => void (n.type.name === 'image' && (image = p)))
    e.view!.dispatch(e.view!.state.tr.setSelection(NodeSelection.create(e.view!.state.doc, image)))
    e.insertText('3')
    expect(e.markdown()).toContain('![a](b.png)')
    expect(e.view!.state.doc.textContent).toBe('One 2 3')
  })

  it('does nothing in a document that is only read', async () => {
    const e = make()
    await e.load('One\n')
    e.setEditable(false)
    e.insertText('x')
    expect(e.markdown()).toBe('One\n')
  })
})

describe('blocks moved by a command', () => {
  // Odd bytes on purpose: a star list, a trailing space, a tight separator and CRLF-free text the serializer would change.
  const SRC = '# Title\n\n* one   \n* two\n\nPlain __bold__ text.\n\n\n> quote\n\n| A | B |\n|:--|--:|\n| 1 | 2 |\n'
  const blocks = SRC.trimEnd().split(/\n{2,}/)
  const startOf = (e: DocEngine, index: number) => {
    let at = -1
    e.view!.state.doc.forEach((_n, pos, i) => {
      if (i === index) at = pos
    })
    return at
  }

  it('moving a block leaves every other block byte for byte', async () => {
    const e = make()
    await e.load(SRC)
    e.moveBlock(startOf(e, 2) + 1, -1)
    const out = e.markdown()
    expect(out).toBe(`${blocks[0]}\n\n${blocks[2]}\n\n${blocks[1]}\n\n${blocks[3]}\n\n${blocks[4]}\n`)
    e.moveBlock(startOf(e, 3), 1)
    expect(e.markdown()).toBe(`${blocks[0]}\n\n${blocks[2]}\n\n${blocks[1]}\n\n${blocks[4]}\n\n${blocks[3]}\n`)
    // Back where they were: the file as it was.
    e.moveBlock(startOf(e, 4), -1)
    e.moveBlock(startOf(e, 1), 1)
    expect(e.markdown()).toBe(SRC)
  })

  it('the first block does not move up, nor the last one down', async () => {
    const e = make()
    await e.load(SRC)
    const changes = vi.fn()
    e.view!.setProps({ dispatchTransaction: (tr) => (tr.docChanged && changes(), e.view!.updateState(e.view!.state.apply(tr))) })
    e.moveBlock(0, -1)
    e.moveBlock(startOf(e, 4), 1)
    expect(changes).not.toHaveBeenCalled()
    expect(e.markdown()).toBe(SRC)
  })

  it('a moved block takes the cursor along', async () => {
    const e = make()
    await e.load(SRC)
    const v = e.view!
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, startOf(e, 2) + 3)))
    e.moveBlock(v.state.selection.from, -1)
    expect(v.state.selection.$from.index(0)).toBe(1)
  })

  it('a duplicated block is written from its own source; a deleted one is gone', async () => {
    const e = make()
    await e.load(SRC)
    e.duplicateBlock(startOf(e, 1))
    expect(e.markdown()).toBe(`${blocks[0]}\n\n${blocks[1]}\n\n${blocks[1]}\n\n${blocks[2]}\n\n\n${blocks[3]}\n\n${blocks[4]}\n`)
    e.deleteBlock(startOf(e, 1))
    e.deleteBlock(startOf(e, 1))
    expect(e.markdown()).toBe(`${blocks[0]}\n\n${blocks[2]}\n\n\n${blocks[3]}\n\n${blocks[4]}\n`)
  })
})

describe('table commands', () => {
  const TABLE = '| A | B |\n| :- | -: |\n| 1 | 2 |\n| 3 | 4 |\n'
  /** The cursor into the cell holding `text`. */
  const into = (e: DocEngine, text: string) => {
    const v = e.view!
    let at = -1
    v.state.doc.descendants((n, pos) => {
      if (at < 0 && n.isText && n.text === text) at = pos
    })
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, at)))
  }
  // An edited table is written by the serializer (cells padded to the column); a new column takes its neighbour's alignment.
  const ROW = '| A  |  B |\n| :- | -: |\n| 1  |  2 |\n|    |    |\n| 3  |  4 |\n'
  const COL = '| A  |    |  B |\n| :- | :- | -: |\n| 1  |    |  2 |\n| 3  |    |  4 |\n'
  const cases: [Parameters<DocEngine['table']>[0], string, string][] = [
    ['rowAbove', '3', ROW],
    ['rowBelow', '1', ROW],
    ['colLeft', 'B', COL],
    ['colRight', '1', COL],
    ['deleteRow', '1', '| A  |  B |\n| :- | -: |\n| 3  |  4 |\n'],
    ['deleteCol', '1', '|  B |\n| -: |\n|  2 |\n|  4 |\n'],
    ['deleteTable', '4', 'Before\n']
  ]
  for (const [action, cell, want] of cases)
    it(`each table action gives the Markdown expected: ${action}`, async () => {
      const e = make()
      await e.load(action === 'deleteTable' ? `Before\n\n${TABLE}` : TABLE)
      into(e, cell)
      e.table(action)
      expect(e.markdown()).toBe(want)
    })

  it('no row goes above the header, and the header row is not deleted alone', async () => {
    const e = make()
    await e.load(TABLE)
    into(e, 'A')
    e.table('rowAbove')
    e.table('deleteRow')
    expect(e.markdown()).toBe(TABLE)
  })
})
