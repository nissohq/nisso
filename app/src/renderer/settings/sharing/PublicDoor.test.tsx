import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NissoApi } from '../../../shared/ipc'
import type { DoorView, SharingOverview, SharingSource } from '../../../shared/sharing-host'
import { PUBLIC_DOOR_SINCE } from '../../../shared/sharing-protocol'
import { guest, overview, request, RULES, source } from './fixtures'
import { GuestPage } from './GuestPage'
import { JoinNumber } from './JoinDialog'
import { SharingSection } from './SharingSection'

const INVITE = 'nisso2.abcDEF123'
const CLOSED: DoorView = { state: 'closed', address: null, problem: null }
const OPENING: DoorView = { ...CLOSED, state: 'opening' }
const OPEN: DoorView = { state: 'open', address: 'https://anna-mac.example.ts.net', problem: null }
const failed = (problem: DoorView['problem']): DoorView => ({ state: 'failed', address: null, problem })
const NOT_ALLOWED = failed({ code: 'notAllowed', link: 'https://login.tailscale.com/f/funnel?node=x' })

/** The host's side: an invite waits until `made` or a cancel. */
function mount(o: Partial<SharingOverview> = {}, over: Record<string, unknown> = {}) {
  let push: (o: SharingOverview) => void = () => {}
  let end: (v: { id: string; invite: string; expiresAt: number } | null) => void = () => {}
  const api = {
    sharingGet: vi.fn(async () => overview({ door: CLOSED, ...o })),
    sharingSetOn: vi.fn(async (on: boolean) => overview({ door: CLOSED, ...o, on })),
    sharingSources: vi.fn(async (): Promise<SharingSource[]> => [source()]),
    sharingInvite: vi.fn(async () => ({ invite: 'nisso1.tail', expiresAt: Date.now() + 1e7 })),
    sharingInvitePublic: vi.fn(() => new Promise((r) => (end = r))),
    sharingCancelPrepare: vi.fn(async () => end(null)),
    sharingDoorRetry: vi.fn(async () => undefined),
    sharingCancelInvite: vi.fn(async () => undefined),
    botAvatar: vi.fn(async () => null),
    openExternal: vi.fn(async () => undefined),
    onSharingChanged: vi.fn((cb: typeof push) => ((push = cb), () => undefined)),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  const view = render(<SharingSection />)
  return {
    api, view,
    door: (door: DoorView) => act(() => push(overview({ ...o, door }))),
    made: () => act(async () => end({ id: 'i1', invite: INVITE, expiresAt: Date.now() + 1e7 }))
  }
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name })
const dialog = () => within(screen.getByRole('dialog'))
async function make() {
  await userEvent.click(await screen.findByRole('button', { name: 'Invite a guest' }))
  await userEvent.type(await screen.findByLabelText('Who are you inviting?'), 'Anna')
  await userEvent.click(await screen.findByRole('switch', { name: 'Nim' }))
  await userEvent.click(btn('Next: the rules'))
  await userEvent.click(await screen.findByRole('button', { name: 'Next: the invite' }))
}

let copied: ReturnType<typeof vi.fn>
beforeEach(() => {
  copied = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copied } })
})

describe('an invite that needs no Tailscale', () => {
  test('waits until the address is there, then says what the guest needs, and not a word of Tailscale', async () => {
    const m = mount()
    await make()
    expect(m.api.sharingInvitePublic).toHaveBeenCalledWith({ guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'nim', rules: RULES }] })
    m.door(OPENING)
    expect(dialog().getByRole('status')).toHaveTextContent('Setting up the address…The first time this can take up to 10 minutes.')
    expect(dialog().queryByText(/Tailscale/)).toBeNull()
    await m.made()
    const d = screen.getByRole('dialog', { name: 'Invite: Anna' })
    expect(d).toHaveTextContent(INVITE)
    expect(d).toHaveTextContent(`All they need is Nisso (${PUBLIC_DOOR_SINCE} or newer).`)
    expect(d).toHaveTextContent('you see a number here')
    expect(d).not.toHaveTextContent(/Tailscale/)
    await userEvent.click(btn('Copy the download link'))
    expect(copied).toHaveBeenCalledWith('https://github.com/nissohq/nisso-releases/releases/latest')
    await userEvent.click(btn('Copy the invite'))
    expect(copied).toHaveBeenLastCalledWith(INVITE)
    expect(m.api.sharingInvite).not.toHaveBeenCalled()
  })

  test('where the address is there already, nothing is shown in between', async () => {
    const m = mount({ door: OPEN })
    await make()
    expect(screen.queryByRole('dialog')).toBeNull()
    await m.made()
    expect(screen.getByText(INVITE)).toBeInTheDocument()
  })

  test.each(['Cancel', '{Escape}'])('%s ends the wait, and what was set stays', async (how) => {
    const m = mount()
    await make()
    if (how === 'Cancel') await userEvent.click(dialog().getByRole('button', { name: how }))
    else await userEvent.keyboard(how)
    expect(m.api.sharingCancelPrepare).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(btn('Next: the invite')).toBeEnabled()
    expect(screen.getByRole('heading', { name: 'Sharing Nim' })).toBeInTheDocument()
  })

  test('leaving the screen ends the wait; an invite that came all the same is cancelled', async () => {
    const m = mount({}, { sharingCancelPrepare: vi.fn(async () => undefined) })
    await make()
    m.view.unmount()
    expect(m.api.sharingCancelPrepare).toHaveBeenCalledTimes(1)
    await m.made()
    expect(m.api.sharingCancelInvite).toHaveBeenCalledWith('i1')
  })

  test('what goes wrong in making it is said', async () => {
    mount({ door: OPEN }, { sharingInvitePublic: vi.fn(async () => Promise.reject(new Error('gone'))) })
    await make()
    expect(await screen.findByRole('alert')).toHaveTextContent('gone')
  })
})

describe('Tailscale does not allow it yet', () => {
  test('says what to do, leads to the very page, and goes on by itself', async () => {
    const m = mount()
    await make()
    m.door(NOT_ALLOWED)
    expect(dialog().getByRole('alert')).toHaveTextContent('Allow the public address')
    expect(dialog().getByText('Once that is done, this goes on by itself.')).toBeInTheDocument()
    await userEvent.click(btn('Allow it at Tailscale'))
    expect(m.api.openExternal).toHaveBeenCalledWith('https://login.tailscale.com/f/funnel?node=x')
    m.door(OPENING)
    expect(dialog().getByRole('status')).toHaveTextContent('Setting up the address…')
    await m.made()
    expect(screen.getByText(INVITE)).toBeInTheDocument()
  })

  test('from there, and only from there, one can be invited over Tailscale', async () => {
    const m = mount()
    await make()
    expect(screen.queryByRole('button', { name: 'Invite over Tailscale' })).toBeNull()
    m.door(failed({ code: 'timeout' }))
    expect(screen.queryByRole('button', { name: 'Invite over Tailscale' })).toBeNull()
    m.door(NOT_ALLOWED)
    await userEvent.click(btn('Invite over Tailscale'))
    expect(await screen.findByText('nisso1.tail')).toBeInTheDocument()
    expect(m.api.sharingInvite).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: 'Invite: Anna' })).toHaveTextContent(/needs Nisso and Tailscale/)
  })
})

describe('in the settings', () => {
  test.each<[string, DoorView, RegExp]>([
    ['closed', CLOSED, /None right now/],
    ['opening', OPENING, /Being set up/],
    ['open', OPEN, /Live: https:\/\/anna-mac\.example\.ts\.net\./],
    ['no free port', failed({ code: 'noFreePort', ports: [443, 8443, 10000] }), /all are taken: 443, 8443, 10000\./],
    ['no free port, one is the phone’s', failed({ code: 'noFreePort', ports: [443, 8443, 10000], reserved: [443] }), /all are taken: 8443, 10000\./],
    ['no free port, all are the phone’s', failed({ code: 'noFreePort', ports: [443], reserved: [443] }), /kept for your phone’s public address\. Allow another one/],
    ['taken', failed({ code: 'portTaken', ports: [443] }), /on this port: 443\./]
  ])('its state: %s', async (_n, door, says) => {
    mount({ door })
    expect(await screen.findByText(says)).toBeInTheDocument()
  })

  test('a failure can be tried again', async () => {
    const m = mount({ door: failed({ code: 'timeout' }) })
    const row = within((await screen.findByText('The public address cannot be reached yet')).closest('[role=alert]') as HTMLElement)
    await userEvent.click(row.getByRole('button', { name: 'Try again' }))
    expect(m.api.sharingDoorRetry).toHaveBeenCalledTimes(1)
  })

  test('only the door on the tailnet is broken: one can be invited', async () => {
    mount({ address: null, problem: { code: 'serve' } })
    expect(await screen.findByRole('button', { name: 'Invite a guest' })).toBeEnabled()
  })
  test('without Tailscale nobody can, and that is said once', async () => {
    mount({ address: null, problem: { code: 'tailscaleOff' }, door: failed({ code: 'tailscaleOff' }) })
    expect(await screen.findByRole('button', { name: 'Invite a guest' })).toBeDisabled()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
  })

  test('turning it on says that there will be a public address, and whom it lets in', async () => {
    mount({ on: false })
    await userEvent.click(await screen.findByRole('switch', { name: 'Other computers can connect' }))
    const d = await screen.findByRole('dialog', { name: 'Turn on sharing?' })
    for (const says of [/has a public address/, /Only people you invited, and then approved/, /Tailscale name publicly known/]) expect(d).toHaveTextContent(says)
    expect(d).not.toHaveTextContent('autogroup:shared')
  })

  test('how to narrow Tailscale is told as long as somebody comes in by it', async () => {
    mount({ guests: [guest()] })
    await userEvent.click(await screen.findByRole('button', { name: /Show me/ }))
    expect(screen.getByRole('dialog')).toHaveTextContent('autogroup:shared')
  })

  test('each guest and invite says how they come in', async () => {
    const i = { id: 'i', guestName: 'Cleo', bots: ['Nim'], expiresAt: Date.now() + 1e7 }
    mount({ guests: [guest(), guest({ id: 'g2', name: 'Dora', door: 'public' })], invites: [{ ...i, door: 'public' }] as never })
    expect(await screen.findByText(/^Over Tailscale · Nim/)).toBeInTheDocument()
    expect(screen.getAllByText(/^Over the internet · Nim/)).toHaveLength(2)
  })
})

test('who comes in from the internet has no Tailscale account to show', () => {
  window.nisso = { sharingSources: vi.fn(async () => []), sharingEnded: vi.fn(async () => []), sharingMemories: vi.fn(async () => []), sharingLog: vi.fn(async () => []) } as unknown as NissoApi
  const page = render(<GuestPage guest={guest({ door: 'public', login: 'key:abc' })} on gone={false} reload={async () => undefined} onBack={() => undefined} />)
  expect(page.container).toHaveTextContent('Ben iMac · Over the internet')
  expect(page.container).not.toHaveTextContent('key:abc')
  page.unmount()
  const number = render(<JoinNumber request={request({ door: 'public', login: 'key:abc' })} />)
  expect(number.container).toHaveTextContent('Over the internet')
  expect(number.container).not.toHaveTextContent(/key:abc|Tailscale/)
})
