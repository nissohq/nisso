import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { StoredRow } from '../../shared/chat'
import { PaneHostProvider, type PaneHost } from '../shell/PaneHost'
import { ChatView } from './ChatView'
import { mockChatApi, transcript } from './testApi'

const code = Array.from({ length: 16 }, (_, i) => `<p>${i}</p>`).join('\n')
const rows: StoredRow[] = [
  ...transcript,
  {
    id: 5, role: 'assistant', content: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_030,
    tool_calls: [{ id: 'call_w', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: '/Users/me/DEV/page.html' }) } }]
  },
  { id: 6, role: 'tool', content: 'ok', tool_calls: null, tool_name: 'write_file', tool_call_id: 'call_w', timestamp: 1_700_000_031 },
  {
    id: 7, role: 'assistant', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_040,
    content: `Done: [the report](/Users/me/report.md), preview: http://localhost:5173/\n\n\`\`\`html\n${code}\n\`\`\``
  }
]

function host(): PaneHost {
  return { openItem: vi.fn(), openTask: vi.fn(), open: vi.fn(), close: vi.fn(), selectedKey: null }
}

async function openView(h: PaneHost = host()) {
  const m = mockChatApi({ rows })
  render(
    <PaneHostProvider value={h}>
      <ChatView storedId="s1" profile="default" />
    </PaneHostProvider>
  )
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await screen.findByText('Sum up the report!')
  return { ...m, h }
}

test('chat markdown links open in the pane; Cmd+click opens a new column', async () => {
  const { h } = await openView()
  await userEvent.click(screen.getByRole('link', { name: 'the report' }))
  expect(h.open).toHaveBeenCalledWith({ kind: 'file', path: '/Users/me/report.md', title: 'report.md' }, { newColumn: false })
  fireEvent.click(screen.getByRole('link', { name: 'the report' }), { metaKey: true })
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'file', path: '/Users/me/report.md', title: 'report.md' }, { newColumn: true })
})

test('write_file and read_file cards get a Open button that opens a file tab', async () => {
  const { h } = await openView()
  for (const pill of screen.getAllByRole('button', { name: /step/ })) await userEvent.click(pill)
  const buttons = screen.getAllByRole('button', { name: 'Open' })
  expect(buttons).toHaveLength(2) // read_file ~/report-w47.md, write_file /Users/me/DEV/page.html
  await userEvent.click(buttons[1])
  expect(h.open).toHaveBeenCalledWith({ kind: 'file', path: '/Users/me/DEV/page.html', title: 'page.html' }, { newColumn: false })
  // the card itself did not toggle
  expect(screen.getByRole('button', { name: /write_file/ })).toHaveAttribute('aria-expanded', 'false')
})

test('the Artifacts tab lists artifacts; HTML and rows open a preview inside the panel', async () => {
  const { h } = await openView()
  await userEvent.click(await screen.findByRole('button', { name: 'Information' }))
  await userEvent.click(screen.getByRole('tab', { name: /Artifacts 4/ }))
  const panel = screen.getByRole('tabpanel')
  expect(within(panel).getByRole('heading', { name: 'In this conversation' })).toBeInTheDocument()
  expect(within(panel).getByText(/All artifacts under Published apps/)).toBeInTheDocument()
  // HTML is a small card, the others are rows
  await userEvent.click(within(panel).getByRole('button', { name: /<p>0<\/p>/ }))
  expect(h.open).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: /‹ Artifacts/ })).toBeInTheDocument()
  await userEvent.click(within(screen.getByRole('complementary')).getByRole('button', { name: 'Open' }))
  expect(h.open).toHaveBeenCalledWith({ kind: 'snippet', title: 'HTML · 16 lines', code: `${code}\n`, language: 'html' }, { newColumn: false })
  await userEvent.click(screen.getByRole('button', { name: /In a new column/ }))
  expect(h.open).toHaveBeenLastCalledWith({ kind: 'snippet', title: 'HTML · 16 lines', code: `${code}\n`, language: 'html' }, { newColumn: true })
  await userEvent.click(screen.getByRole('button', { name: /‹ Artifacts/ }))
  expect(within(screen.getByRole('tabpanel')).getByRole('heading', { name: 'In this conversation' })).toBeInTheDocument()
})

test('Cmd+click on an artifact still opens a new column directly', async () => {
  const { h } = await openView()
  await userEvent.click(await screen.findByRole('button', { name: 'Information' }))
  await userEvent.click(screen.getByRole('tab', { name: /Artifacts 4/ }))
  fireEvent.click(within(screen.getByRole('tabpanel')).getByRole('button', { name: /report\.md/ }), { metaKey: true })
  expect(h.open).toHaveBeenCalledWith({ kind: 'file', path: '/Users/me/report.md', title: 'report.md' }, { newColumn: true })
})

test('a public url previews with a browser button', async () => {
  const m = mockChatApi({ rows: [...rows, { id: 8, role: 'assistant', content: 'See https://business.facebook.com/settings', tool_calls: null, tool_name: null, tool_call_id: null, timestamp: 1_700_000_050 }] })
  const h = host()
  render(
    <PaneHostProvider value={h}>
      <ChatView storedId="s1" profile="default" />
    </PaneHostProvider>
  )
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await userEvent.click(await screen.findByRole('button', { name: 'Information' }))
  await userEvent.click(screen.getByRole('tab', { name: /Artifacts/ }))
  await userEvent.click(within(screen.getByRole('tabpanel')).getByRole('button', { name: /business\.facebook\.com/ }))
  expect(screen.getByRole('button', { name: 'Open in browser' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /In a new column/ })).toBeNull()
})

test('without artifacts or tasks the info button is still there (Browser and Screen live in the panel), counting 0', async () => {
  const m = mockChatApi()
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await screen.findByText('Sum up the report!')
  expect(screen.getByRole('button', { name: 'Information' })).toHaveTextContent('Info0')
})

test('open in column pops the current session into the pane', async () => {
  const { h } = await openView()
  await userEvent.click(await screen.findByRole('button', { name: 'Open in a column' }))
  expect(h.open).toHaveBeenCalledWith({ kind: 'chat', title: 'Nisso', sessionId: 's1', profile: 'default' }, { newColumn: true })
})

test('no Open lapon button for a chat rendered inside a pane tab', async () => {
  const m = mockChatApi({ rows })
  render(
    <PaneHostProvider value={host()}>
      <ChatView storedId="s1" profile="default" inPane />
    </PaneHostProvider>
  )
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await screen.findByText('Sum up the report!')
  expect(screen.queryByRole('button', { name: 'Open in a column' })).toBeNull()
})

test('no Open lapon button without a pane host', async () => {
  const m = mockChatApi({ rows })
  render(<ChatView storedId="s1" profile="default" />)
  await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
  await screen.findByText('Sum up the report!')
  expect(screen.queryByRole('button', { name: 'Open in a column' })).toBeNull()
})
