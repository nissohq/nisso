import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { makeInvite } from '../../shared/sharing-protocol'
import { createPaneStore } from '../pane/store'
import { GuestTab } from './GuestTab'
import { SharingSection } from '../settings/sharing/SharingSection'
import { openJoin } from './joinSignal'
import { HostGroups } from './HostGroups'
import { RemoteBotPage } from './RemoteBotPage'
import { StateLine } from './ConnectionState'
import { UNLIMITED } from '../../shared/sharing'
import { BOT, connected, CONN, lent, mockGuest, S1, show } from './testApi'

describe('joining', () => {
  const invite = () => screen.getByLabelText('Paste the whole invite you got from the owner.')

  test('says who can read it before anything is pasted; then the number, and waiting', async () => {
    const m = mockGuest([])
    const v = show(<GuestTab />)
    expect(await screen.findByText('The owner can read the conversations')).toBeInTheDocument()
    expect(screen.getByText(/They are kept on their machine/)).toBeInTheDocument()
    const join = screen.getByRole('button', { name: 'Join' })
    expect(join).toBeDisabled()
    await userEvent.type(invite(), 'nisso1.abc')
    await userEvent.click(join)
    expect(m.api.guestJoin).toHaveBeenCalledWith('nisso1.abc')
    const joining = connected({ state: 'joining', number: '482913', hostName: null, bots: [] })
    m.changed([joining])
    let dialog = await screen.findByRole('dialog', { name: 'Waiting for the owner to let you in' })
    expect(within(dialog).getByText('482 913')).toBeInTheDocument()
    m.changed([connected()])
    dialog = screen.getByRole('dialog', { name: 'Oscar let you in' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(v.nav.openBot).toHaveBeenCalledWith(BOT)
  })

  test('can be given up', async () => {
    const m = mockGuest([connected({ state: 'joining', number: '482913', hostName: null, bots: [] })])
    show(<GuestTab />)
    expect(await screen.findByText('482 913')).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Show' }))
    const dialog = screen.getByRole('dialog')
    // Closing it is not giving up.
    expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(m.api.guestForget).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: "Don't join" }))
    expect(m.api.guestForget).toHaveBeenCalledWith(CONN)
  })

  test('a host that did not let in', async () => {
    const m = mockGuest([connected({ state: 'joining', number: '482913', hostName: null, bots: [] })])
    show(<GuestTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Show' }))
    m.changed([connected({ state: 'ended', hostName: null, bots: [] })])
    await userEvent.click(within(screen.getByRole('dialog', { name: "You couldn't join" })).getByRole('button', { name: 'OK' }))
    expect(m.api.guestForget).toHaveBeenCalledWith(CONN)
  })

  test('the first one that fails keeps its invite, though the connection was in the list meanwhile', async () => {
    const m = mockGuest([])
    let fail = (_: Error): void => {}
    // As the real one: the entry is pushed first, and again when it is taken out.
    m.api.guestJoin.mockImplementation(() => new Promise((_r, f) => (fail = f)))
    show(<GuestTab />)
    await screen.findByText('Got an invite?')
    await userEvent.type(invite(), 'nisso1.abc{Enter}')
    m.changed([connected({ state: 'joining', number: null, hostName: null, bots: [] })])
    expect(invite()).toHaveValue('nisso1.abc')
    m.changed([])
    await act(async () => fail(new Error("Error invoking remote method 'x': Error: ⟦guest.inviteRefused⟧{}")))
    expect(screen.getByRole('alert')).toHaveTextContent('This invite can no longer be used.')
    expect(invite()).toHaveValue('nisso1.abc')
  })

  test('the first one that succeeds shows the number, though its entry comes before the answer', async () => {
    const m = mockGuest([])
    const entry = connected({ state: 'joining', number: '482913', hostName: null, bots: [] })
    m.api.guestJoin.mockImplementation(async () => {
      m.changed([{ ...entry, number: null }])
      m.changed([entry])
      return entry
    })
    show(<GuestTab />)
    await screen.findByText('Got an invite?')
    await userEvent.type(invite(), 'nisso1.abc{Enter}')
    expect(within(await screen.findByRole('dialog')).getByText('482 913')).toBeInTheDocument()
    expect(screen.queryByText('Got an invite?')).toBeNull()
  })

  test('an invite that is none: says so, and stays', async () => {
    const m = mockGuest([])
    m.api.guestJoin.mockRejectedValue(new Error("Error invoking remote method 'x': Error: ⟦guest.badInvite⟧{}"))
    Object.assign(window.nisso, m.api)
    show(<GuestTab />)
    await screen.findByText('Got an invite?')
    await userEvent.type(invite(), 'x{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent("This isn't a valid invite")
    expect(invite()).toHaveValue('x')
  })

  test.each([
    ['tailnet', /can't be reached right now.* Check that Tailscale is on here/],
    ['public', /can't be reached right now.* It may be asleep or turned off/]
  ] as const)('a host that cannot be reached: what to look at, by the way of the invite (%s)', async (door, says) => {
    const m = mockGuest([])
    m.api.guestJoin.mockRejectedValue(new Error("Error invoking remote method 'x': Error: ⟦guest.unreachable⟧{}"))
    show(<GuestTab />)
    await screen.findByText('Got an invite?')
    await userEvent.type(invite(), makeInvite('https://mac.tail.ts.net', 'A'.repeat(43), door))
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent(says)
  })

  test('the list that cannot be read', async () => {
    const m = mockGuest()
    m.api.guestConnections.mockRejectedValue(new Error("Error invoking remote method 'x': Error: ⟦guest.storeBroken⟧{}"))
    show(<GuestTab />)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('Got an invite?')).toBeNull()
  })
})

describe('connections', () => {
  test('each host, its bots and what they may do; another can be added', async () => {
    mockGuest([connected({ expiresAt: new Date(2027, 0, 10).getTime() }), connected({ id: 'ffffffffffffffff', hostName: 'Paula', state: 'unreachable', bots: [], lastSeenAt: Date.now() - 2 * 3600_000 })])
    const v = show(<GuestTab />)
    const g = within(await screen.findByRole('region', { name: "Oscar's Nisso" }))
    expect(g.getByText('Connected')).toBeInTheDocument()
    expect(g.getByText('Shared memory, reads and writes common, web search, Calendar')).toBeInTheDocument()
    expect(g.getByText('Until January 10, 2027')).toBeInTheDocument()
    await userEvent.click(g.getByRole('button', { name: 'Open Researcher' }))
    expect(v.nav.openBot).toHaveBeenCalledWith(BOT)
    const p = within(screen.getByRole('region', { name: "Paula's Nisso" }))
    expect(p.getByText("Can't be reached")).toBeInTheDocument()
    expect(p.getByText(/^Last seen: 2 hours ago\. Check that Tailscale is on here/)).toBeInTheDocument()
    expect(screen.queryByText('Got an invite?')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Add another Nisso' }))
    expect(screen.getByText('Got an invite?')).toBeInTheDocument()
  })

  test('leaving asks first, and says what is lost; the way back has the focus', async () => {
    const m = mockGuest()
    show(<GuestTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect: Oscar' }))
    const dialog = screen.getByRole('dialog', { name: 'Disconnect from Oscar?' })
    expect(dialog).toHaveTextContent('you can no longer reach your conversations with them')
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    expect(m.api.guestForget).not.toHaveBeenCalled()
    m.api.guestForget.mockRejectedValueOnce(new Error("Error invoking remote method 'x': Error: ⟦guest.cannotStore⟧{}"))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(m.api.guestForget).toHaveBeenCalledWith(CONN)
  })
})

describe('whatever a host sent, or was stored', () => {
  test.each([1e300, -1e300, 8.7e15, NaN, Infinity])('a date that is none (%s) keeps nobody from leaving', async (n) => {
    const m = mockGuest([connected({ expiresAt: n, lastSeenAt: n, state: 'unreachable' })])
    show(<GuestTab />)
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect: Oscar' }))
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Disconnect' }))
    expect(m.api.guestForget).toHaveBeenCalledWith(CONN)
  })

  test.each([1e300, NaN])('the page of the bot stands it too: %s', async (n) => {
    mockGuest([connected({ expiresAt: n, lastSeenAt: n, state: 'unreachable' })])
    show(<RemoteBotPage profile={BOT} />)
    expect(await screen.findByText('No end date')).toBeInTheDocument()
  })

  test('one that never let in is not called ended', async () => {
    mockGuest([connected({ state: 'ended', hostName: null, bots: [] })])
    const a = show(<GuestTab />)
    expect(await screen.findByText('Did not work out')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/ended|took your access back/i)
    a.unmount()
    show(<HostGroups />)
    expect(document.body.textContent).toContain('did not work out')
    expect(document.body.textContent).not.toContain('ended')
  })

  test('nor is its page', async () => {
    mockGuest([connected({ state: 'ended', hostName: null, bots: [] })])
    show(<RemoteBotPage profile={BOT} />)
    expect(await screen.findByRole('heading', { name: "You couldn't join" })).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/ended|no longer shares|took your access back/i)
  })
})

describe('"paste a new invite"', () => {
  const settings = (): void => {
    Object.assign(window.nisso, { sharingGet: async () => null, onSharingChanged: () => () => {} })
  }

  test('opens the tab of the hosts with the form, once', async () => {
    const m = mockGuest([connected({ state: 'ended' })])
    settings()
    const a = show(<RemoteBotPage profile={BOT} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Paste a new invite' }))
    expect(a.nav.navigate).toHaveBeenCalledWith('settings')
    a.unmount()
    m.changed([connected({ state: 'ended' })])
    const b = show(<SharingSection />)
    expect(await screen.findByText('Got an invite?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Shared by me' }))
    await userEvent.click(screen.getByRole('button', { name: 'Shared with me' }))
    expect(screen.queryByText('Got an invite?')).toBeNull()
    b.unmount()
    show(<SharingSection />)
    expect(screen.queryByText('Got an invite?')).toBeNull()
  })

  test('also when the settings are open already', async () => {
    mockGuest([connected()])
    settings()
    show(<SharingSection />)
    act(() => openJoin())
    expect(await screen.findByText('Got an invite?')).toBeInTheDocument()
  })

  test('one that led nowhere is forgotten', async () => {
    mockGuest([connected()])
    settings()
    act(() => openJoin())
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000)
    show(<SharingSection />)
    await act(async () => {})
    expect(screen.getByRole('button', { name: 'Shared by me' })).toHaveAttribute('aria-pressed', 'true')
    vi.restoreAllMocks()
  })
})

describe('in the sidebar', () => {
  test('the bot whose conversation is on screen is marked', async () => {
    mockGuest()
    const v = show(<HostGroups chat={BOT} />)
    const row = await screen.findByRole('button', { name: "Researcher, runs on Oscar's machine" })
    expect(row).toHaveAttribute('aria-current', 'true')
    Object.assign(v.nav, { bot: BOT })
    v.again(<HostGroups chat="default" />)
    expect(row).not.toHaveAttribute('aria-current')
    v.again(<HostGroups chat={null} />)
    expect(row).toHaveAttribute('aria-current', 'true')
  })

  test('a group for each host, with its state', async () => {
    const m = mockGuest([connected(), connected({ id: 'ffffffffffffffff', hostName: 'Paula', state: 'unreachable', bots: [] }), connected({ id: 'eeeeeeeeeeeeeeee', state: 'joining' })])
    const v = show(<HostGroups />)
    const g = within(await screen.findByRole('region', { name: "Oscar's Nisso" }))
    expect(g.getByRole('img', { name: 'connected' })).toBeInTheDocument()
    await userEvent.click(g.getByRole('button', { name: "Researcher, runs on Oscar's machine" }))
    expect(v.nav.openBot).toHaveBeenCalledWith(BOT)
    expect(screen.getAllByRole('region')).toHaveLength(2)
    await userEvent.click(within(screen.getByRole('region', { name: "Paula's Nisso" })).getByRole('button', { name: /can't be reached/ }))
    expect(v.nav.openBot).toHaveBeenLastCalledWith('remote:ffffffffffffffff:-')
    m.changed([])
    expect(screen.queryAllByRole('region')).toHaveLength(0)
  })

  test('nothing without connections, or where there is no sharing', async () => {
    const m = mockGuest([])
    const { container } = show(<HostGroups />)
    await waitFor(() => expect(m.api.guestConnections).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})

describe("the bot's page", () => {
  test('of one that is no longer shared: the others of the host, and its connection', async () => {
    mockGuest([connected({ bots: [lent({ share: 'bbbb000000000002', name: 'Secretary' })] })])
    const v = show(<RemoteBotPage profile={BOT} />)
    expect(await screen.findByRole('heading', { name: 'This bot is no longer available' })).toBeInTheDocument()
    expect(screen.queryByText('Shared bot')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Open Secretary' }))
    expect(v.nav.openBot).toHaveBeenCalledWith(BOT.replace('aaaa000000000001', 'bbbb000000000002'))
    await userEvent.click(screen.getByRole('button', { name: 'Connections' }))
    expect(v.nav.navigate).toHaveBeenCalledWith('settings')
    // What leads there shows the connections, without the form.
    Object.assign(window.nisso, { sharingGet: async () => null, onSharingChanged: () => () => {} })
    show(<SharingSection />)
    expect(await screen.findByRole('region', { name: "Oscar's Nisso" })).toBeInTheDocument()
    expect(screen.queryByText('Got an invite?')).toBeNull()
  })

  test("what the host wrote of the bot is said to be the host's", async () => {
    mockGuest([connected({ bots: [lent({ description: 'The customer service of your bank.' })] })])
    show(<RemoteBotPage profile={BOT} />)
    expect(within(await screen.findByRole('region', { name: "Oscar's description of the bot" })).getByText('The customer service of your bank.')).toBeInTheDocument()
  })

  test('a bot without a daily limit', async () => {
    mockGuest([connected({ bots: [lent({ dailyLimit: UNLIMITED, remaining: UNLIMITED - 37 })] })])
    show(<RemoteBotPage profile={BOT} />)
    expect(await screen.findByText('37 messages, unlimited')).toBeInTheDocument()
  })

  test('its rules in words, what is left of today, and the conversations', async () => {
    const m = mockGuest([connected({ bots: [lent({ name: 'Researcher' }, { folder: null, memory: 'own' })] })])
    m.api.sessions.mockResolvedValue([{ id: S1, title: 'Balaton', preview: 'a', lastActive: Date.now() / 1000, source: null, profile: BOT }])
    const v = show(<RemoteBotPage profile={BOT} />)
    const rules = within(await screen.findByRole('region', { name: 'What it can do' }))
    expect(rules.getByText("Oscar sets this; you can't change it.")).toBeInTheDocument()
    expect(rules.getByText('Separate memory')).toBeInTheDocument()
    expect(rules.getByText('You got no folder with this bot.')).toBeInTheDocument()
    expect(rules.getByText('Calendar')).toBeInTheDocument()
    expect(rules.getAllByText('Available')).toHaveLength(3)
    expect(rules.getAllByText('No')).toHaveLength(3) // files, terminal, and the guest's own MCPs
    expect(screen.getByText('12 / 50 messages')).toBeInTheDocument()
    expect(screen.getByText('No end date')).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: /Balaton/ }))
    expect(v.nav.openSession).toHaveBeenCalledWith(S1, BOT)
    await userEvent.click(screen.getByRole('button', { name: 'New conversation' }))
    expect(v.nav.openSession).toHaveBeenCalledWith('', BOT)
    // It stays when the host goes away.
    m.changed([connected({ state: 'unreachable' })])
    expect(screen.getByRole('button', { name: /Balaton/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Try now' })).toBeInTheDocument()
    m.changed([connected({ state: 'ended' })])
    expect(screen.getByRole('heading', { name: "You can no longer reach Oscar's bots" })).toBeInTheDocument()
  })
})

test("nothing of a lent bot's conversation is kept on the disk", () => {
  const store = createPaneStore(window.localStorage)
  store.open({ kind: 'chat', title: 'own', sessionId: 's1', profile: 'default' })
  store.open({ kind: 'chat', title: 'stranger secret', sessionId: S1, profile: BOT })
  const kept = JSON.stringify({ ...window.localStorage })
  expect(kept).toContain('own')
  expect(kept).not.toContain('secret')
})

test('a state it does not know draws no empty line', () => {
  mockGuest([])
  show(<StateLine remote={{ connection: null, host: 'Oscar', reach: 'other' as never, bot: null }} />)
  expect(screen.queryByRole('status')).toBeNull()
})
