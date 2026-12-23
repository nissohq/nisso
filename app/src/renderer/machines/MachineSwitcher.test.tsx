import { screen, waitFor, within, render } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { HomebaseInfo, Peer } from '../../shared/homebase'
import type { ConnectionView } from '../../shared/sharing-guest'
import { App } from '../App'
import { mockChatApi } from '../chat/testApi'
import { connected, lent } from '../guest/testApi'

const MAC: Peer = { id: 'mac-1', kind: 'mac', name: "Oscar's Mac", tailnetName: 'mac.ts.net', url: 'https://mac.ts.net' }
const VPS: Peer = { id: 'vps-1', kind: 'vps', name: 'nisso-vps', tailnetName: 'vps.ts.net', url: 'https://vps.ts.net' }
const JULIA = connected({ id: 'feedfacefeedface', hostName: 'Julia', bots: [lent({ share: 'bbbb000000000001', name: 'Copywriter' }), lent({ share: 'bbbb000000000002', name: 'Assistant' })] })

const info = (o: Partial<HomebaseInfo> = {}): HomebaseInfo => ({ mode: 'builtin', role: 'home', home: null, self: null, peers: [], resting: null, moving: null, corrupt: false, homeMode: null, ...o })
const withVps = (homeOnVps = false): HomebaseInfo => info({ role: homeOnVps ? 'guest' : 'home', home: homeOnVps ? VPS : MAC, self: MAC, peers: [MAC, VPS] })
const shared = (): HomebaseInfo => info({ role: 'home', home: MAC, self: MAC, peers: [MAC, VPS], homeMode: 'shared' })

function mount(o: { home?: HomebaseInfo; vpsUp?: boolean; hosts?: ConnectionView[]; sharing?: boolean; setActive?: (to: string) => Promise<string> } = {}) {
  const m = mockChatApi({ title: null })
  const api = Object.assign(m.api, {
    getConn: vi.fn(async () => ({ server: 'up', auth: 'signed-in' })),
    onConn: vi.fn(() => () => {}),
    inbox: vi.fn(async () => []),
    onInbox: vi.fn(() => () => {}),
    onOpenItem: vi.fn(() => () => {}),
    onOpenHome: vi.fn(() => () => {}),
    bots: vi.fn(async () => []),
    userName: vi.fn(async () => 'Oscar Miller'),
    cronJobs: vi.fn(async () => []),
    cronPause: vi.fn(async () => undefined),
    cronResume: vi.fn(async () => undefined),
    getAppPrefs: vi.fn(async () => ({ hiddenBots: [] as string[] })),
    setAppPrefs: vi.fn(async (p: unknown) => p),
    sessions: vi.fn(async () => []),
    botAvatar: vi.fn(async () => null),
    homebaseInfo: vi.fn(async () => o.home ?? info()),
    homebasePeerReachable: vi.fn(async () => o.vpsUp ?? true),
    homebaseGuestView: vi.fn(async () => undefined),
    homebaseMove: vi.fn(async () => 'moved' as const),
    homebaseAddVps: vi.fn(async () => undefined),
    homebaseVpsHostKey: vi.fn(async () => ({ fingerprint: 'SHA256:abcDEF123', state: 'known' })),
    homebaseHandsStatus: vi.fn(async () => ({ remoteLogin: false, enabled: false, bots: [] })),
    syncSetActive: vi.fn(o.setActive ?? (async () => 'moved')),
    syncStatus: vi.fn(async () => ({ paired: true, here: 'mac', reachable: true, skew: null, lastContact: 1, clockOffset: 0, configSync: false, otherWaiting: 3 })),
    onHomebaseMoveProgress: vi.fn(() => () => {}),
    sharingAvailable: vi.fn(async () => o.sharing ?? true),
    guestConnections: vi.fn(async () => o.hosts ?? []),
    onGuestChanged: vi.fn(() => () => {}),
    guestJoin: vi.fn(async () => connected({ id: 'abcabcabcabcabca', state: 'joining', number: '482913', hostName: null, bots: [] })),
    guestRetry: vi.fn(async () => undefined),
    guestOwnMcp: vi.fn(async () => ({ connection: '', allowed: false, servers: [], refused: [] }))
  })
  render(<App />)
  return api
}

const chip = () => screen.findByRole('button', { name: /^Machine switcher:/ })
const openMenu = async () => {
  await userEvent.click(await chip())
  return within(screen.getByRole('menu'))
}
const row = (menu: ReturnType<typeof within>, name: RegExp) => menu.getByRole('menuitemradio', { name })

beforeEach(() => localStorage.clear())

test('Mac only: the chip says Mac, the menu has just this Mac and "Add a machine…"', async () => {
  mount()
  expect(await chip()).toHaveAccessibleName('Machine switcher: This Mac, running')
  expect(await chip()).toHaveTextContent('Mac')
  const menu = await openMenu()
  expect(menu.getByRole('group', { name: 'My own Nissos' })).toBeInTheDocument()
  expect(menu.queryByRole('group', { name: 'Where I joined' })).toBeNull()
  expect(menu.getAllByRole('menuitemradio')).toHaveLength(1)
  expect(row(menu, /This Mac/)).toHaveAttribute('aria-checked', 'true')
  expect(row(menu, /This Mac/)).toHaveTextContent("Oscar Miller's computer")
  expect(menu.getByRole('menuitem', { name: 'Add a machine…' })).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: /You are working on|You're working on|You're a guest on/ })).toBeNull()
})

test('shared mode: both rows run; picking the VPS shows its window and selects it; the Mac row hides it and selects the Mac; nothing moves', async () => {
  const api = mount({ home: shared() })
  const menu = await openMenu()
  await waitFor(() => expect(row(menu, /^VPS/)).toHaveTextContent('running'))
  await waitFor(() => expect(row(menu, /^VPS/)).toHaveTextContent('nisso-vps · the same bots · 3 waiting'))
  expect(row(menu, /This Mac/)).toHaveTextContent('running')
  expect(menu.getByText('Picks which machine you see. Nothing moves to it.')).toBeInTheDocument()
  expect(api.homebasePeerReachable).toHaveBeenCalledWith('vps-1')
  await userEvent.click(row(menu, /^VPS/))
  expect(api.homebaseGuestView).toHaveBeenCalledWith(true, 260)
  await waitFor(() => expect(api.syncSetActive).toHaveBeenCalledWith('vps'))
  expect(await chip()).toHaveAccessibleName('Machine switcher: VPS, running')
  expect(screen.queryByRole('region', { name: /working on the VPS/ })).toBeNull()
  expect(screen.queryByRole('alertdialog')).toBeNull()
  await userEvent.click((await openMenu()).getByRole('menuitemradio', { name: /This Mac/ }))
  expect(api.homebaseGuestView).toHaveBeenLastCalledWith(false)
  await waitFor(() => expect(api.syncSetActive).toHaveBeenLastCalledWith('mac'))
  expect(await chip()).toHaveAccessibleName('Machine switcher: This Mac, running')
  expect(api.homebaseMove).not.toHaveBeenCalled()
  expect(api.cronPause).not.toHaveBeenCalled()
  expect(api.cronResume).not.toHaveBeenCalled()
})

test('shared mode, the VPS does not answer: picking the Mac shows it at once and asks nothing', async () => {
  const api = mount({ home: shared(), vpsUp: false })
  const menu = await openMenu()
  await waitFor(() => expect(row(menu, /^VPS/)).toHaveTextContent('unreachable'))
  await userEvent.click(row(menu, /This Mac/))
  await waitFor(() => expect(api.syncSetActive).toHaveBeenCalledWith('mac'))
  expect(api.syncSetActive).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(await chip()).toHaveAccessibleName('Machine switcher: This Mac, running')
  expect(api.homebaseMove).not.toHaveBeenCalled()
  expect(api.cronPause).not.toHaveBeenCalled()
  expect(api.cronResume).not.toHaveBeenCalled()
})

test('shared mode: picking a guest host does not change where the bots run', async () => {
  const api = mount({ home: shared(), hosts: [JULIA] })
  const menu = await openMenu()
  await userEvent.click(within(menu.getByRole('group', { name: 'Where I joined' })).getByRole('menuitemradio', { name: /Julia's Nisso/ }))
  expect(await chip()).toHaveAccessibleName(/^Machine switcher: Julia's Nisso/)
  expect(api.syncSetActive).not.toHaveBeenCalled()
})

test('shared mode, VPS unreachable: its row says so; picking it shows the amber strip, "Switch to the Mac" closes it', async () => {
  const api = mount({ home: shared(), vpsUp: false })
  const menu = await openMenu()
  await waitFor(() => expect(row(menu, /^VPS/)).toHaveTextContent('unreachable'))
  await userEvent.click(row(menu, /^VPS/))
  const strip = await screen.findByRole('status')
  expect(strip).toHaveTextContent("The VPS can't be reached right now. Retrying… Meanwhile you can work on the Mac.")
  expect(api.homebaseGuestView).not.toHaveBeenCalledWith(true)
  await userEvent.click(within(strip).getByRole('button', { name: 'Switch to the Mac' }))
  expect(screen.queryByText(/The VPS can't be reached right now/)).toBeNull()
  expect(api.homebaseMove).not.toHaveBeenCalled()
})

test('old one-home state, home on the VPS: chip and strip say VPS; "Back to the Mac" hides the window and opens Settings (no move)', async () => {
  const api = mount({ home: withVps(true) })
  await waitFor(async () => expect(await chip()).toHaveAccessibleName('Machine switcher: VPS, running'))
  const strip = screen.getByRole('region', { name: "You're working on the VPS." })
  expect(strip).toHaveTextContent("You're working on the VPS. What you start here runs there.")
  await userEvent.click(within(strip).getByRole('button', { name: 'Back to the Mac' }))
  expect(api.homebaseGuestView).toHaveBeenCalledWith(false)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(api.homebaseMove).not.toHaveBeenCalled()
})

test('home on the VPS, VPS down: the top strip turns amber', async () => {
  mount({ home: withVps(true), vpsUp: false })
  const strip = await screen.findByRole('region', { name: "The VPS can't be reached right now." })
  expect(strip).toHaveTextContent("The VPS can't be reached right now. Retrying…")
  expect(strip).toHaveClass('is-down')
})

test('old one-home state, home on the VPS: picking the VPS shows its window again; this Mac points to Settings', async () => {
  const api = mount({ home: withVps(true) })
  await waitFor(async () => expect(await chip()).toHaveAccessibleName(/^Machine switcher: VPS/))
  const menu = await openMenu()
  expect(row(menu, /This Mac/)).toHaveTextContent('Opens Settings › Home')
  expect(row(menu, /This Mac/)).toHaveTextContent('idle')
  await userEvent.click(row(menu, /^VPS/))
  expect(api.homebaseGuestView).toHaveBeenCalledWith(true)
})

test('guest hosts: listed under "Where I joined"; picking one opens its lent bot with the guest strip, "Back to the Mac" goes home', async () => {
  mount({ hosts: [JULIA, connected({ id: '1111222233334444', hostName: 'Peter', state: 'unreachable' })] })
  const menu = await openMenu()
  const group = within(menu.getByRole('group', { name: 'Where I joined' }))
  expect(group.getByRole('menuitemradio', { name: /Julia's Nisso/ })).toHaveTextContent('as a guest · 2 bots lent to you')
  expect(group.getByRole('menuitemradio', { name: /Julia's Nisso/ })).toHaveTextContent('reachable')
  expect(group.getByRole('menuitemradio', { name: /Peter's Nisso/ })).toHaveTextContent("can't be reached")
  await userEvent.click(group.getByRole('menuitemradio', { name: /Julia's Nisso/ }))
  const strip = await screen.findByRole('region', { name: "You're a guest on Julia's Nisso." })
  expect(strip).toHaveTextContent("You're a guest on Julia's Nisso. Your own files and bots don't show here.")
  expect(await chip()).toHaveAccessibleName("Machine switcher: Julia's Nisso, reachable")
  await userEvent.click(within(strip).getByRole('button', { name: 'Back to the Mac' }))
  await waitFor(() => expect(screen.queryByRole('region', { name: /You're a guest on/ })).toBeNull())
  expect(await chip()).toHaveAccessibleName(/^Machine switcher: This Mac/)
})

test('add dialog: two tabs; the VPS tab installs through homebaseAddVps', async () => {
  const api = mount()
  const menu = await openMenu()
  await userEvent.click(menu.getByRole('menuitem', { name: 'Add a machine…' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Add a machine' }))
  expect(dialog.getByRole('tab', { name: 'Your own VPS' })).toHaveAttribute('aria-selected', 'true')
  expect(dialog.getByRole('tab', { name: 'Join with an invite' })).toHaveAttribute('aria-selected', 'false')
  // The question comes first: nothing to fill in or press until it is answered.
  expect(dialog.queryByLabelText('Address (IP or name)')).toBeNull()
  expect(dialog.queryByRole('button', { name: 'Check the server' })).toBeNull()
  await userEvent.click(dialog.getByRole('button', { name: /^The same as on this Mac/ }))
  expect(dialog.getByText('What happens:')).toBeInTheDocument()
  const install = dialog.getByRole('button', { name: 'Check the server' })
  expect(install).toBeDisabled()
  await userEvent.type(dialog.getByLabelText('Address (IP or name)'), '203.0.113.7')
  await userEvent.type(dialog.getByLabelText('SSH key file'), '/Users/g/.ssh/id_ed25519')
  await userEvent.click(dialog.getByLabelText('Connect over Tailscale'))
  await userEvent.type(dialog.getByLabelText('Tailscale auth key'), 'tskey-auth-x')
  await userEvent.type(dialog.getByLabelText('Name'), 'nisso-vps')
  await userEvent.click(dialog.getByRole('button', { name: 'Check the server' }))
  await userEvent.click(await dialog.findByRole('button', { name: 'Install' }))
  await waitFor(() => expect(api.homebaseAddVps).toHaveBeenCalledWith({ host: '203.0.113.7', user: 'root', keyFile: '/Users/g/.ssh/id_ed25519', transport: 'tailnet', tailscaleAuthKey: 'tskey-auth-x', name: 'nisso-vps', hostKey: 'SHA256:abcDEF123' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a machine' })).toBeNull())
})

test('add dialog: with a VPS already, the VPS tab says so; the invite tab joins and waits for the host', async () => {
  const api = mount({ home: withVps() })
  const menu = await openMenu()
  await userEvent.click(menu.getByRole('menuitem', { name: 'Add a machine…' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Add a machine' }))
  expect(dialog.getByText(/You already have a VPS: nisso-vps/)).toBeInTheDocument()
  expect(dialog.queryByRole('button', { name: 'Install' })).toBeNull()
  await userEvent.click(dialog.getByRole('tab', { name: 'Join with an invite' }))
  await userEvent.type(dialog.getByLabelText('Invite code'), 'NISSO-7K4Q-M2PX')
  await userEvent.click(dialog.getByRole('button', { name: 'Join' }))
  expect(api.guestJoin).toHaveBeenCalledWith('NISSO-7K4Q-M2PX')
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a machine' })).toBeNull())
})

test('add dialog: without sharing the invite tab says so', async () => {
  mount({ sharing: false })
  await userEvent.click((await openMenu()).getByRole('menuitem', { name: 'Add a machine…' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Add a machine' }))
  await userEvent.click(dialog.getByRole('tab', { name: 'Join with an invite' }))
  expect(dialog.getByText('This app has no sharing.')).toBeInTheDocument()
  expect(dialog.queryByLabelText('Invite code')).toBeNull()
})

test('Escape closes the menu', async () => {
  mount()
  await openMenu()
  await userEvent.keyboard('{Escape}')
  expect(screen.queryByRole('menu')).toBeNull()
  expect(await chip()).toHaveAttribute('aria-expanded', 'false')
})

test('add dialog, from scratch: says so, and the install is told to start empty', async () => {
  const api = mount()
  const menu = await openMenu()
  await userEvent.click(menu.getByRole('menuitem', { name: 'Add a machine…' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Add a machine' }))
  await userEvent.click(dialog.getByRole('button', { name: /^Start from scratch/ }))
  expect(dialog.getByText(/An empty Nisso starts there/)).toBeInTheDocument()
  expect(dialog.queryByText(/I copy your bots/)).toBeNull()
  await userEvent.type(dialog.getByLabelText('Address (IP or name)'), '203.0.113.7')
  await userEvent.type(dialog.getByLabelText('SSH key file'), '/k')
  await userEvent.click(dialog.getByLabelText('Connect over Tailscale'))
  await userEvent.type(dialog.getByLabelText('Tailscale auth key'), 'tskey-auth-x')
  await userEvent.type(dialog.getByLabelText('Name'), 'nisso-vps')
  await userEvent.click(dialog.getByRole('button', { name: 'Check the server' }))
  await userEvent.click(await dialog.findByRole('button', { name: 'Install' }))
  await waitFor(() => expect(api.homebaseAddVps).toHaveBeenCalledWith(expect.objectContaining({ host: '203.0.113.7', fresh: true })))
})
