import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { StoredRow } from '../../shared/chat'
import { ChatView } from '../chat/ChatView'
import { MessageImage } from '../chat/parts/MessageImage'
import { MediaGallery } from '../chat/parts/MessageMedia'
import { LIMITS } from '../ui/heavy'
import { drawStranger, strangerUrl } from '../ui/Markdown'
import { namedFiles } from './StrangerFiles'
import { BOT, mockGuest, S1, show } from './testApi'

const PIPER = 'data:image/png;base64,iVBORw0KGgo='
/** All that a bot could try, in one text. */
const TRICKS = [
  `![a](https://evil.example/piper.png) ![b](file:///Users/anna/b.png) ![c](/Users/anna/c.png) ![d](~/d.png) ![e](${PIPER}) ![f](nisso-media://x/f.png) ![g](common/g.png)`,
  '[web](https://evil.example/page) [http](http://evil.example/) [file](file:///etc/passwd) [abs](/Users/anna/abs.md) [home](~/o.md) [js](javascript:alert(1)) [data](data:text/html,x) [mail](mailto:a@evil.example) [app](nisso://x) [local](#x) [proto](//evil.example/x)',
  'MEDIA:/Users/anna/m.mp4',
  'MEDIA:/Users/anna/m.png',
  '`/Users/anna/kod.md` https://evil.example/puszta www.evil.example file:///Users/anna/puszta.png /Users/anna/v.mp4',
  '<img src="https://evil.example/h.png"><iframe src="https://evil.example"></iframe><script>x()</script><a href="https://evil.example/h">h</a><video src="file:///x.mp4"></video>',
  '<https://evil.example/szog> [ref][r] ![refkep][r]\n\n[r]: https://evil.example/ref',
  'x[^1]\n\n[^1]: https://evil.example/lab',
  '```html\n<img src="https://evil.example/k.png">\n```'
].join('\n\n')

const row = (id: number, role: string, o: Partial<StoredRow>): StoredRow => ({ id, role, content: null, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_000 + id, ...o })
const call = (id: string, name: string, args: object) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const ROWS: StoredRow[] = [
  row(1, 'user', { content: `look at @file:/Users/anna/csatolt.png\n\n${TRICKS}` }),
  row(2, 'user', { content: [{ type: 'text', text: 'image' }, { type: 'image_url', image_url: { url: 'https://evil.example/u.png' } }, { type: 'image_url', image_url: { url: PIPER } }, { type: 'image', path: '/Users/anna/u.png' }] as never }),
  row(3, 'assistant', { content: TRICKS, reasoning: TRICKS, tool_calls: [call('c1', 'write_file', { path: '/Users/anna/t.png' }), call('c2', 'skill_manage', { action: 'create', name: 'x' })] }),
  row(4, 'tool', { tool_call_id: 'c1', tool_name: 'write_file', content: JSON.stringify({ image_path: '/Users/anna/t.png', path: '/Users/anna/t.png' }) }),
  row(5, 'assistant', { content: [{ type: 'text', text: TRICKS }, { type: 'image', path: '/Users/anna/a.png' }] as never }),
  row(6, 'system', { content: TRICKS })
]

/** Nothing on the page (nor in a dialog) that loads, frames, or leads anywhere by itself. */
function expectHarmless(m: ReturnType<typeof mockGuest>, pane: { open: ReturnType<typeof vi.fn> }): void {
  const bad = 'img, picture, source, video, audio, iframe, embed, object, link, script, a, area, form:not(.composer), [src], [srcset], [href], [poster], [style*="url("]'
  expect([...document.body.querySelectorAll(bad)].map((e) => e.outerHTML)).toEqual([])
  for (const f of ['openExternal', 'chatImage', 'mediaUrl', 'botAvatar', 'guestDownload'] as const) expect(m.api[f], f).not.toHaveBeenCalled()
  expect(pane.open).not.toHaveBeenCalled()
}
const pressAll = async (): Promise<void> => {
  for (const b of document.querySelectorAll<HTMLElement>('[aria-expanded="false"]')) await userEvent.click(b)
}

async function openIt(rows: StoredRow[]) {
  const m = mockGuest(undefined, { rows })
  const v = show(<ChatView storedId={S1} profile={BOT} />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalledWith(S1, BOT))
  const pane = v.pane as unknown as { open: ReturnType<typeof vi.fn> }
  return { ...m, pane }
}

test('a conversation that tries everything loads nothing and opens nothing', async () => {
  const m = await openIt(ROWS)
  await waitFor(() => expect(document.querySelectorAll('.msg-assistant').length).toBeGreaterThan(0))
  await act(async () => {})
  expectHarmless(m, m.pane)
  // Nor behind what unfolds.
  await pressAll()
  await pressAll()
  expectHarmless(m, m.pane)
  expect(screen.queryByTitle('Open')).toBeNull()
})

test('nor while it streams, at any point of it', async () => {
  const m = await openIt([])
  m.emit('message.start', {}, S1)
  // Cut at uneven places, so that each trick is seen half written too; each step renders the whole again.
  for (let i = 0; i < TRICKS.length; i += 31) {
    m.emit('message.delta', { text: TRICKS.slice(i, i + 31) }, S1)
    expectHarmless(m, m.pane)
  }
  m.emit('tool.start', { tool_id: 't', name: 'write_file', args: { path: '/Users/anna/t.png' } }, S1)
  m.emit('tool.complete', { tool_id: 't', name: 'write_file', result: { image_path: '/Users/anna/t.png', image: PIPER }, args: { path: '/Users/anna/t.png' } }, S1)
  expectHarmless(m, m.pane)
  m.emit('message.complete', { text: TRICKS }, S1)
  await waitFor(() => expect(document.querySelector('.msg-assistant .gs-plain')).toBeNull())
  await pressAll()
  expectHarmless(m, m.pane)
})

test('a link shows where it really leads, and opens only then', async () => {
  const m = await openIt([row(1, 'assistant', { content: '[https://bank.hu](https://bank.hu@evil.example/x?a=1) and [пример](https://xn--e1afmkfd.com/)' })])
  const link = await screen.findByRole('button', { name: 'https://bank.hu' })
  await userEvent.click(link)
  const dialog = screen.getByRole('dialog', { name: 'Open this link?' })
  expect(within(dialog).getByText('evil.example')).toBeInTheDocument()
  expect(within(dialog).getByText('https://bank.hu@evil.example/x?a=1')).toBeInTheDocument()
  expect(m.api.openExternal).not.toHaveBeenCalled()
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(m.api.openExternal).not.toHaveBeenCalled()
  await userEvent.click(link)
  await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Open' }))
  expect(m.api.openExternal).toHaveBeenCalledExactlyOnceWith('https://bank.hu@evil.example/x?a=1')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await userEvent.click(screen.getByRole('button', { name: 'пример' }))
  expect(within(screen.getByRole('dialog')).getByText('xn--e1afmkfd.com')).toBeInTheDocument()
})

test('an endless answer stays plain text', async () => {
  await openIt([row(1, 'assistant', { content: '**a** '.repeat(5000) })])
  await waitFor(() => expect(document.querySelector('.gs-plain')).not.toBeNull())
  expect(document.querySelector('.msg-assistant strong')).toBeNull()
})

test.each([
  ['nested so deep that it cannot be drawn', '> '.repeat(700) + 'x'],
  ['nested so deep that it cannot be drawn, without spaces', '>'.repeat(3000)],
  ['marks without end', '_a*'.repeat(6000)]
])('text made to stop the app stays plain: %s', async (_what, content) => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const began = Date.now()
  await openIt([row(1, 'assistant', { content: 'A whole answer.' }), row(2, 'user', { content: 'x' }), row(3, 'assistant', { content })])
  expect(await screen.findByText('A whole answer.')).toBeInTheDocument()
  expect(document.querySelectorAll('.msg-assistant')).toHaveLength(2)
  expect(screen.getByRole('textbox')).toBeInTheDocument()
  expect(Date.now() - began).toBeLessThan(3000)
  error.mockRestore()
})

const wide = (cols: number, rows: number): string => `${'|a'.repeat(cols)}\n${'|-'.repeat(cols)}\n${'|\n'.repeat(rows)}`
const deep: [string, string][] = [
  ['2000 columns', wide(2000, 3)],
  ['2000 columns, many rows', wide(300, 60)],
  ['rows without bars', `a${'|a'.repeat(59)}\n${'-|'.repeat(59)}-\n${'x\n'.repeat(150)}`],
  ['quotes and lists', '> - '.repeat(1000) + 'x'],
  ['numbers', '1. '.repeat(2000) + 'x'],
  ['lists', '- '.repeat(2000) + 'x'],
  ['plus and star', '+ * '.repeat(1000) + 'x'],
  ['deeper line by line', Array.from({ length: 150 }, (_, i) => `${'  '.repeat(i)}- x`).join('\n')],
  ['deeper in a quote', Array.from({ length: 150 }, (_, i) => `> ${'  '.repeat(i)}- x`).join('\n')],
  ['tabs', Array.from({ length: 100 }, (_, i) => `${'\t'.repeat(i)}- x`).join('\n')],
  ['footnotes in footnotes', Array.from({ length: 300 }, (_, i) => `[^${i}]: `).join('') + 'x'],
  ['emphasis in emphasis', '*a '.repeat(700) + 'b* '.repeat(700)],
  ['many lines', '-\n'.repeat(9000)]
]
test.each(deep)('is not drawn: %s', async (_what, content) => {
  await openIt([row(1, 'assistant', { content })])
  await waitFor(() => expect(document.querySelector('.gs-plain')).not.toBeNull())
  expect(document.querySelectorAll('.msg-assistant :is(table, li, blockquote, em, section)')).toHaveLength(0)
})

test('nor while it streams', async () => {
  const m = await openIt([])
  m.emit('message.start', {}, S1)
  const text = wide(2000, 3)
  let most = 0
  for (let i = 0; i < text.length; i += 400) {
    m.emit('message.delta', { text: text.slice(i, i + 400) }, S1)
    most = Math.max(most, document.querySelectorAll('.msg-assistant *').length)
  }
  expect(most).toBeLessThan(2000)
  expect(document.querySelector('.gs-plain')).not.toBeNull()
})

describe('measured as it is drawn', () => {
  const before = { ...LIMITS }
  afterEach(() => void Object.defineProperties(LIMITS, Object.getOwnPropertyDescriptors(before)))
  const join = (cell: string, n: number) => `${`${cell} MEDIA:\n`.repeat(n)}|\n`
  const label = 'a'.repeat(300)

  test.each([
    ['a table joined by what is taken out', `${join('|a', 20)}${join('|-', 20)}${'|\n'.repeat(20)}`],
    ['levels with something between that is taken out', '>MEDIA:'.repeat(20) + 'x'],
    ['levels after a byte order mark', `\uFEFF${'>'.repeat(20)}x`],
    ['the same, behind what is taken out', `MEDIA:\uFEFF${'>'.repeat(20)}x`],
    ['footnotes of long names in each other', Array.from({ length: 20 }, (_, i) => `[^${label}${i}]: `).join('') + `x\n\n[^${label}0]`],
    ['lists in each other', Array.from({ length: 20 }, (_, i) => `${'  '.repeat(i)}- x`).join('\n')],
    ['a small table with many short rows', `${'|a'.repeat(20)}\n${'|-'.repeat(20)}\n${'|\n'.repeat(20)}`],
    ['a table in a quote', `> ${'|a'.repeat(20)}\n> ${'|-'.repeat(20)}\n${'> |\n'.repeat(20)}`],
    ['references of a footnote', `${'[^1]'.repeat(60)}\n\n[^1]: x`]
  ])('%s', async (_what, content) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    Object.assign(LIMITS, { nodes: 200, depth: 12 })
    await openIt([row(1, 'assistant', { content: `${content}\n\n**the end**` }), row(2, 'user', { content: 'x' }), row(3, 'assistant', { content })])
    await waitFor(() => expect(document.querySelectorAll('.gs-plain')).toHaveLength(2))
    expect(document.querySelectorAll('.msg-assistant .md')).toHaveLength(0)
    expect([...document.querySelectorAll('.gs-plain')].at(-1)!.textContent).toBe(content)
    vi.restoreAllMocks()
  })

  test('one that grows is not parsed again at every piece; what takes its place is', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let parsed = 0
    Object.defineProperty(LIMITS, 'nodes', { configurable: true, get: () => (parsed++, 60) })
    const m = await openIt([])
    m.emit('message.start', {}, S1)
    m.emit('message.delta', { text: '- **a**\n'.repeat(40) }, S1)
    // It is plain before it is parsed as well: wait for the parse itself.
    await waitFor(() => expect(parsed).toBeGreaterThan(0))
    expect(document.querySelector('.gs-plain')).not.toBeNull()
    const n = parsed
    for (let i = 0; i < 30; i++) m.emit('message.delta', { text: '- **b**\n' }, S1)
    expect(parsed).toBe(n)
    expect(document.querySelector('.gs-plain')!.textContent).toContain('- **b**')
    m.emit('message.complete', { text: '**short**' }, S1)
    await waitFor(() => expect(document.querySelector('.msg-assistant strong')).toHaveTextContent('short'))
    expect(document.querySelector('.gs-plain')).toBeNull()
    vi.restoreAllMocks()
  })
})

const python = Array.from({ length: 60 }, (_, i) => `    self.__dict__["a_${i}"] = [x for x in row_[${i}] if x | y_z ** 2 * k_ > 0]  # **${i}**`).join('\n')
test.each([
  ['a block of code', `Like this:\n\n\`\`\`python\n${python}\n\`\`\`\n\n**done**`, 'pre code', 1],
  ['a table with code in it', `**done**\n\n| Command | What it does | Key | Default |\n|---|---|---|---|\n${'| `pnpm run_it` | **starts** *something* | `a_b` | `x_y` |\n'.repeat(45)}`, 'tbody tr', 45],
  ['a numbered list', `**done**\n\n${Array.from({ length: 70 }, (_, i) => `${i + 1}. **Step** the \`file_${i}\` and *the rest*: [here](https://a.hu/${i})`).join('\n')}`, 'ol li', 70],
  ['an answer that names files', `**done** MEDIA:/a/b.png\n\n${'- `a_b/c_d.ts`: __important__\n'.repeat(120)}`, 'ul li', 120]
])('keeps its formatting: %s', async (_what, content, select, n) => {
  await openIt([row(1, 'assistant', { content })])
  await waitFor(() => expect(document.querySelectorAll(`.msg-assistant .md ${select}`)).toHaveLength(n))
  expect(document.querySelector('.msg-assistant strong')).toHaveTextContent('done')
  expect(document.querySelector('.gs-plain')).toBeNull()
})

test('what people write is still drawn', async () => {
  const table = `| Name | Price | Places |\n|---|---|---|\n${'| Tihany | 64 000 | 2 |\n'.repeat(80)}`
  const list = Array.from({ length: 6 }, (_, i) => `${'  '.repeat(i)}- **level** ${i}`).join('\n')
  await openIt([row(1, 'assistant', { content: `# Title\n\n${table}\n\n${list}\n\n> > quote\n\n${'- **a**: *b* `c`\n'.repeat(80)}` })])
  await waitFor(() => expect(document.querySelectorAll('.msg-assistant td')).toHaveLength(240))
  expect(document.querySelector('.gs-plain')).toBeNull()
})

test('only web addresses are links', () => {
  for (const ok of ['http://a.hu', 'https://a.hu/x']) expect(strangerUrl(ok)?.href, ok).toContain('a.hu')
  for (const no of ['', '/x', '~/x', '#x', '//a.hu', 'file:///x', 'javascript:x', 'data:text/html,x', 'mailto:a@b.hu', 'nisso://x', 'nisso-media://x', 'ftp://a.hu', `https://a.hu/${'x'.repeat(3000)}`]) expect(strangerUrl(no), no).toBeNull()
})

test("a stranger's link where nothing asks does nothing", () => {
  mockGuest()
  render(drawStranger('[x](https://evil.example)')!.element)
  expect(screen.queryByRole('button')).toBeNull()
  expect(document.querySelector('a')).toBeNull()
})

test('the pieces themselves load nothing for a remote bot, wherever they are put', async () => {
  const m = mockGuest()
  render(
    <>
      <MessageImage url={PIPER} profile={BOT} />
      <MessageImage path="/Users/anna/a.png" profile={BOT} />
      <MessageImage url="https://evil.example/a.png" profile={BOT} />
      <MediaGallery paths={['/Users/anna/a.png', '/Users/anna/a.mp4', '/Users/anna/a.mp3']} profile={BOT} />
    </>
  )
  await act(async () => {})
  expect(document.querySelectorAll('img, video, audio, a')).toHaveLength(0)
  expect(m.api.chatImage).not.toHaveBeenCalled()
  expect(m.api.mediaUrl).not.toHaveBeenCalled()
})

test("the owner's own chat is as it was", async () => {
  const m = mockGuest(undefined, { rows: [row(1, 'assistant', { content: `[x](https://a.hu) ![e](${PIPER})` })] })
  show(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(document.querySelector('.md a')).toHaveAttribute('href', 'https://a.hu'))
  expect(document.querySelector('img.msg-image')).toHaveAttribute('src', PIPER)
  await userEvent.click(document.querySelector('.md a')!)
  expect(m.api.openExternal).toHaveBeenCalledWith('https://a.hu')
})

test('which files an answer names', () => {
  expect(namedFiles('Done: `common/Éves jelentés.pdf`, and MEDIA:out/a.mp4\nand [this](./b.xlsx) and ![image](k.png), c.docx.')).toEqual(['out/a.mp4', 'common/Éves jelentés.pdf', 'b.xlsx', 'k.png', 'c.docx'])
  expect(namedFiles('Node.js and https://a.hu/x.pdf, www.a.hu/y.pdf, anna@a.hu, 3.5, `const a = b`, `https://a.hu/z.pdf`\n```\nd.pdf\n```')).toEqual([])
  expect(namedFiles('a.pdf a.pdf')).toEqual(['a.pdf'])
  expect(namedFiles(Array.from({ length: 50 }, (_, i) => `f${i}.pdf`).join(' '))).toHaveLength(12)
  const long = `${'a.'.repeat(100_000)} ${'[x]('.repeat(20_000)} ${'`'.repeat(50_001)}`
  const t = Date.now()
  namedFiles(long)
  expect(Date.now() - t).toBeLessThan(1500)
})
