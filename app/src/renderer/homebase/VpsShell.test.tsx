import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Peer } from '../../shared/homebase'
import type { NissoApi } from '../../shared/ipc'
import type { ClaudeStatus } from '../../shared/onboarding'
import { App } from '../App'
import { mockChatApi } from '../chat/testApi'
import { useHomeView } from '../machines/store'

const MAC: Peer = { id: 'mac-1', kind: 'mac', name: 'Mac', transport: 'https', url: '', address: null }
const VPS: Peer = { id: 'vps-1', kind: 'vps', name: 'nisso-vps', transport: 'https', url: 'https://203.0.113.7', address: { kind: 'ip', host: '203.0.113.7', port: 443 } }
const OUT: ClaudeStatus = { installed: false, outdated: false, loggedIn: false, plan: '', version: null }

function Show() {
  const h = useHomeView()
  return (
    <button type="button" onClick={() => h.showVps(true)}>
      show
    </button>
  )
}

function mount(o: { paired?: boolean; claude?: ClaudeStatus } = {}) {
  const s = { paired: o.paired ?? true }
  let finish: (v: ClaudeStatus) => void = () => undefined
  const api = Object.assign(mockChatApi({ title: null }).api, {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    bots: vi.fn(async () => []),
    cronJobs: vi.fn(async () => []),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [] as string[] })),
    sessions: vi.fn(async () => []),
    botAvatar: vi.fn(async () => null),
    homebaseInfo: vi.fn(async () => ({ mode: 'builtin', role: 'home', home: MAC, self: MAC, peers: [MAC, VPS], resting: null, moving: null, corrupt: false, homeMode: 'shared' })),
    homebasePeerReachable: vi.fn(async () => true),
    homebaseGuestView: vi.fn(async () => undefined),
    homebaseRebuildVps: vi.fn(async () => void (s.paired = true)),
    syncStatus: vi.fn(async () => ({ active: 'vps', paired: s.paired })),
    syncSetActive: vi.fn(async () => undefined),
    adminProfiles: vi.fn(async () => [{ name: 'a', displayName: 'Anna', provider: 'ollama' }, { name: 'b', displayName: 'Bea', provider: 'anthropic' }]),
    homebaseVpsDevices: vi.fn(async () => []),
    homebaseVpsClaudeStatus: vi.fn(async () => o.claude ?? OUT),
    homebaseVpsClaudeLogin: vi.fn(() => new Promise<ClaudeStatus>((r) => (finish = r))),
    homebaseVpsClaudeCancel: vi.fn(async () => undefined),
    homebaseVpsClaudeCode: vi.fn(async (c: string) => c === 'good#code'),
    homebaseVpsClaudeOpen: vi.fn(async () => true)
  })
  window.nisso = api as unknown as NissoApi
  render(
    <>
      <Show />
      <App />
    </>
  )
  return { api, finish: (v: ClaudeStatus) => finish(v) }
}
const show = async (api: { homebasePeerReachable: unknown }) => {
  await waitFor(() => expect(api.homebasePeerReachable).toHaveBeenCalled())
  fireEvent.click(screen.getByRole('button', { name: 'show' }))
}

test('the VPS on screen: its own sidebar beside its web UI; the settings page takes the web UI away and gives it back', async () => {
  const { api } = mount()
  expect(screen.queryByRole('navigation', { name: 'VPS' })).toBeNull()
  await show(api)
  const nav = within(await screen.findByRole('navigation', { name: 'VPS' }))
  expect(nav.getByRole('button', { name: /^Machine switcher/ })).toBeInTheDocument()
  expect(api.homebaseGuestView).toHaveBeenLastCalledWith(true, 260)
  expect(await nav.findByText(/can't answer here: Anna\./)).toBeInTheDocument()
  fireEvent.click(nav.getByRole('button', { name: 'Connection and settings' }))
  expect(await screen.findByRole('heading', { name: 'Connection and settings' })).toBeInTheDocument()
  expect(api.homebaseGuestView).toHaveBeenLastCalledWith(false)
  expect(screen.queryByRole('button', { name: 'Connect now' })).toBeNull()
  fireEvent.click(nav.getByRole('button', { name: 'Bots and conversations' }))
  expect(api.homebaseGuestView).toHaveBeenLastCalledWith(true, 260)
})

test('without a key the page comes by itself; connecting there brings the bots', async () => {
  const { api } = mount({ paired: false })
  await show(api)
  fireEvent.click(await screen.findByRole('button', { name: 'Connect now' }))
  await waitFor(() => expect(api.homebaseRebuildVps).toHaveBeenCalledWith(true, 'mac'))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Connect now' })).toBeNull())
  await waitFor(() => expect(api.homebaseGuestView).toHaveBeenLastCalledWith(true, 260))
})

test('a failed connection says why and can be tried again', async () => {
  const { api } = mount({ paired: false })
  api.homebaseRebuildVps.mockRejectedValueOnce(new Error('no answer'))
  await show(api)
  fireEvent.click(await screen.findByRole('button', { name: 'Connect now' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('no answer')
  expect(screen.getByRole('button', { name: 'Connect now' })).toBeEnabled()
})

test('the Claude sign-in: the code from the browser is sent, and the page says who is signed in', async () => {
  const m = mount({ paired: false })
  await show(m.api)
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in to Claude' }))
  const code = await screen.findByLabelText('Code from the browser')
  fireEvent.change(code, { target: { value: 'bad' } })
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  fireEvent.change(code, { target: { value: 'good#code' } })
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  expect(await screen.findByText('Checking the code…')).toBeInTheDocument()
  m.finish({ installed: true, outdated: false, loggedIn: true, plan: 'Claude Max', version: '2.1.357' })
  expect(await screen.findByText('Signed in: Claude Max')).toBeInTheDocument()
})
