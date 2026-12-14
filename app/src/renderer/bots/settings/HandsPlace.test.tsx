import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { HandsStatus, HomebaseInfo, Peer } from '../../../shared/homebase'
import type { NissoApi } from '../../../shared/ipc'
import { HandsPlace } from './HandsPlace'

const MAC: Peer = { id: 'mac-1', kind: 'mac', name: 'Mac', tailnetName: 'mac.ts.net', url: 'https://mac.ts.net' }
const VPS: Peer = { id: 'vps-1', kind: 'vps', name: 'Hetzner', tailnetName: 'vps.ts.net', url: 'https://vps.ts.net' }
const info = (home: Peer | null): HomebaseInfo => ({ mode: 'builtin', role: home?.kind === 'vps' ? 'guest' : 'home', home, self: MAC, peers: home ? [MAC, VPS] : [], resting: null, moving: null, corrupt: false, homeMode: null })

function mount(i: HomebaseInfo, hands: HandsStatus) {
  const api = {
    homebaseInfo: vi.fn(async () => i),
    homebaseHandsStatus: vi.fn(async () => hands),
    homebaseHandsEnable: vi.fn(async () => undefined)
  }
  window.nisso = api as unknown as NissoApi
  const view = render(<HandsPlace profile="coder" />)
  return { api, view }
}

test('shows the choice only when the home is a VPS and hands are on', async () => {
  const a = mount(info(MAC), { remoteLogin: true, enabled: true, bots: [] })
  await waitFor(() => expect(a.api.homebaseInfo).toHaveBeenCalled())
  expect(screen.queryByText('Where it works:')).toBeNull()
  a.view.unmount()
  const b = mount(info(VPS), { remoteLogin: true, enabled: false, bots: [] })
  await waitFor(() => expect(b.api.homebaseHandsStatus).toHaveBeenCalled())
  expect(screen.queryByText('Where it works:')).toBeNull()
})

test('picking the Mac hands adds this bot, picking the home removes it', async () => {
  const { api } = mount(info(VPS), { remoteLogin: true, enabled: true, bots: ['researcher'] })
  expect(await screen.findByText('Where it works:')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Home (VPS)' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('button', { name: "With the Mac's browser" }))
  await waitFor(() => expect(api.homebaseHandsEnable).toHaveBeenCalledWith(['researcher', 'coder']))
  expect(await screen.findByRole('button', { name: "With the Mac's browser" })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('button', { name: 'Home (VPS)' }))
  await waitFor(() => expect(api.homebaseHandsEnable).toHaveBeenLastCalledWith(['researcher']))
})
