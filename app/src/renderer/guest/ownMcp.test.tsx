import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { GUEST_TOOLS } from '../../shared/chat'
import { ChatView } from '../chat/ChatView'
import { GuestTab } from './GuestTab'
import { GuestToolStack } from './GuestToolCard'
import { RemoteBotPage } from './RemoteBotPage'
import { BOT, connected, CONN, lent, mockGuest, ownMcp, question, S1, S2, show } from './testApi'

const allowing = (o: Parameters<typeof connected>[0] = {}) => connected({ bots: [lent({}, { guestMcp: true })], ...o })

const VIEW = ownMcp({
  servers: [
    { name: 'gmail', lent: true, state: 'on', always: ['search'], alwaysFor: [{ tool: 'search', bots: ['Researcher'] }], tools: 3, leftOut: 0 },
    { name: 'files', lent: true, state: 'starting', always: [], alwaysFor: [], tools: 0, leftOut: 0 },
    { name: 'notes', lent: true, state: 'failed', always: [], alwaysFor: [], tools: 0, leftOut: 0 },
    { name: 'calendar', lent: false, state: 'off', always: [], alwaysFor: [], tools: 0, leftOut: 0 }
  ],
  refused: [{ name: 'drive', why: 'oauth' }]
})

async function openPage(view = VIEW, list = [allowing()]) {
  const m = mockGuest(list)
  m.api.guestOwnMcp.mockResolvedValue(view)
  const v = show(<GuestTab />)
  await userEvent.click(await screen.findByRole('button', { name: 'Set up your own MCPs: Oscar' }))
  await screen.findByRole('heading', { name: "Your own MCPs in Oscar's Nisso" })
  await act(async () => {})
  return { ...m, ...v }
}

const sw = (name: string) => screen.getByRole('switch', { name })

describe('screen 16: own MCP servers', () => {
  test('a switch per server, its state in words, its "always" tools, refused ones with why, and what is good to know', async () => {
    const m = await openPage()
    expect(m.api.guestOwnMcp).toHaveBeenCalledWith(CONN)
    expect(sw('gmail')).toHaveAttribute('aria-checked', 'true')
    expect(sw('calendar')).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText('Lends 3 tools')).toBeInTheDocument()
    expect(screen.getByText('Starting…')).toBeInTheDocument()
    expect(screen.getByText(/It didn't start/)).toBeInTheDocument()
    // The tool count shows only once it is on.
    expect(screen.queryByText(/0 tool/)).toBeNull()
    const always = screen.getByRole('group', { name: 'gmail: always allowed' })
    expect(within(always).getByText('search')).toBeInTheDocument()
    expect(within(always).getByText('For this bot only: Researcher')).toBeInTheDocument()
    m.api.guestForgetAlways.mockResolvedValue(VIEW)
    await userEvent.click(within(always).getByRole('button', { name: 'Undo: search' }))
    expect(m.api.guestForgetAlways).toHaveBeenCalledWith(CONN, 'gmail', 'search')
    const refused = screen.getByRole('region', { name: "Can't be lent" })
    expect(within(refused).getByText('drive')).toBeInTheDocument()
    expect(within(refused).getByText("needs a sign-in; you can't lend this yet")).toBeInTheDocument()
    expect(within(refused).queryByRole('switch')).toBeNull()
    const know = screen.getByRole('region', { name: 'Good to know' })
    for (const line of [
      'It runs on your Mac; your passwords stay with you',
      'Only while your Nisso is open.',
      'Oscar can read what the bot gets back',
      'The result passes through their Mac.',
      "Such a conversation doesn't write to shared memory",
      "So your emails don't end up in the bot's memories."
    ])
      expect(within(know).getByText(line)).toBeInTheDocument()
    // Task 7: what redaction cannot do.
    expect(within(know).getByText(/hands back a password in another form.*we can't hide it/)).toBeInTheDocument()
  })

  test('switching one on lends it, and the answer is shown', async () => {
    const m = await openPage()
    m.api.guestLendMcp.mockResolvedValue(ownMcp({ servers: [{ name: 'calendar', lent: true, state: 'starting', always: [], alwaysFor: [], tools: 0, leftOut: 0 }] }))
    await userEvent.click(sw('calendar'))
    expect(m.api.guestLendMcp).toHaveBeenCalledWith(CONN, 'calendar', true)
    expect(await screen.findByText('Starting…')).toBeInTheDocument()
    expect(sw('calendar')).toHaveAttribute('aria-checked', 'true')
  })

  test('a failure to lend says why', async () => {
    const m = await openPage()
    m.api.guestLendMcp.mockRejectedValue(new Error("Error invoking remote method 'x': Error: ⟦guest.mcpUnknown⟧{}"))
    await userEvent.click(sw('calendar'))
    expect(await screen.findByRole('alert')).toHaveTextContent("This MCP can't be lent")
  })

  test('it stays current: a server that comes on, or fails, after the main process says so', async () => {
    const m = await openPage(ownMcp({ servers: [{ name: 'gmail', lent: true, state: 'starting', always: [], alwaysFor: [], tools: 0, leftOut: 0 }] }))
    expect(screen.getByText('Starting…')).toBeInTheDocument()
    m.api.guestOwnMcp.mockResolvedValue(ownMcp({ servers: [{ name: 'gmail', lent: true, state: 'on', always: [], alwaysFor: [], tools: 1, leftOut: 0 }] }))
    m.mcpChanged()
    expect(await screen.findByText('Lends 1 tool')).toBeInTheDocument()
    m.api.guestOwnMcp.mockResolvedValue(ownMcp({ servers: [{ name: 'gmail', lent: true, state: 'failed', always: [], alwaysFor: [], tools: 0, leftOut: 0 }] }))
    m.mcpChanged()
    expect(await screen.findByText(/It didn't start/)).toBeInTheDocument()
  })

  test('R13: a tool allowed for good for several bots says that Undo takes it back for all of them', async () => {
    await openPage(ownMcp({ servers: [{ name: 'gmail', lent: true, state: 'on', always: ['search'], alwaysFor: [{ tool: 'search', bots: ['Researcher', 'Cleo'] }], tools: 2, leftOut: 0 }] }))
    expect(screen.getByText('For these bots: Researcher, Cleo. Undo takes it back for all of them.')).toBeInTheDocument()
  })

  test('final review, Important 1: what one offer could not hold is said, in plain words', async () => {
    await openPage(
      ownMcp({
        servers: [
          { name: 'gmail', lent: true, state: 'on', always: [], alwaysFor: [], tools: 4, leftOut: 3 },
          { name: 'files', lent: true, state: 'on', always: [], alwaysFor: [], tools: 0, leftOut: 5 }
        ]
      })
    )
    expect(screen.getByText('Lends 4 tools; 3 are left out: at most 64 tools can be lent at once.')).toBeInTheDocument()
    expect(screen.getByText(/^Not lent now: at most 16 MCPs and 64 tools/)).toBeInTheDocument()
  })

  test('a lent server whose host is away says when it runs', async () => {
    await openPage(ownMcp({ servers: [{ name: 'gmail', lent: true, state: 'off', always: [], alwaysFor: [], tools: 0, leftOut: 0 }] }))
    expect(screen.getByText("Starts when Oscar's Nisso can be reached.")).toBeInTheDocument()
  })

  test('a host that does not allow it: no row and no page', async () => {
    const m = mockGuest([connected()])
    show(<GuestTab />)
    await screen.findByText("Oscar's Nisso")
    expect(screen.queryByText('Your own MCPs')).toBeNull()
    expect(m.api.guestOwnMcp).not.toHaveBeenCalled()
  })

  test('a host that takes it back while the page is open: the page goes', async () => {
    const m = await openPage()
    m.changed([connected()])
    await waitFor(() => expect(screen.queryByRole('heading', { name: "Your own MCPs in Oscar's Nisso" })).toBeNull())
    expect(screen.queryByText('Your own MCPs')).toBeNull()
  })

  test('the page goes back to the list', async () => {
    await openPage()
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('Your own MCPs')).toBeInTheDocument()
  })
})

describe('screen 17: the card', () => {
  async function chat(open = {}, list = [allowing()]) {
    const m = mockGuest(list, open)
    const v = show(
      <>
        <ChatView storedId={S1} profile={BOT} />
        <GuestToolStack />
      </>
    )
    await screen.findByRole('heading', { name: 'Researcher' })
    await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
    await act(async () => {})
    return { ...m, ...v }
  }

  test('in the conversation it names: who wants what, the arguments as text, the hint, and three answers', async () => {
    const m = await chat()
    m.ask(question({ readOnly: true, args: { query: '<b>bold</b> https://evil.example/x', n: 2 } }))
    const card = screen.getByRole('group', { name: 'Researcher wants this from your gmail: search' })
    expect(within(card).getByText(/<b>bold<\/b> https:\/\/evil\.example\/x/)).toBeInTheDocument()
    expect(card.querySelector('b, a, [href]')).toBeNull()
    expect(within(card).getByText('Read-only (says the server)')).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'Allow' })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'Deny' })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: 'search: always allow' })).toBeInTheDocument()
    expect(within(card).getByText('“Always” is for this bot only: Researcher.')).toBeInTheDocument()
    // Not twice: the stack leaves it to the conversation on screen.
    expect(screen.getAllByRole('group', { name: 'Researcher wants this from your gmail: search' })).toHaveLength(1)
    await userEvent.click(within(card).getByRole('button', { name: 'Allow' }))
    expect(m.api.guestAnswerTool).toHaveBeenCalledWith('q1', 'once')
    m.done('q1')
    expect(screen.queryByRole('group', { name: 'Researcher wants this from your gmail: search' })).toBeNull()
  })

  test('the other answers', async () => {
    const m = await chat()
    m.ask(question())
    await userEvent.click(screen.getByRole('button', { name: 'search: always allow' }))
    expect(m.api.guestAnswerTool).toHaveBeenCalledWith('q1', 'always')
    m.ask(question({ id: 'q2' }))
    const cards = screen.getAllByRole('group', { name: 'Researcher wants this from your gmail: search' })
    await userEvent.click(within(cards[1]).getByRole('button', { name: 'Deny' }))
    expect(m.api.guestAnswerTool).toHaveBeenCalledWith('q2', 'refuse')
  })

  test('no read-only label without the hint; long arguments are cut', async () => {
    const m = await chat()
    m.ask(question({ args: { text: 'x'.repeat(5000) + 'END' } }))
    const card = screen.getByRole('group', { name: 'Researcher wants this from your gmail: search' })
    expect(within(card).queryByText('Read-only (says the server)')).toBeNull()
    const args = card.querySelector('.gs-tool-args')!
    expect(args.textContent!.endsWith('…')).toBe(true)
    expect(args.textContent).not.toContain('END')
    expect(args.textContent!.length).toBeLessThan(1200)
  })

  test('a question of another conversation is not in this one; it waits in the stack, which opens it', async () => {
    const m = await chat()
    m.ask(question({ id: 'q9', session: S2 }))
    const stack = screen.getByRole('region', { name: 'Bots want to use your own MCPs' })
    const card = within(stack).getByRole('group', { name: 'Researcher wants this from your gmail: search' })
    expect(document.querySelector('.chat .gs-tool')).toBeNull()
    await userEvent.click(within(card).getByRole('button', { name: 'Open the conversation' }))
    expect(m.nav.openSession).toHaveBeenCalledWith(S2, BOT)
  })

  test('R14: with no conversation on screen, the card is still there and can be answered', async () => {
    const m = mockGuest([allowing()])
    show(<GuestToolStack />)
    m.ask(question())
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(m.api.guestAnswerTool).toHaveBeenCalledWith('q1', 'refuse')
    m.done('q1')
    expect(screen.queryByRole('region', { name: 'Bots want to use your own MCPs' })).toBeNull()
  })

  test('a failed answer says so', async () => {
    const m = await chat()
    m.api.guestAnswerTool.mockRejectedValue(new Error("Error invoking remote method 'x': Error: ⟦guest.unknown⟧{}"))
    m.ask(question())
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This connection is no longer there.')
  })
})

describe('the memory banner', () => {
  const BANNER = 'In this conversation the bot can reach your own MCPs, so this conversation no longer writes to shared memory.'

  async function chat(open: object, memory: 'shared' | 'read' | 'own' = 'shared') {
    const m = mockGuest([connected({ bots: [lent({}, { guestMcp: true, memory })] })], open)
    show(<ChatView storedId={S1} profile={BOT} />)
    await screen.findByRole('heading', { name: 'Researcher' })
    await waitFor(() => expect(m.api.chatOpen).toHaveBeenCalled())
    await act(async () => {})
    return m
  }

  test('shown when the tools were on offer and the memory is shared', async () => {
    await chat({ guestTools: true })
    expect(screen.getByText(BANNER)).toBeInTheDocument()
  })

  test('from the turn the host says so', async () => {
    const m = await chat({})
    expect(screen.queryByText(BANNER)).toBeNull()
    m.emit(GUEST_TOOLS, {}, S1)
    expect(screen.getByText(BANNER)).toBeInTheDocument()
  })

  test('not in other memory modes', async () => {
    await chat({ guestTools: true }, 'own')
    expect(screen.queryByText(BANNER)).toBeNull()
  })

  test('not of another conversation', async () => {
    const m = await chat({})
    m.emit(GUEST_TOOLS, {}, S2)
    expect(screen.queryByText(BANNER)).toBeNull()
  })
})

describe("the bot's page says the rule in words", () => {
  test('allowed', async () => {
    mockGuest([allowing()])
    show(<RemoteBotPage profile={BOT} />)
    expect(await screen.findByText('Your own MCPs')).toBeInTheDocument()
    expect(screen.getByText(/Only the ones you lend it/)).toBeInTheDocument()
  })

  test('not allowed', async () => {
    mockGuest([connected()])
    show(<RemoteBotPage profile={BOT} />)
    expect(await screen.findByText('Your own MCPs')).toBeInTheDocument()
    expect(screen.queryByText(/Only the ones you lend it/)).toBeNull()
  })
})
