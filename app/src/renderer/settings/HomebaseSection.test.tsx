import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { HandsStatus, HomebaseInfo, Peer } from '../../shared/homebase'
import type { NissoApi } from '../../shared/ipc'
import { MOVE_STEPS, type MoveProgress } from '../../shared/move'
import type { ConflictView, SyncStatus } from '../../shared/sync'
import { encodeError } from '../../shared/i18n/errors'
import { HomebaseSection } from './HomebaseSection'

const MAC: Peer = { id: 'mac-1', kind: 'mac', name: 'Anna MacBookja', tailnetName: 'mac.ts.net', url: 'https://mac.ts.net' }
const VPS: Peer = { id: 'vps-1', kind: 'vps', name: 'Hetzner', tailnetName: 'vps.ts.net', url: 'https://vps.ts.net' }

const info = (over: Partial<HomebaseInfo> = {}): HomebaseInfo => ({ mode: 'builtin', role: 'home', home: null, self: null, peers: [], resting: null, moving: null, corrupt: false, homeMode: null, ...over })

const SYNC_UP: SyncStatus = { paired: true, here: 'mac', reachable: true, skew: null, lastContact: 1, clockOffset: 0, configSync: false }

function mount(i: HomebaseInfo, hands: HandsStatus = { remoteLogin: true, enabled: false, bots: [] }, sync: { status?: SyncStatus; conflicts?: ConflictView[] } = {}) {
  let progress: ((p: MoveProgress) => void) | null = null
  let finish: (r: 'moved' | 'rolledBack') => void = () => undefined
  const api = {
    homebaseInfo: vi.fn(async () => i),
    homebaseHandsStatus: vi.fn(async () => hands),
    onHomebaseMoveProgress: vi.fn((cb: (p: MoveProgress) => void) => {
      progress = cb
      return () => undefined
    }),
    homebaseMove: vi.fn(() => new Promise<'moved' | 'rolledBack'>((r) => (finish = r))),
    homebaseAddVps: vi.fn(async () => undefined),
    homebaseVpsHostKey: vi.fn(async () => ({ fingerprint: 'SHA256:abcDEF123', state: 'known' as 'known' | 'new' | 'changed' })),
    homebaseProbeVps: vi.fn(async () => ({ note: 'taken443', port: 47843, uses80: true, nat: false, passwordAuth: false, host: '203.0.113.7' })),
    homebaseResolveConflict: vi.fn(async () => undefined),
    homebaseResetCorrupt: vi.fn(async () => undefined),
    homebaseHandsEnable: vi.fn(async () => undefined),
    homebaseHandsRevoke: vi.fn(async () => undefined),
    homebaseOpenRemoteLogin: vi.fn(async () => undefined),
    homebaseDeleteResting: vi.fn(async () => undefined),
    homebaseVpsUpdate: vi.fn(async () => 'waiting' as const),
    homebaseUpdateVps: vi.fn(async () => undefined),
    homebaseRebuildVps: vi.fn(async () => undefined),
    syncStatus: vi.fn(async () => sync.status ?? SYNC_UP),
    syncSetActive: vi.fn(async () => 'moved'),
    syncConflicts: vi.fn(async () => sync.conflicts ?? []),
    syncSettleConflict: vi.fn(async () => undefined)
  }
  window.nisso = api as unknown as NissoApi
  render(<HomebaseSection />)
  return { api, push: (p: MoveProgress) => act(() => progress?.(p)), finish: (r: 'moved' | 'rolledBack') => act(() => finish(r)) }
}

const prog = (states: Partial<MoveProgress['steps']>, error: string | null = null, errorParams: Record<string, string> = {}): MoveProgress => ({
  steps: { ...(Object.fromEntries(MOVE_STEPS.map((s) => [s, 'pending'])) as MoveProgress['steps']), ...states },
  error,
  errorParams
})

const pairedMacHome = () => info({ home: MAC, self: MAC, peers: [MAC, VPS] })

test('mac-only user sees Home: This Mac and Add a VPS, nothing else', async () => {
  const { api } = mount(info())
  expect(await screen.findByText('Home: This Mac')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Add a VPS' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Move here/ })).toBeNull()
  expect(screen.queryByText("The Mac's browser for the VPS")).toBeNull()
  expect(screen.queryByText(/built-in engine/)).toBeNull()
  expect(api.homebaseHandsStatus).not.toHaveBeenCalled()
})

test('external shows the read-only text and no move button', async () => {
  mount(info({ mode: 'external', role: null }))
  expect(await screen.findByText('Moving needs the built-in engine.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Move here/ })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Add a VPS' })).toBeNull()
})

test('a move under way (from an old one-home state) still shows its seven steps; no move is offered', async () => {
  const m = mount(info({ home: MAC, self: MAC, peers: [MAC, VPS], moving: prog({ prepare: 'done', pause: 'done', backup: 'running' }) }))
  for (const label of ['Preparing', 'Pausing', 'Backing up', 'Transferring', 'Restoring', 'Checking', 'Switching']) expect(await screen.findByText(label)).toBeInTheDocument()
  expect(screen.getAllByText('Done')).toHaveLength(2)
  m.push(prog({ prepare: 'done', verify: 'failed' }, 'homebase.verifyMismatch', { name: 'skills', expected: '3', actual: '2' }))
  expect(screen.getByText('Mismatch: skills (3 → 2)')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Moving/ })).toBeNull()
})

const sharedInfo = () => info({ home: MAC, self: MAC, peers: [MAC, VPS], homeMode: 'shared' })

test('shared mode: both run; the text says the switcher only picks what you see, no per-bot moves', async () => {
  mount(sharedInfo(), undefined, { status: { ...SYNC_UP, active: 'vps' } })
  expect(await screen.findByText('The Mac and the VPS both run')).toBeInTheDocument()
  // The switcher only picks what is shown (spec 2026-12-18): no "runs here now" line.
  expect(await screen.findByText(/The switcher at the top left only picks which machine you see\./)).toBeInTheDocument()
  expect(screen.queryByText(/run here now/)).toBeNull()
  expect(screen.queryByRole('button', { name: /Moving/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /Run on/ })).toBeNull()
  // shared mode shows the hands too (the VPS runs the same bots)
  expect(await screen.findByText("The Mac's browser for the VPS")).toBeInTheDocument()
})

test('shared mode: files saved on both machines are listed with Restore and OK; config sync status', async () => {
  const m = mount(sharedInfo(), undefined, {
    status: { ...SYNC_UP, configSync: true },
    conflicts: [
      { id: 2, profile: 'finder', file: 'SOUL.md', kept: 'vps', lost: 'mac', at: 1, restorable: true },
      { id: 3, profile: 'finder', file: 'env › OPENAI_API_KEY', kept: 'mac', lost: 'vps', at: 1, restorable: false }
    ]
  })
  expect(await screen.findByText('Changes to the bots reach both machines.')).toBeInTheDocument()
  expect(await screen.findByText('SOUL.md · kept: VPS')).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Restore' })).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
  await waitFor(() => expect(m.api.syncSettleConflict).toHaveBeenCalledWith(2, true))
  fireEvent.click(screen.getAllByRole('button', { name: 'OK' })[1])
  await waitFor(() => expect(m.api.syncSettleConflict).toHaveBeenCalledWith(3, false))
})

test('shared mode: a project or a switch saved on both machines goes by its name, not as a file of the main bot', async () => {
  const c = { profile: 'default', kept: 'vps', lost: 'mac', at: 1, restorable: true } as const
  mount(sharedInfo(), undefined, {
    status: { ...SYNC_UP, configSync: true },
    conflicts: [{ ...c, id: 2, file: 'Webshop', about: 'project' }, { ...c, id: 3, file: '', about: 'project' }, { ...c, id: 4, file: '', about: 'projectsSwitch' }, { ...c, id: 5, file: '', about: 'questionsSwitch' }]
  })
  expect(await screen.findByText('Webshop · kept: VPS')).toBeInTheDocument()
  expect(screen.getByText('deleted project · kept: VPS')).toBeInTheDocument()
  expect(screen.getByText('Projects on or off · kept: VPS')).toBeInTheDocument()
  expect(screen.getAllByText('Project')).toHaveLength(3)
  expect(screen.getByText("Bots answer each other's questions · kept: VPS")).toBeInTheDocument()
  expect(screen.getByText('Setting')).toBeInTheDocument()
  expect(screen.queryByText('default')).toBeNull()
})

test('shared mode: the memory sync line says whether memories travel, wait, or the two machines differ (§7.5)', async () => {
  mount(sharedInfo(), undefined, { status: { ...SYNC_UP, memorySync: 'on' } })
  expect(await screen.findByText('The bots remember the same things on both machines.')).toBeInTheDocument()
  cleanup()
  mount(sharedInfo(), undefined, { status: { ...SYNC_UP, memorySync: 'differs' } })
  expect(await screen.findByText('The two machines use a different memory, so memories do not go over. Choose which one it should be.')).toBeInTheDocument()
  cleanup()
  mount(sharedInfo(), undefined, { status: { ...SYNC_UP, memorySync: 'waiting' } })
  expect(await screen.findByText(/The bots' new memories wait for the other machine/)).toBeInTheDocument()
})

test('shared mode: a version skew offers the VPS update; the rebuild asks first', async () => {
  const m = mount(sharedInfo(), undefined, { status: { ...SYNC_UP, skew: 'core' } })
  expect(await screen.findByText('The Mac and the VPS run different Nisso versions. Update the VPS.')).toBeInTheDocument()
  expect(await screen.findByText(/The VPS updates by itself as soon as no bot works on it/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Update now' }))
  await waitFor(() => expect(m.api.homebaseUpdateVps).toHaveBeenCalled())
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild' }))
  expect(m.api.homebaseRebuildVps).not.toHaveBeenCalled()
  fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Whose bots should stay?' })).getByRole('button', { name: "The VPS's bots" }))
  await waitFor(() => expect(m.api.homebaseRebuildVps).toHaveBeenCalledWith(true, 'vps'))
})

test('hands toggle asks for Remote Login when off', async () => {
  const m = mount(info({ role: 'guest', home: VPS, self: MAC, peers: [MAC, VPS] }), { remoteLogin: false, enabled: false, bots: [] })
  expect(await screen.findByText("The Mac's browser for the VPS")).toBeInTheDocument()
  fireEvent.click(screen.getByRole('switch', { name: 'Allow the browser' }))
  expect(await screen.findByText('Turn on Remote Login; the app cannot do it for you.')).toBeInTheDocument()
  expect(m.api.homebaseHandsEnable).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }))
  expect(m.api.homebaseOpenRemoteLogin).toHaveBeenCalled()
})

test('hands toggle turns hands on when Remote Login is on; revoke asks first', async () => {
  const m = mount(info({ role: 'guest', home: VPS, self: MAC, peers: [MAC, VPS] }), { remoteLogin: true, enabled: false, bots: [] })
  fireEvent.click(await screen.findByRole('switch', { name: 'Allow the browser' }))
  await waitFor(() => expect(m.api.homebaseHandsEnable).toHaveBeenCalledWith([]))
  fireEvent.click(screen.getByRole('button', { name: 'Stop access' }))
  expect(m.api.homebaseHandsRevoke).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Stop access' }))
  await waitFor(() => expect(m.api.homebaseHandsRevoke).toHaveBeenCalled())
})

test('add a VPS sends the form once and keeps no auth key around', async () => {
  const m = mount(info())
  fireEvent.click(await screen.findByRole('button', { name: 'Add a VPS' }))
  fireEvent.click(await screen.findByRole('button', { name: /^The same as on this Mac/ }))
  fireEvent.change(screen.getByLabelText('Address (IP or name)'), { target: { value: '203.0.113.7' } })
  fireEvent.change(screen.getByLabelText('SSH key file'), { target: { value: '/Users/g/.ssh/id_vps' } })
  fireEvent.click(screen.getByLabelText('Connect over Tailscale'))
  fireEvent.change(screen.getByLabelText('Tailscale auth key'), { target: { value: 'tskey-auth-x' } })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Hetzner' } })
  expect((screen.getByLabelText('Tailscale auth key') as HTMLInputElement).type).toBe('password')
  fireEvent.click(screen.getByRole('button', { name: 'Check the server' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  await waitFor(() =>
    expect(m.api.homebaseAddVps).toHaveBeenCalledWith({ host: '203.0.113.7', user: 'root', keyFile: '/Users/g/.ssh/id_vps', transport: 'tailnet', tailscaleAuthKey: 'tskey-auth-x', name: 'Hetzner', hostKey: 'SHA256:abcDEF123' })
  )
  await waitFor(() => expect(screen.queryByLabelText('Tailscale auth key')).toBeNull())
})

test('after the VPS is added nothing is asked and nothing moves (owner decision 2026-12-12)', async () => {
  const m = mount(info())
  fireEvent.click(await screen.findByRole('button', { name: 'Add a VPS' }))
  fireEvent.click(await screen.findByRole('button', { name: /^The same as on this Mac/ }))
  fireEvent.change(screen.getByLabelText('Address (IP or name)'), { target: { value: '203.0.113.7' } })
  fireEvent.change(screen.getByLabelText('SSH key file'), { target: { value: '/Users/g/.ssh/id_vps' } })
  fireEvent.click(screen.getByLabelText('Connect over Tailscale'))
  fireEvent.change(screen.getByLabelText('Tailscale auth key'), { target: { value: 'tskey-auth-x' } })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Hetzner' } })
  fireEvent.click(screen.getByRole('button', { name: 'Check the server' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  await waitFor(() => expect(m.api.homebaseAddVps).toHaveBeenCalled())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(m.api.syncSetActive).not.toHaveBeenCalled()
})

test('a conflict asks which home is real, with a confirm', async () => {
  const m = mount(info({ role: 'conflict', home: MAC, self: MAC, peers: [MAC, VPS] }))
  expect(await screen.findByText('Conflict: two homes. Choose the real one.')).toBeInTheDocument()
  fireEvent.click(screen.getAllByRole('button', { name: 'This is the real one' })[1])
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'This is the real one' }))
  await waitFor(() => expect(m.api.homebaseResolveConflict).toHaveBeenCalledWith('vps-1'))
})

test('the resting home is deleted only after a confirm', async () => {
  const m = mount(info({ role: 'guest', home: VPS, self: MAC, peers: [MAC, VPS], resting: { path: '/x/home.resting-1', since: 1 } }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  expect(m.api.homebaseDeleteResting).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(m.api.homebaseDeleteResting).toHaveBeenCalled())
})

test('a corrupt home.json shows the error and resets to this Mac only after a confirm', async () => {
  const m = mount(info({ role: 'conflict', corrupt: true, peers: [MAC, VPS] }))
  expect(await screen.findByRole('alert')).toHaveTextContent('home.json cannot be read')
  // The peer picker is not offered for a damaged file.
  expect(screen.queryByRole('button', { name: 'This is the real one' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Make this Mac the home' }))
  expect(m.api.homebaseResetCorrupt).not.toHaveBeenCalled()
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Make this Mac the home' }))
  await waitFor(() => expect(m.api.homebaseResetCorrupt).toHaveBeenCalledWith(true))
})

test('a VPS that already holds bots: the add asks whose stay, then adds again with that answer', async () => {
  const m = mount(info())
  let n = 0
  m.api.homebaseAddVps.mockImplementation(async () => {
    if (n++ === 0) throw new Error(encodeError('homebase.vpsHasBots', { count: '2' }))
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Add a VPS' }))
  fireEvent.click(await screen.findByRole('button', { name: /^The same as on this Mac/ }))
  fireEvent.change(screen.getByLabelText('Address (IP or name)'), { target: { value: '203.0.113.7' } })
  fireEvent.change(screen.getByLabelText('SSH key file'), { target: { value: '/Users/g/.ssh/id_vps' } })
  fireEvent.click(screen.getByLabelText('Connect over Tailscale'))
  fireEvent.change(screen.getByLabelText('Tailscale auth key'), { target: { value: 'tskey-auth-x' } })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Hetzner' } })
  fireEvent.click(screen.getByRole('button', { name: 'Check the server' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  const ask = await screen.findByRole('alertdialog', { name: 'Whose bots should stay?' })
  fireEvent.click(within(ask).getByRole('button', { name: "The Mac's bots" }))
  await waitFor(() => expect(m.api.homebaseAddVps).toHaveBeenLastCalledWith(expect.objectContaining({ host: '203.0.113.7', keep: 'mac' })))
})

test('without Tailscale (the default): the server is checked first and the result shown; the next press installs', async () => {
  const m = mount(info())
  fireEvent.click(await screen.findByRole('button', { name: 'Add a VPS' }))
  fireEvent.click(await screen.findByRole('button', { name: /^The same as on this Mac/ }))
  expect(screen.queryByLabelText('Tailscale auth key')).toBeNull()
  fireEvent.change(screen.getByLabelText('Address (IP or name)'), { target: { value: '203.0.113.7' } })
  fireEvent.change(screen.getByLabelText('SSH key file'), { target: { value: '/Users/g/.ssh/id_vps' } })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Hetzner' } })
  fireEvent.click(screen.getByRole('button', { name: 'Check the server' }))
  expect(await screen.findByText(/port 47843/)).toBeInTheDocument()
  expect(m.api.homebaseAddVps).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Install' }))
  await waitFor(() => expect(m.api.homebaseAddVps).toHaveBeenCalledWith({ host: '203.0.113.7', user: 'root', keyFile: '/Users/g/.ssh/id_vps', transport: 'https', name: 'Hetzner', hostKey: 'SHA256:abcDEF123' }))
})

const fill = () => {
  for (const [l, v] of [['Address (IP or name)', '203.0.113.7'], ['SSH key file', '/k'], ['Name', 'H']]) fireEvent.change(screen.getByLabelText(l), { target: { value: v } })
}

test('a server not seen before: its fingerprint is shown and confirmed before anything runs on it', async () => {
  const m = mount(info())
  m.api.homebaseVpsHostKey.mockResolvedValue({ fingerprint: 'SHA256:abcDEF123', state: 'new' })
  fireEvent.click(await screen.findByRole('button', { name: 'Add a VPS' }))
  fireEvent.click(await screen.findByRole('button', { name: /^The same as on this Mac/ }))
  fill()
  fireEvent.click(screen.getByRole('button', { name: 'Check the server' }))
  expect(await screen.findByText('Is this really your server?')).toBeInTheDocument()
  expect(screen.getByLabelText("The server's fingerprint")).toHaveTextContent('SHA256:abcDEF123')
  expect(screen.getByText('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub')).toBeInTheDocument()
  expect(m.api.homebaseProbeVps).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'It matches, continue' }))
  await waitFor(() => expect(m.api.homebaseProbeVps).toHaveBeenCalledWith({ host: '203.0.113.7', user: 'root', keyFile: '/k', hostKey: 'SHA256:abcDEF123' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  await waitFor(() => expect(m.api.homebaseAddVps).toHaveBeenCalledWith(expect.objectContaining({ hostKey: 'SHA256:abcDEF123' })))
})

test('a changed fingerprint is a warning with its own button; a key that changes after the confirm is read again', async () => {
  const m = mount(info())
  m.api.homebaseVpsHostKey.mockResolvedValue({ fingerprint: 'SHA256:abcDEF123', state: 'changed' })
  m.api.homebaseProbeVps.mockRejectedValueOnce(new Error(encodeError('homebase.hostKeyChanged', { fingerprint: 'SHA256:other' })))
  fireEvent.click(await screen.findByRole('button', { name: 'Add a VPS' }))
  fireEvent.click(await screen.findByRole('button', { name: /^The same as on this Mac/ }))
  fill()
  fireEvent.click(screen.getByRole('button', { name: 'Check the server' }))
  expect(await screen.findByText(/this server's fingerprint has changed/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'I reinstalled it, and it matches' }))
  expect(await screen.findByText(/so I stopped/)).toBeInTheDocument()
  fireEvent.click(await screen.findByRole('button', { name: 'Check the server' }))
  await waitFor(() => expect(m.api.homebaseVpsHostKey).toHaveBeenCalledTimes(2))
  expect(m.api.homebaseAddVps).not.toHaveBeenCalled()
})

test('installed but the address does not answer yet: the form closes and the reason stays', async () => {
  const m = mount(info())
  m.api.homebaseAddVps.mockRejectedValueOnce(new Error(encodeError('homebase.edge.unreachable', { port: '443' })))
  fireEvent.click(await screen.findByRole('button', { name: 'Add a VPS' }))
  fireEvent.click(await screen.findByRole('button', { name: /^The same as on this Mac/ }))
  for (const [l, v] of [['Address (IP or name)', '203.0.113.7'], ['SSH key file', '/k'], ['Name', 'H']]) fireEvent.change(screen.getByLabelText(l), { target: { value: v } })
  fireEvent.click(screen.getByRole('button', { name: 'Check the server' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  expect(await screen.findByText(/443 can't be reached from the internet/)).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('shared mode: the changes wait for a running import, not for the other machine', async () => {
  mount(sharedInfo(), undefined, { status: { ...SYNC_UP, memorySync: 'waiting', importing: true } })
  expect(await screen.findByText('While the import is running, changes to the bots and their new memories do not go over to the other machine. They go over by themselves afterwards.')).toBeInTheDocument()
  expect(screen.queryByText(/as soon as it answers/)).toBeNull()
})
