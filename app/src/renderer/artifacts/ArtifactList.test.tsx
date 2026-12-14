import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderTab, type TabContext } from '../pane/renderers'
import type { PaneTab } from '../pane/store'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { ArtifactList, artifactTab } from './ArtifactList'
import type { Artifact } from './extract'

vi.mock('../viewers/highlight', () => ({ highlight: () => new Promise(() => {}) }))

function host(): PaneHost {
  return { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
}

const HTML = '<!doctype html><h1>Hello</h1><script>document.title = "x"</script>'
const artifacts: Artifact[] = [
  { key: 'file:/Users/me/a.md', kind: 'file', title: 'a.md', path: '/Users/me/a.md', messageId: 'm1', sessionId: 's1', sessionTitle: 'First' },
  { key: 'url:http://localhost:5173/', kind: 'url', title: 'localhost:5173', url: 'http://localhost:5173/', messageId: 'm1', sessionId: 's1', sessionTitle: 'First' },
  { key: 'code:m2:0', kind: 'html', title: 'HTML · 15 line', code: HTML, language: 'html', messageId: 'm2', sessionId: 's2', sessionTitle: 'Second' },
  { key: 'code:m2:1', kind: 'code', title: 'TS · 20 line', code: 'const a = 1\n', language: 'ts', messageId: 'm2', sessionId: 's2', sessionTitle: 'Second' },
  { key: 'url:https://example.com/doc', kind: 'url', title: 'example.com/doc', url: 'https://example.com/doc', messageId: 'm1', sessionId: 's1', sessionTitle: 'First' },
  { key: 'image:/Users/me/k.png', kind: 'image', title: 'k.png', path: '/Users/me/k.png', messageId: 'm2', sessionId: 's2', sessionTitle: 'Second' }
]

const ctx: TabContext = { items: [], close: vi.fn(), retitle: vi.fn(), retarget: vi.fn() }

test('artifact list click opens pane tab; html snippet renders in sandboxed srcdoc iframe', async () => {
  window.nisso = { openExternal: vi.fn(async () => {}) } as unknown as typeof window.nisso
  const h = host()
  render(
    <PaneHostProvider value={h}>
      <ArtifactList artifacts={artifacts} />
    </PaneHostProvider>
  )
  // Grouped by kind, in a fixed order.
  expect(screen.getAllByRole('heading').map((x) => x.textContent)).toEqual(['Files', 'Images', 'Links', 'HTML', 'Code'])
  await userEvent.click(screen.getByRole('button', { name: /a\.md/ }))
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'file', path: '/Users/me/a.md', title: 'a.md' }, { newColumn: false })
  fireEvent.click(screen.getByRole('button', { name: /localhost:5173/ }), { metaKey: true })
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'url', url: 'http://localhost:5173/', title: 'localhost:5173' }, { newColumn: true })
  await userEvent.click(screen.getByRole('button', { name: /example\.com\/doc/ }))
  expect(window.nisso.openExternal).toHaveBeenCalledWith('https://example.com/doc')
  expect(h.open).toHaveBeenCalledTimes(2)
  await userEvent.click(screen.getByRole('button', { name: /k\.png/ }))
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'file', path: '/Users/me/k.png', title: 'k.png' }, { newColumn: false })
  await userEvent.click(screen.getByRole('button', { name: /HTML · 15 line/ }))
  const tab = (h.open as ReturnType<typeof vi.fn>).mock.lastCall![0]
  expect(tab).toEqual({ kind: 'snippet', title: 'HTML · 15 line', code: HTML, language: 'html' })

  const shown = render(<>{renderTab({ ...tab, id: 't1' } as PaneTab, ctx)}</>)
  const frame = shown.container.querySelector('iframe')!
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
  expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin')
  expect(frame).toHaveAttribute('srcdoc', HTML)
  expect(within(shown.container).getByText('Preview, run in isolation')).toBeInTheDocument()
  shown.unmount()

  await userEvent.click(screen.getByRole('button', { name: /TS · 20 line/ }))
  const code = (h.open as ReturnType<typeof vi.fn>).mock.lastCall![0]
  const codeTab = render(<>{renderTab({ ...code, id: 't2' } as PaneTab, ctx)}</>)
  expect(codeTab.container.querySelector('iframe')).toBeNull()
  expect(within(codeTab.container).getByTestId('code-view')).toHaveTextContent('const a = 1')
})

test('onOpen overrides the pane, and session grouping uses session titles', async () => {
  const onOpen = vi.fn()
  render(<ArtifactList artifacts={artifacts} groupBy="session" onOpen={onOpen} />)
  expect(screen.getAllByRole('heading').map((x) => x.textContent)).toEqual(['First', 'Second'])
  await userEvent.click(screen.getByRole('button', { name: /a\.md/ }))
  expect(onOpen).toHaveBeenCalledWith(artifacts[0], { newColumn: false })
})

test('image tab renders the data url', () => {
  const shown = render(<>{renderTab({ id: 't', kind: 'image', title: 'picture.png', dataUrl: 'data:image/png;base64,AAAA' }, ctx)}</>)
  expect(shown.container.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,AAAA')
  expect(screen.getByText('picture.png')).toBeInTheDocument()
})

test('artifactTab: only a local url becomes a url tab', () => {
  const url = (u: string): Artifact => ({ key: `url:${u}`, kind: 'url', title: u, url: u, messageId: 'm' })
  expect(artifactTab(url('http://localhost:5173/'))).toEqual({ kind: 'url', url: 'http://localhost:5173/', title: 'localhost:5173' })
  expect(artifactTab(url('https://localhost:8443/a'))).toEqual({ kind: 'url', url: 'https://localhost:8443/a', title: 'localhost:8443/a' })
  expect(artifactTab(url('https://example.com/doc'))).toBeNull()
  expect(artifactTab(url('http://localhost.evil.com/'))).toBeNull()
})
