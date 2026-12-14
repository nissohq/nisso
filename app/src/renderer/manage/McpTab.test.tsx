import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { McpServer } from '../../shared/admin'
import type { NissoApi } from '../../shared/ipc'
import { ManagedProfileContext } from './ManagedProfile'
import { McpTab } from './McpTab'

const srv = (name: string, extra: Partial<McpServer> = {}): McpServer => ({
  name, transport: 'stdio', url: null, command: `npx ${name}`, enabled: true, tools: { include: ['a_tool', 'b_tool'], exclude: [] }, source: 'config', plugin: null, ...extra
})
const SERVERS = [
  srv('files'),
  srv('web', { transport: 'http', url: 'https://x.test/mcp', command: null, tools: null, enabled: false }),
  srv('kanban', { source: 'plugin', plugin: 'kanban', tools: { include: ['k1'], exclude: [] } })
]

function mount(over: Record<string, unknown> = {}) {
  const api = { adminMcpServers: vi.fn(async () => SERVERS), adminSetMcpEnabled: vi.fn(async () => {}), ...over }
  window.nisso = api as unknown as NissoApi
  render(<McpTab />)
  return api
}

test('lists servers with tool counts', async () => {
  mount()
  expect(await screen.findByText('files')).toBeInTheDocument()
  expect(screen.getByText('npx files')).toBeInTheDocument()
  expect(screen.getByText('https://x.test/mcp')).toBeInTheDocument()
  expect(screen.getAllByText('stdio')).toHaveLength(2)
  expect(screen.getByText('http')).toBeInTheDocument()
  expect(screen.getByText('2 tools')).toBeInTheDocument()
  expect(screen.getByText('all')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /files/ }))
  expect(screen.getByText('Allowed:')).toBeInTheDocument()
  expect(screen.getByText('a_tool')).toBeInTheDocument()
  expect(screen.getByText('b_tool')).toBeInTheDocument()
})

test('exclude filter shows the excluded count and the excluded names', async () => {
  mount({
    adminMcpServers: vi.fn(async () => [
      srv('gh', { tools: { include: null, exclude: ['delete_repo', 'push_*'] } }),
      srv('none', { tools: { include: [], exclude: ['x'] } })
    ])
  })
  expect(await screen.findByText('excluded: 2')).toBeInTheDocument()
  // include wins over exclude, even when empty
  expect(screen.getByText('0 tools')).toBeInTheDocument()
  expect(screen.queryByText('all')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /gh/ }))
  expect(screen.getByText('Excluded:')).toBeInTheDocument()
  expect(screen.getByText('delete_repo')).toBeInTheDocument()
  expect(screen.getByText('push_*')).toBeInTheDocument()
  expect(screen.queryByText('Allowed:')).toBeNull()
})

test('toggle calls adminSetMcpEnabled and shows next-session note', async () => {
  const api = mount()
  expect(await screen.findByText('Applies to new sessions.')).toBeInTheDocument()
  expect(screen.getAllByText('Applies to new sessions.')).toHaveLength(1)
  const sw = screen.getByRole('switch', { name: 'Enabled: files' })
  fireEvent.click(sw)
  expect(sw).toHaveAttribute('aria-checked', 'false')
  expect(api.adminSetMcpEnabled).toHaveBeenCalledWith('files', false, 'default')
  await act(async () => {})
  api.adminSetMcpEnabled.mockRejectedValueOnce(new Error("Error invoking remote method 'x': Error: [http] did not work"))
  fireEvent.click(screen.getByRole('switch', { name: 'Enabled: web' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('did not work')
  expect(screen.getByRole('switch', { name: 'Enabled: web' })).toHaveAttribute('aria-checked', 'false')
})

test('plugin servers show label instead of toggle', async () => {
  mount()
  await screen.findByText('kanban')
  expect(screen.getByText('Managed by a plugin')).toBeInTheDocument()
  expect(screen.queryByRole('switch', { name: 'Enabled: kanban' })).toBeNull()
  expect(screen.getAllByRole('switch')).toHaveLength(2)
})

test('failed list shows Unavailable.', async () => {
  mount({ adminMcpServers: vi.fn().mockRejectedValue(new Error('down')) })
  await waitFor(() => expect(screen.getByText('Unavailable.')).toBeInTheDocument())
})

function mountProfiles(api: Record<string, unknown>) {
  window.nisso = api as unknown as NissoApi
  const ui = (profile: string) => (
    <ManagedProfileContext.Provider value={{ profile, setProfile: () => {} }}>
      <McpTab />
    </ManagedProfileContext.Provider>
  )
  const view = render(ui('default'))
  return (p: string) => view.rerender(ui(p))
}

test('profile switch makes the old rows unclickable', async () => {
  const setEnabled = vi.fn(async () => {})
  const adminMcpServers = vi.fn((p: string) => (p === 'default' ? Promise.resolve(SERVERS) : new Promise<McpServer[]>(() => {})))
  const setProfile = mountProfiles({ adminMcpServers, adminSetMcpEnabled: setEnabled })
  await screen.findByRole('switch', { name: 'Enabled: files' })
  setProfile('bot')
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByText('files')).toBeNull()
  expect(setEnabled).not.toHaveBeenCalled()
})

test('a failed toggle after a profile switch does not touch the new list', async () => {
  let fail!: (e: Error) => void
  const setEnabled = vi.fn(() => new Promise<void>((_, rej) => (fail = rej)))
  const setProfile = mountProfiles({ adminMcpServers: vi.fn(async () => SERVERS), adminSetMcpEnabled: setEnabled })
  fireEvent.click(await screen.findByRole('switch', { name: 'Enabled: files' }))
  setProfile('bot')
  expect(await screen.findByRole('switch', { name: 'Enabled: files' })).toHaveAttribute('aria-checked', 'true')
  await act(async () => fail(new Error('[http] x')))
  expect(screen.getByRole('switch', { name: 'Enabled: files' })).toHaveAttribute('aria-checked', 'true')
  expect(screen.queryByRole('alert')).toBeNull()
})

test('the switch is disabled while its write is pending', async () => {
  let done!: () => void
  const setEnabled = vi.fn(() => new Promise<void>((res) => (done = res)))
  mount({ adminSetMcpEnabled: setEnabled })
  const sw = await screen.findByRole('switch', { name: 'Enabled: files' })
  fireEvent.click(sw)
  expect(sw).toBeDisabled()
  fireEvent.click(sw)
  expect(setEnabled).toHaveBeenCalledTimes(1)
  await act(async () => done())
  expect(sw).toBeEnabled()
})

test('a null list (fallback handlers) shows Unavailable., not No MCP servers.', async () => {
  mount({ adminMcpServers: vi.fn(async () => null) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
  expect(screen.queryByText('No MCP servers.')).toBeNull()
})

test('with a paired VPS (§9): each server gets "Only on this Mac", suggestions are named, the toggle sets the place', async () => {
  const places = [
    { server: 'files', macOnly: false, suggested: true },
    { server: 'web', macOnly: false, suggested: false }
  ]
  const api = {
    adminMcpServers: vi.fn(async () => SERVERS),
    adminSetMcpEnabled: vi.fn(async () => {}),
    docToolsEnabled: vi.fn(async () => true),
    syncStatus: vi.fn(async () => ({ paired: true, here: 'mac', reachable: true, skew: null, lastContact: 1, clockOffset: 0, configSync: true })),
    syncMcpPlaces: vi.fn(async () => places),
    syncSetMcpPlace: vi.fn(async () => {
      places[0] = { server: 'files', macOnly: true, suggested: false }
    })
  }
  window.nisso = api as unknown as NissoApi
  render(<McpTab cards />)
  expect(await screen.findByText('These look like they need the Mac: files. Turn on "Only on this Mac" for them.')).toBeInTheDocument()
  const toggle = screen.getByRole('switch', { name: 'Only on this Mac: files' })
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  fireEvent.click(toggle)
  await waitFor(() => expect(api.syncSetMcpPlace).toHaveBeenCalledWith('default', 'files', true))
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Only on this Mac: files' })).toHaveAttribute('aria-checked', 'true'))
  // a plugin's server has no placement row
  expect(screen.queryByRole('switch', { name: 'Only on this Mac: kanban' })).toBeNull()
})

test('without a paired VPS the bot MCP list has no placement switches', async () => {
  window.nisso = { adminMcpServers: vi.fn(async () => SERVERS), adminSetMcpEnabled: vi.fn(), docToolsEnabled: vi.fn(async () => true), syncMcpPlaces: vi.fn(async () => []), syncStatus: vi.fn(async () => ({ paired: false })) } as unknown as NissoApi
  render(<McpTab cards />)
  expect(await screen.findByText('files')).toBeInTheDocument()
  expect(screen.queryByRole('switch', { name: /Only on this Mac/ })).toBeNull()
})
