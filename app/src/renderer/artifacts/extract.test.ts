import type { ChatMessage, Part } from '../chat/model'
import { extractArtifacts } from './extract'

const lines = (n: number, prefix = 'sor') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join('\n')

function asst(id: string, parts: Part[]): ChatMessage {
  return { id, role: 'assistant', parts, status: 'complete' }
}
const text = (t: string): Part => ({ type: 'text', text: t })
const tool = (name: string, args: Record<string, unknown>, extra: Partial<Extract<Part, { type: 'tool-call' }>> = {}): Part => ({
  type: 'tool-call', toolCallId: `${name}-${JSON.stringify(args)}`, toolName: name, args, argsText: JSON.stringify(args), ...extra
})

test('extracts write_file paths, image paths, localhost urls, long code blocks; dedupes', () => {
  const msgs: ChatMessage[] = [
    { id: 'u1', role: 'user', parts: [text('Write the /Users/me/request.md file')], status: 'complete' },
    asst('a1', [
      tool('write_file', { path: '/Users/me/DEV/app/index.html', content: '<p>x</p>' }),
      tool('patch', { file_path: '~/DEV/app/main.ts' }),
      tool('read_file', { path: '/Users/me/read.md' }),
      tool('vision_analyze', {}, { imagePath: '/Users/me/picture.png' }),
      tool('browser_screenshot', {}, { result: JSON.stringify({ image_path: '/tmp/shot.png' }) }),
      text(
        [
          'Done: http://localhost:5173/ and http://127.0.0.1:9119/api, the docs https://example.com/doc.',
          'Ne: http://example.com/not-secure and mailto:a@b.hu',
          'The report is here: /Users/me/Documents/report-w47.md, the picture `~/Pictures/a.png`.',
          'Not a file: /Users/me/folder and /Users/me/unknown.qqq',
          '```html',
          lines(15, '<p>'),
          '```',
          '```ts',
          lines(20),
          '```'
        ].join('\n')
      )
    ]),
    asst('a2', [
      tool('write_file', { path: '/Users/me/DEV/app/index.html' }),
      text('Again: http://localhost:5173/ and /Users/me/Documents/report-w47.md.')
    ])
  ]
  const arts = extractArtifacts(msgs)
  expect(arts.map((a) => a.key)).toEqual([
    'file:/Users/me/DEV/app/index.html',
    'file:~/DEV/app/main.ts',
    'image:/Users/me/picture.png',
    'image:/tmp/shot.png',
    'url:http://localhost:5173/',
    'url:http://127.0.0.1:9119/api',
    'url:https://example.com/doc',
    'file:/Users/me/Documents/report-w47.md',
    'file:~/Pictures/a.png',
    'code:a1:0',
    'code:a1:1'
  ])
  const byKey = Object.fromEntries(arts.map((a) => [a.key, a]))
  expect(byKey['file:/Users/me/DEV/app/index.html']).toMatchObject({ kind: 'file', title: 'index.html', path: '/Users/me/DEV/app/index.html', messageId: 'a1' })
  expect(byKey['image:/Users/me/picture.png']).toMatchObject({ kind: 'image', path: '/Users/me/picture.png', title: 'picture.png' })
  expect(byKey['url:http://localhost:5173/']).toMatchObject({ kind: 'url', url: 'http://localhost:5173/' })
  expect(byKey['code:a1:0']).toMatchObject({ kind: 'html', language: 'html', code: lines(15, '<p>') + '\n' })
  expect(byKey['code:a1:1']).toMatchObject({ kind: 'code', language: 'ts' })
  expect(byKey['code:a1:1'].title).toContain('20 lines')
})

test('short code blocks are ignored', () => {
  const msgs = [asst('a1', [text(['```js', lines(14), '```', '', '```', lines(3), '```'].join('\n'))])]
  expect(extractArtifacts(msgs)).toEqual([])
})

test('code block indexes count every fenced block, and a path inside a code block is not a file artifact', () => {
  const msgs = [asst('m', [text(['```', 'short', '```', '```py', lines(16, '/Users/me/x.py'), '```'].join('\n'))])]
  expect(extractArtifacts(msgs).map((a) => a.key)).toEqual(['code:m:1'])
})

/** A message whose `parts` reads are counted: a re-scan reads them, a cache hit does not. */
function counted(m: ChatMessage): { m: ChatMessage; reads: () => number } {
  let n = 0
  const parts = m.parts
  const out = { ...m }
  Object.defineProperty(out, 'parts', { get: () => (n++, parts), enumerable: true, configurable: true })
  return { m: out, reads: () => n }
}

test('streaming a delta re-scans only the last message; artifacts stay deduped across messages', () => {
  const first = counted(asst('a1', [text('Itt: http://localhost:5173/ and /Users/me/a.md')]))
  const second = counted(asst('a2', [text('Megint http://localhost:5173/ and /Users/me/b.md')]))
  const before = extractArtifacts([first.m, second.m])
  expect(before.map((a) => a.key)).toEqual(['url:http://localhost:5173/', 'file:/Users/me/a.md', 'file:/Users/me/b.md'])
  const r1 = first.reads()

  // A delta: applyEvent copies only the pending (last) message; the first keeps its identity.
  const pending: ChatMessage = { id: 'a2', role: 'assistant', parts: [text('Megint http://localhost:5173/ and /Users/me/b.md, meg /Users/me/c.md')], status: 'pending' }
  const r2 = second.reads()
  const after = extractArtifacts([first.m, pending])
  expect(first.reads()).toBe(r1)
  expect(after.map((a) => a.key)).toEqual(['url:http://localhost:5173/', 'file:/Users/me/a.md', 'file:/Users/me/b.md', 'file:/Users/me/c.md'])
  // Same array again: nothing is re-scanned.
  extractArtifacts([first.m, second.m])
  expect(first.reads()).toBe(r1)
  expect(second.reads()).toBe(r2)
})

test('code blocks get a label: file name from the fence info or first comment, html title, heading, first line', () => {
  const body = (first: string) => [first, ...Array.from({ length: 16 }, (_, i) => `x ${i}`)].join('\n')
  const text = (...blocks: string[]) => blocks.join('\n\n')
  const msg = (t: string) => [{ id: 'm1', role: 'assistant' as const, status: 'complete' as const, parts: [{ type: 'text' as const, text: t }] }]
  const arts = extractArtifacts(
    msg(
      text(
        '```ts title="util.ts"\n' + body('const a = 1') + '\n```',
        '```py\n' + body('# app/main.py') + '\n```',
        '```html\n' + body('<title>Calculator</title>') + '\n```',
        '```md\n' + body('# Weekly plan') + '\n```',
        '```json\n' + body('{') + '\n```'
      )
    ) as never
  )
  expect(arts.map((a) => a.label)).toEqual(['util.ts', 'app/main.py', 'Calculator', 'Weekly plan', 'x 10'])
  expect(arts[4].title).toContain('JSON')
})

test('artifactTitle: one name for the chat panel and Published apps (label, else html <title>, else the generic title)', async () => {
  const { artifactTitle } = await import('./extract')
  expect(artifactTitle({ kind: 'code', title: 'SQL · 16 line', label: 'fb-ads-szegmens.sql' })).toBe('fb-ads-szegmens.sql')
  expect(artifactTitle({ kind: 'html', title: 'HTML · 16 line', code: '<title>Campaign plan</title>' })).toBe('Campaign plan')
  expect(artifactTitle({ kind: 'code', title: 'SQL · 16 line' })).toBe('SQL · 16 line')
})
