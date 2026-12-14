import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { HomebaseInfo, Peer } from '../../shared/homebase'
import type { NissoApi } from '../../shared/ipc'
import { GuestStrip } from './GuestStrip'
import { useHomeView } from '../machines/store'

const MAC: Peer = { id: 'mac-1', kind: 'mac', name: 'Mac', tailnetName: 'mac.ts.net', url: 'https://mac.ts.net' }
const VPS: Peer = { id: 'vps-1', kind: 'vps', name: 'Hetzner', tailnetName: 'vps.ts.net', url: 'https://vps.ts.net' }

function ShowVps() {
  const h = useHomeView()
  return (
    <button type="button" onClick={() => h.showVps(true)}>
      show
    </button>
  )
}

function mount(i: Partial<HomebaseInfo>, up = true) {
  const api = {
    homebaseInfo: vi.fn(async () => ({ mode: 'builtin', role: 'home', home: null, self: null, peers: [], resting: null, moving: null, corrupt: false, homeMode: null, ...i })),
    homebasePeerReachable: vi.fn(async () => up),
    homebaseGuestView: vi.fn(async () => undefined)
  }
  window.nisso = api as unknown as NissoApi
  const onMoveBack = vi.fn()
  render(
    <>
      <ShowVps />
      <GuestStrip onMoveBack={onMoveBack} />
    </>
  )
  return { api, onMoveBack }
}

test('old one-home state with the home on the VPS: the strip; "Back to the Mac" hides the VPS window and opens Settings (no move)', async () => {
  const m = mount({ role: 'guest', home: VPS, self: MAC, peers: [MAC, VPS] })
  expect(await screen.findByText("You're working on the VPS.")).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Back to the Mac' }))
  await waitFor(() => expect(m.api.homebaseGuestView).toHaveBeenCalledWith(false))
  expect(m.onMoveBack).toHaveBeenCalled()
})

test('shared mode: no strip until the VPS is picked; then the shared text, and going back only hides the window', async () => {
  const m = mount({ role: 'home', home: MAC, self: MAC, peers: [MAC, VPS], homeMode: 'shared' })
  await waitFor(() => expect(m.api.homebaseInfo).toHaveBeenCalled())
  await waitFor(() => expect(m.api.homebasePeerReachable).toHaveBeenCalled())
  expect(screen.queryByRole('region')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'show' }))
  expect(await screen.findByText('You are working on the VPS.')).toBeInTheDocument()
  expect(screen.getByText(/The bots are the same on both machines\./)).toBeInTheDocument()
  expect(m.api.homebaseGuestView).toHaveBeenCalledWith(true)
  fireEvent.click(screen.getByRole('button', { name: 'Back to the Mac' }))
  await waitFor(() => expect(m.api.homebaseGuestView).toHaveBeenLastCalledWith(false))
  expect(m.onMoveBack).not.toHaveBeenCalled()
  expect(screen.queryByRole('region')).toBeNull()
})

test('the home (and a Mac-only user) sees no strip', async () => {
  const m = mount({})
  await waitFor(() => expect(m.api.homebaseInfo).toHaveBeenCalled())
  expect(screen.queryByRole('region')).toBeNull()
})
