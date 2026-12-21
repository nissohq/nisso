import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { APP_PORTS } from '../../../shared/coexist'
import { encodeError, LocalizedError } from '../../../shared/i18n/errors'
import type { NissoApi } from '../../../shared/ipc'
import type { SharingOverview, SharingProblem, SharingSource } from '../../../shared/sharing-host'
import { getSettingsSection, resetSettingsSectionCache } from '../sectionStore'
import { guest, overview, RULES, share, source } from './fixtures'
import { openGuest } from './guestSignal'
import { SharingSection } from './SharingSection'

const DAY = 86_400_000
const INVITE = 'nisso1.abcDEF123'

function mount(o: Partial<SharingOverview> = {}, over: Record<string, unknown> = {}) {
  let push: (o: SharingOverview) => void = () => {}
  const off = vi.fn()
  const api = {
    sharingGet: vi.fn(async () => overview(o)),
    sharingSetOn: vi.fn(async (on: boolean) => overview({ ...o, on })),
    sharingSources: vi.fn(async (): Promise<SharingSource[]> => [source(), source({ profile: 'tess', name: 'Tess', mcp: [] })]),
    sharingInvite: vi.fn(async () => ({ invite: INVITE, expiresAt: Date.now() + DAY })),
    sharingCancelInvite: vi.fn(async () => undefined),
    sharingPickFolder: vi.fn(async () => '/Users/g/anna'),
    sharingCheckFolder: vi.fn(async () => null),
    botAvatar: vi.fn(async () => null),
    openExternal: vi.fn(async () => undefined),
    onSharingChanged: vi.fn((cb: typeof push) => ((push = cb), off)),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  const view = render(<SharingSection />)
  return { api, off, view, push: (v: SharingOverview) => act(() => push(v)) }
}
const mainSwitch = () => screen.findByRole('switch', { name: 'Other computers can connect' })
const btn = (name: string | RegExp) => screen.getByRole('button', { name })

/** Opens the invite dialog, fills it in and goes on to the rules. */
async function toRules(bots: string[] = ['Nim'], name = 'Anna') {
  await userEvent.click(await screen.findByRole('button', { name: 'Invite a guest' }))
  await userEvent.type(await screen.findByLabelText('Who are you inviting?'), name)
  for (const b of bots) await userEvent.click(await screen.findByRole('switch', { name: b }))
  await userEvent.click(btn('Next: the rules'))
}

let copied: ReturnType<typeof vi.fn>
beforeEach(() => {
  resetSettingsSectionCache()
  copied = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copied } })
})

describe('overview', () => {
  test('turning it on says what it opens and how to narrow it, and starts only after a yes', async () => {
    const { api } = mount({ on: false, address: null })
    const s = await mainSwitch()
    await userEvent.click(s)
    const d = await screen.findByRole('dialog', { name: 'Turn on sharing?' })
    expect(d).toHaveTextContent(/they may reach anything else/)
    expect(d).toHaveTextContent('autogroup:shared')
    expect(d).toHaveTextContent(`tcp:${APP_PORTS.sharingHttps}`)
    expect(api.sharingSetOn).not.toHaveBeenCalled()
    await userEvent.click(btn('Cancel'))
    expect(api.sharingSetOn).not.toHaveBeenCalled()
    await waitFor(() => expect(s).toHaveFocus())
    await userEvent.click(s)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(api.sharingSetOn).toHaveBeenCalledWith(true)
    await waitFor(() => expect(s).toHaveAttribute('aria-checked', 'true'))
  })

  test('Escape in that dialog is a no', async () => {
    const { api } = mount({ on: false })
    const s = await mainSwitch()
    await userEvent.click(s)
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.sharingSetOn).not.toHaveBeenCalled()
    await waitFor(() => expect(s).toHaveFocus())
  })

  test('the rule to paste names the port the guests come in on', async () => {
    mount()
    await userEvent.click(await screen.findByRole('button', { name: /Show me/ }))
    const d = await screen.findByRole('dialog', { name: 'What can a guest reach on this Mac?' })
    expect(d).toHaveTextContent('tcp:19100')
    expect(within(d).queryByRole('button', { name: 'Turn on' })).toBeNull()
  })

  test('turning it off needs no question', async () => {
    const { api } = mount()
    await userEvent.click(await mainSwitch())
    expect(api.sharingSetOn).toHaveBeenCalledWith(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('a failure to turn it on is said, and the switch stays off', async () => {
    mount({ on: false }, { sharingSetOn: vi.fn(async () => Promise.reject(new LocalizedError('sharing.builtinOnly'))) })
    const s = await mainSwitch()
    await userEvent.click(s)
    await userEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/only works with the built-in engine/)
    expect(s).toHaveAttribute('aria-checked', 'false')
  })

  test('a state that cannot be read says so and can be asked for again', async () => {
    const sharingGet = vi.fn().mockRejectedValueOnce(new LocalizedError('sharing.storeBroken')).mockResolvedValue(overview())
    mount({}, { sharingGet })
    expect(await screen.findByRole('alert')).toHaveTextContent(/list of shares is damaged/)
    await userEvent.click(btn('Try again'))
    expect(await mainSwitch()).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test.each<[SharingProblem, RegExp]>([
    ['external', /Switch to the built-in engine/],
    ['macosOld', /macOS 14 or newer/],
    ['engineOld', /Update/],
    ['noTailscale', /Install it/],
    ['tailscaleOff', /Open Tailscale/],
    ['serve', /HTTPS/],
    ['broken', /Restart/]
  ])('the problem %s says what to do', async (code, what) => {
    mount({ problem: { code, text: 'the details' } })
    const a = await screen.findByRole('alert')
    expect(a).toHaveTextContent(what)
    expect(a).toHaveTextContent('the details')
    expect(btn('Invite a guest')).toBeDisabled()
  })

  test.each<SharingProblem>(['external', 'macosOld', 'engineOld'])('with %s it cannot be turned on, only off', async (code) => {
    const a = mount({ on: false, problem: { code } })
    expect(await mainSwitch()).toBeDisabled()
    a.view.unmount()
    mount({ on: true, problem: { code } })
    expect(await mainSwitch()).toBeEnabled()
  })

  test('the engine problems lead to the engine settings', async () => {
    mount({ on: false, problem: { code: 'external' } })
    await userEvent.click(await screen.findByRole('button', { name: 'Engine settings' }))
    expect(getSettingsSection()).toBe('engine')
  })

  test('trying again: at once when it was on, after the question when it was not', async () => {
    const a = mount({ on: true, problem: { code: 'tailscaleOff' } })
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(a.api.sharingSetOn).toHaveBeenCalledWith(true)
    a.view.unmount()
    const b = mount({ on: false, problem: { code: 'tailscaleOff' } })
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('dialog', { name: 'Turn on sharing?' })).toBeInTheDocument()
    expect(b.api.sharingSetOn).not.toHaveBeenCalled()
  })

  test('nobody yet: says so, with the invite button', async () => {
    mount()
    expect(await screen.findByText(/You have no guests yet/)).toBeInTheDocument()
    expect(btn('Invite a guest')).toBeEnabled()
    expect(screen.queryByText('Waiting for your approval')).toBeNull()
    expect(screen.queryByText('Invites you sent')).toBeNull()
  })

  test('while it is off nobody can be invited, and it says why', async () => {
    mount({ on: false })
    expect(await screen.findByText(/once sharing is on/)).toBeInTheDocument()
    expect(btn('Invite a guest')).toBeDisabled()
  })

  test('guests with their bots, expiry and state', async () => {
    const { api } = mount({
      guests: [
        guest(),
        guest({ id: 'g2', name: 'Mark', connected: false, state: 'suspended', expiresAt: new Date(2099, 0, 10).getTime() }),
        guest({ id: 'g3', name: 'Lily', connected: false, state: 'expired' }),
        guest({ id: 'g4', name: 'Dani', connected: false, state: 'ending', notStopped: true, shares: [] }),
        guest({ id: 'g5', name: 'Kate', connected: false, lastSeenAt: Date.now() - 3 * 60_000 })
      ]
    })
    const list = within(await screen.findByRole('region', { name: 'Guests' }))
    expect(list.getByText('Ben')).toBeInTheDocument()
    expect(list.getByText('Online')).toBeInTheDocument()
    expect(list.getAllByText(/Nim · no end date/).length).toBeGreaterThan(0)
    expect(list.getByText('Paused')).toBeInTheDocument()
    expect(list.getByText(/until Jan 10, 2099/)).toBeInTheDocument()
    expect(list.getByText('Expired')).toBeInTheDocument()
    expect(list.getByText('Ending')).toBeInTheDocument()
    expect(list.getByText(/Not everything could be stopped/)).toBeInTheDocument()
    expect(list.getByText(/last here 3 min ago/)).toBeInTheDocument()
    expect(list.getByText('Not here')).toBeInTheDocument()
    expect(api.botAvatar).not.toHaveBeenCalled() // a guest is no bot
  })

  test('a waiting request', async () => {
    mount({ requests: [{ id: 'r1', guestName: 'Anna', device: 'Anna MacBook Air', login: 'a@example.com', number: '123456', bots: ['Nim'], at: Date.now() - 3 * 60_000, accessUntil: null }] })
    const list = within(await screen.findByRole('region', { name: 'Waiting for your approval' }))
    expect(list.getByText('Anna')).toBeInTheDocument()
    expect(list.getByText('Anna MacBook Air · Nim · asked to join 3 min ago')).toBeInTheDocument()
  })

  test('a sent invite can only be cancelled', async () => {
    const { api, push } = mount({ invites: [{ id: 'i1', guestName: 'Anna', expiresAt: Date.now() + DAY, bots: ['Nim'] }] })
    const list = within(await screen.findByRole('region', { name: 'Invites you sent' }))
    expect(list.getAllByRole('button')).toHaveLength(1)
    expect(list.getByText(/shown only once/)).toBeInTheDocument()
    await userEvent.click(list.getByRole('button', { name: 'Cancel invite: Anna' }))
    expect(api.sharingCancelInvite).toHaveBeenCalledWith('i1')
    push(overview())
    expect(screen.queryByText('Invites you sent')).toBeNull()
  })

  test('follows the pushes, until it is closed', async () => {
    const { push, off, view } = mount()
    await mainSwitch()
    push(overview({ guests: [guest()] }))
    expect(screen.getByText('Ben')).toBeInTheDocument()
    view.unmount()
    expect(off).toHaveBeenCalled()
  })

  test('a push that comes before the first answer is not undone by it', async () => {
    let answer: (o: SharingOverview) => void = () => {}
    const { push } = mount({}, { sharingGet: vi.fn(() => new Promise<SharingOverview>((r) => (answer = r))) })
    await waitFor(() => expect(window.nisso.sharingGet).toHaveBeenCalled())
    push(overview({ guests: [guest()] }))
    await act(async () => answer(overview()))
    expect(screen.getByText('Ben')).toBeInTheDocument()
  })
})

describe('invite', () => {
  test('from the name to the string', async () => {
    const { api } = mount()
    await toRules(['Nim'], '  Anna ')
    expect(await screen.findByRole('heading', { name: 'Sharing Nim' })).toHaveFocus()
    await userEvent.click(screen.getByRole('switch', { name: 'Web search and reading pages' }))
    await userEvent.click(btn('Next: the invite'))
    expect(api.sharingInvite).toHaveBeenCalledWith({ guestName: 'Anna', accessUntil: null, shares: [{ sourceProfile: 'nim', rules: { ...RULES, webSearch: true } }] })
    const d = within(await screen.findByRole('dialog', { name: 'Invite: Anna' }))
    expect(d.getByText(INVITE)).toBeInTheDocument()
    expect(d.getByText(/can be used once/)).toBeInTheDocument()
    expect(d.getByText(/you also have to approve them/)).toBeInTheDocument()
    expect(d.getByText(/anna-mac\.example\.ts\.net/)).toBeInTheDocument()
    await userEvent.click(d.getByRole('button', { name: 'Copy the invite' }))
    expect(copied).toHaveBeenCalledWith(INVITE)
    expect(await d.findByText('Copied.')).toBeInTheDocument()
    await userEvent.click(d.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByText(INVITE)).toBeNull())
    await waitFor(() => expect(btn('Invite a guest')).toHaveFocus())
    expect(api.sharingGet).toHaveBeenCalledTimes(2)
  })

  test('the string is not lost by one press of Escape', async () => {
    mount()
    await toRules()
    await userEvent.click(btn('Next: the invite'))
    await screen.findByText(INVITE)
    await userEvent.keyboard('{Escape}')
    expect(screen.getByText(INVITE)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(/You have not copied the invite yet/)
    await userEvent.click(btn('Close without copying'))
    await waitFor(() => expect(screen.queryByText(INVITE)).toBeNull())
  })

  test('a copy that fails is said', async () => {
    copied.mockRejectedValue(new Error('no'))
    mount()
    await toRules()
    await userEvent.click(btn('Next: the invite'))
    await userEvent.click(await screen.findByRole('button', { name: 'Copy the invite' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/It could not be copied/)
  })

  test('several bots: the rules of each, and two may not get the same folder', async () => {
    const { api } = mount()
    await toRules(['Nim', 'Tess'])
    expect(await screen.findByRole('heading', { name: 'Sharing Nim' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('switch', { name: 'Access to a folder' }))
    await screen.findByText('/Users/g/anna')
    await userEvent.click(btn('Next bot'))
    expect(await screen.findByRole('heading', { name: 'Sharing Tess' })).toHaveFocus()
    await userEvent.click(screen.getByRole('switch', { name: 'Access to a folder' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Another share already uses this folder/)
    await userEvent.click(btn('Back'))
    expect(await screen.findByRole('heading', { name: 'Sharing Nim' })).toBeInTheDocument()
    expect(screen.getByText('/Users/g/anna')).toBeInTheDocument()
    await userEvent.click(btn('Next bot'))
    await userEvent.click(btn('Next: the invite'))
    expect(api.sharingInvite).toHaveBeenCalledWith(
      expect.objectContaining({ shares: [{ sourceProfile: 'nim', rules: { ...RULES, folder: { path: '/Users/g/anna', write: false } } }, { sourceProfile: 'tess', rules: RULES }] })
    )
  })

  test('back keeps what was filled in', async () => {
    mount()
    await toRules()
    await userEvent.click(await screen.findByRole('button', { name: 'Back' }))
    expect(await screen.findByLabelText('Who are you inviting?')).toHaveValue('Anna')
    expect(await screen.findByRole('switch', { name: 'Nim' })).toHaveAttribute('aria-checked', 'true')
  })

  test('cancel on the rules page goes back to the overview', async () => {
    const { api } = mount()
    await toRules()
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(btn('Invite a guest')).toHaveFocus())
    expect(api.sharingInvite).not.toHaveBeenCalled()
  })

  test('cancel asks before it drops rules that were changed', async () => {
    const { api } = mount()
    await toRules()
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    await userEvent.click(btn('Cancel'))
    const d = within(await screen.findByRole('dialog', { name: 'Drop this invite?' }))
    await userEvent.click(d.getByRole('button', { name: 'Keep going' }))
    expect(screen.getByRole('switch', { name: 'Web search and reading pages' })).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(btn('Cancel'))
    await userEvent.click(await screen.findByRole('button', { name: 'Drop it' }))
    await waitFor(() => expect(btn('Invite a guest')).toHaveFocus())
    expect(api.sharingInvite).not.toHaveBeenCalled()
  })

  test.each(['Cancel', '{Escape}'])('after going back too, it asks before it drops them (%s)', async (how) => {
    const { api } = mount()
    await toRules()
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    await userEvent.click(btn(/Back/))
    const leave = async () => (how === 'Cancel' ? userEvent.click(btn('Cancel')) : userEvent.keyboard(how))
    await screen.findByRole('dialog', { name: 'Invite a guest' })
    await leave()
    await userEvent.click(within(await screen.findByRole('dialog', { name: 'Drop this invite?' })).getByRole('button', { name: 'Keep going' }))
    expect(await screen.findByLabelText('Who are you inviting?')).toHaveValue('Anna')
    await leave()
    await userEvent.click(await screen.findByRole('button', { name: 'Drop it' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(btn('Invite a guest')).toHaveFocus())
    expect(api.sharingInvite).not.toHaveBeenCalled()
  })

  test('no invite is made while a folder is being chosen, and no rule is changed while one is made', async () => {
    let picked: (v: string | null) => void = () => {}
    mount(undefined, { sharingPickFolder: vi.fn(() => new Promise<string | null>((r) => (picked = r))), sharingInvite: vi.fn(() => new Promise(() => {})) })
    await toRules()
    await userEvent.click(await screen.findByRole('switch', { name: 'Access to a folder' }))
    expect(btn('Next: the invite')).toBeDisabled()
    await act(async () => picked(null))
    await userEvent.click(btn('Next: the invite'))
    expect(screen.getByRole('switch', { name: 'Web search and reading pages' })).toBeDisabled()
  })

  test('without a name or a bot it does not go on, and says why', async () => {
    mount()
    await userEvent.click(await screen.findByRole('button', { name: 'Invite a guest' }))
    const name = await screen.findByLabelText('Who are you inviting?')
    await screen.findByRole('switch', { name: 'Nim' })
    await userEvent.click(btn('Next: the rules'))
    expect(screen.getByRole('alert')).toHaveTextContent('Enter who you are inviting.')
    expect(name).toHaveFocus()
    expect(name).toHaveAccessibleDescription(/Enter who you are inviting/)
    await userEvent.type(name, 'Anna')
    await userEvent.click(btn('Next: the rules'))
    expect(screen.getByRole('alert')).toHaveTextContent('Choose at least one bot.')
  })

  test('a bot that cannot be lent says why', async () => {
    mount({}, { sharingSources: vi.fn(async () => [source({ cannot: 'sharing.modelProvider' })]) })
    await userEvent.click(await screen.findByRole('button', { name: 'Invite a guest' }))
    expect(await screen.findByRole('switch', { name: 'Nim' })).toBeDisabled()
    expect(screen.getByText(/has a custom model provider/)).toBeInTheDocument()
  })

  test('bots that cannot be listed: says so', async () => {
    mount({}, { sharingSources: vi.fn(async () => Promise.reject(new Error('gone'))) })
    await userEvent.click(await screen.findByRole('button', { name: 'Invite a guest' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('gone')
  })

  test('access for a week counts from now', async () => {
    const { api } = mount()
    await userEvent.click(await screen.findByRole('button', { name: 'Invite a guest' }))
    await userEvent.selectOptions(await screen.findByLabelText('How long may they use it?'), 'week')
    await userEvent.keyboard('{Escape}')
    await toRules()
    await userEvent.click(await screen.findByRole('button', { name: 'Back' }))
    await userEvent.selectOptions(await screen.findByLabelText('How long may they use it?'), 'week')
    await userEvent.click(btn('Next: the rules'))
    const before = Date.now()
    await userEvent.click(btn('Next: the invite'))
    const until = (api.sharingInvite.mock.calls as unknown as [{ accessUntil: number }][])[0][0].accessUntil
    expect(until).toBeGreaterThanOrEqual(before + 7 * DAY)
    expect(until).toBeLessThan(before + 7 * DAY + 60_000)
  })

  test('access until a date lasts to the end of that day; a past one is refused', async () => {
    const { api } = mount()
    await userEvent.click(await screen.findByRole('button', { name: 'Invite a guest' }))
    await userEvent.type(await screen.findByLabelText('Who are you inviting?'), 'Anna')
    await userEvent.click(await screen.findByRole('switch', { name: 'Nim' }))
    await userEvent.selectOptions(screen.getByLabelText('How long may they use it?'), 'date')
    await userEvent.type(screen.getByLabelText('Last day'), '2020-01-01')
    await userEvent.click(btn('Next: the rules'))
    expect(screen.getByRole('alert')).toHaveTextContent('Choose today or a later day.')
    await userEvent.clear(screen.getByLabelText('Last day'))
    await userEvent.type(screen.getByLabelText('Last day'), '2099-01-10')
    await userEvent.click(btn('Next: the rules'))
    await userEvent.click(btn('Next: the invite'))
    expect(api.sharingInvite).toHaveBeenCalledWith(expect.objectContaining({ accessUntil: new Date(2099, 0, 10, 23, 59, 59, 999).getTime() }))
  })

  test('an invite that fails is said, and nothing filled in is lost; two clicks make one', async () => {
    let fail: (e: Error) => void = () => {}
    const { api } = mount({}, { sharingInvite: vi.fn(() => new Promise((_r, j) => (fail = j))) })
    await toRules()
    const b = btn('Next: the invite')
    await userEvent.dblClick(b)
    expect(api.sharingInvite).toHaveBeenCalledTimes(1)
    await act(async () => fail(new LocalizedError('sharing.memoryNotReady')))
    expect(screen.getByRole('alert')).toHaveTextContent(/memory isn't ready yet/)
    expect(screen.getByRole('heading', { name: 'Sharing Nim' })).toBeInTheDocument()
  })
})

describe('what is left of it on Tailscale', () => {
  const text = encodeError('sharing.unpublish')

  test('off, its address still there: the app says so, and trying again takes it back, not on', async () => {
    const { api } = mount({ on: false, address: null, problem: { code: 'unpublish', text } })
    expect(await screen.findByText(/The sharing address could not be taken down/)).toBeInTheDocument()
    expect(await mainSwitch()).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(btn('Try again'))
    expect(api.sharingSetOn).toHaveBeenCalledWith(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test("another account's is told, and keeps nobody from being invited", async () => {
    mount({ problem: { code: 'otherAccount', text: encodeError('sharing.otherAccount', { name: 'older@example.com' }) } })
    expect(await screen.findByText(/older@example\.com/)).toBeInTheDocument()
    expect(btn('Invite a guest')).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  test('it stands beside what keeps the guests out, and can be put away', async () => {
    const also = { code: 'otherAccount' as const, text: encodeError('sharing.otherAccount', { name: 'older@example.com' }) }
    const { api } = mount({ problem: { code: 'tailscaleOff' }, also }, { sharingPutAway: vi.fn(async () => overview({ problem: { code: 'tailscaleOff' } })) })
    expect(await screen.findByText(/older@example\.com/)).toBeInTheDocument()
    expect(btn('Invite a guest')).toBeDisabled()
    expect(screen.getAllByRole('alert')).toHaveLength(2)
    await userEvent.click(btn("OK, don't show this"))
    expect((api as unknown as { sharingPutAway: unknown }).sharingPutAway).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByText(/older@example\.com/)).toBeNull())
    expect(screen.getAllByRole('alert')).toHaveLength(1)
  })
})

test('a list of guests that cannot be read is not an empty one, nor is sharing off', async () => {
  const { api } = mount({ on: true, unreadable: true, problem: { code: 'broken', text: encodeError('sharing.storeBroken') } })
  expect(await screen.findByText('It cannot be read who your guests are')).toBeInTheDocument()
  expect(screen.getByText(/list of shares is damaged/)).toBeInTheDocument()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByText(/No .* yet/)).toBeNull()
  await userEvent.click(btn('Turn off'))
  expect(api.sharingSetOn).toHaveBeenCalledWith(false)
})

test('a Mac that is not the home shares nothing, and there is nothing to try again', async () => {
  mount({}, { sharingGet: vi.fn(async () => Promise.reject(new LocalizedError('sharing.notHome'))) })
  expect(await screen.findByText(/isn't the home/i)).toBeInTheDocument()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
})

test('what former guests taught is listed, and can be forgotten', async () => {
  const ended = [{ share: 's9', botName: 'Nim', guestName: 'Dora', endedAt: Date.now(), memories: 2 as number | null }]
  const sharingForget = vi.fn(async () => undefined)
  const { view } = mount({}, {
    sharingEnded: vi.fn(async () => ended),
    sharingMemories: vi.fn(async () => [{ id: 'm1', text: 'Dora drinks coffee', date: null, kind: 'memory' }]),
    sharingForget
  })
  const list = within(await screen.findByRole('region', { name: 'What former guests taught' }))
  expect(list.getByText(/Dora/)).toBeInTheDocument()
  await userEvent.click(list.getByRole('button'))
  expect(await screen.findByText('Dora drinks coffee')).toBeInTheDocument()
  await userEvent.click(btn(/^Take out/))
  const yes = within(await screen.findByRole('dialog')).getAllByRole('button')
  await userEvent.click(yes[yes.length - 1])
  await waitFor(() => expect(sharingForget).toHaveBeenCalledWith('s9', expect.anything()))
  view.unmount()
})

test("a guest's page opens from elsewhere", async () => {
  openGuest('g1')
  mount({ guests: [guest({ id: 'g1', name: 'Anna', shares: [share()] })] }, { sharingLog: vi.fn(async () => []), sharingMemories: vi.fn(async () => []) })
  expect(await screen.findByRole('heading', { name: 'Anna' })).toBeInTheDocument()
})
