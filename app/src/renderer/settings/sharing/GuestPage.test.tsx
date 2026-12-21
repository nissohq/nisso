import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { encodeError, LocalizedError } from '../../../shared/i18n/errors'
import type { NissoApi } from '../../../shared/ipc'
import type { GuestMemory, GuestView, SharingLogRow, SharingOverview } from '../../../shared/sharing-host'
import { guest, overview, request, RULES, share, source } from './fixtures'
import { UNLIMITED } from '../../../shared/sharing'
import { SharingSection } from './SharingSection'

const btn = (name: string | RegExp) => screen.getByRole('button', { name })
const row = (over: Partial<SharingLogRow> = {}): SharingLogRow => ({ at: Date.now(), share: 's1', kind: 'tool', detail: 'web_search', ...over })
const MEMORIES: GuestMemory[] = [
  { id: 'm1', text: 'Prices are net.', date: '2026-12-10T13:52:00Z', kind: 'memory' },
  { id: 'm2', text: 'Closed in December.', date: null, kind: 'log' }
]

/** The guest's page, opened from the overview. */
async function mount(g: Partial<GuestView> = {}, over: Record<string, unknown> = {}) {
  let push: (o: SharingOverview) => void = () => {}
  const api = {
    sharingGet: vi.fn(async () => overview({ guests: [guest(g)] })),
    sharingKept: vi.fn(async () => []),
    sharingDeleteKept: vi.fn(async () => undefined),
    sharingSources: vi.fn(async () => [source(), source({ profile: 'tess', name: 'Tess', mcp: [] })]),
    sharingLog: vi.fn(async (): Promise<SharingLogRow[]> => []),
    sharingMemories: vi.fn(async (): Promise<GuestMemory[]> => []),
    sharingForget: vi.fn(async () => undefined),
    sharingStartShare: vi.fn(async () => share()),
    sharingUpdateShare: vi.fn(async () => share()),
    sharingAddShare: vi.fn(async () => share({ id: 's2', botName: 'Tess' })),
    sharingEndShare: vi.fn(async () => ({ stopped: true })),
    sharingSuspend: vi.fn(async () => ({ stopped: true })),
    sharingRevoke: vi.fn(async () => ({ stopped: true })),
    sharingSetGuest: vi.fn(async () => undefined),
    botAvatar: vi.fn(async () => null),
    onSharingChanged: vi.fn((cb: typeof push) => ((push = cb), () => {})),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  const view = render(<SharingSection />)
  await userEvent.click(await screen.findByRole('button', { name: 'Manage: Ben' }))
  expect(await screen.findByRole('heading', { name: 'Ben' })).toHaveFocus()
  return { api, view, push: (v: SharingOverview) => act(() => push(v)), now: (x: Partial<GuestView>) => act(() => push(overview({ guests: [guest(x)] }))) }
}
const group = (name: string) => within(screen.getByRole('region', { name }))

describe('the page', () => {
  test('who they are, until when, and the way back', async () => {
    await mount({ expiresAt: new Date(2099, 0, 10).getTime() })
    expect(screen.getByText(/Ben iMac · ben@example\.com · until Jan 10, 2099/)).toBeInTheDocument()
    expect(screen.getByText('Online')).toBeInTheDocument()
    await userEvent.click(btn('Sharing'))
    await waitFor(() => expect(btn('Manage: Ben')).toHaveFocus())
  })

  test('each bot with its rules and what is used of its limit', async () => {
    await mount({ shares: [share({ usedToday: 12, webSearch: true, terminal: true, folder: { path: '/Users/g/anna', write: true }, mcp: ['crm'] }), share({ id: 's2', botName: 'Tess', memory: 'own', terminal: true })] })
    const bots = group('Shared bots')
    expect(bots.getByText('12 of 50 messages today · shared memory · reads and writes in anna · terminal · web search and reading pages · crm')).toBeInTheDocument()
    expect(bots.getByText('0 of 50 messages today · separate memory · no folder')).toBeInTheDocument()
  })

  test('a bot without a daily limit', async () => {
    await mount({ shares: [share({ usedToday: 37, dailyLimit: UNLIMITED })] })
    expect(group('Shared bots').getByText(/^37 messages today, unlimited · /)).toBeInTheDocument()
  })

  test('a bot whose guest may use their own MCP servers says so', async () => {
    await mount({ shares: [share({ guestMcp: true })] })
    expect(group('Shared bots').getByText(/guest can use their own MCPs/)).toBeInTheDocument()
  })

  test('a stopped bot says why in plain words, and can be started again', async () => {
    const { api } = await mount({ shares: [share({ state: 'stopped', reason: encodeError('sharing.mcpMissing', { name: 'crm' }) })] })
    expect(screen.getByText(/Why it is stopped: This MCP server is no longer available to the bot: crm/)).toBeInTheDocument()
    await userEvent.click(btn('Restart: Nim'))
    expect(api.sharingStartShare).toHaveBeenCalledWith('s1')
  })

  test('a start that fails is said', async () => {
    await mount({ shares: [share({ state: 'stopped', reason: encodeError('sharing.notChecked') })] }, { sharingStartShare: vi.fn(async () => Promise.reject(new LocalizedError('sharing.sourceGone'))) })
    await userEvent.click(btn('Restart: Nim'))
    expect(await screen.findByRole('alert')).toHaveTextContent(/no longer exists/)
  })

  test('a paused guest\'s bots are not to be started', async () => {
    await mount({ state: 'suspended', shares: [share({ state: 'stopped' })] })
    expect(screen.queryByRole('button', { name: /Restart/ })).toBeNull()
    expect(screen.queryByText(/Why it is stopped/)).toBeNull()
  })

  test('a bot stuck while ending can be ended again, the way it was begun', async () => {
    const { api } = await mount({ shares: [share({ state: 'ending', deleteProfile: true, reason: encodeError('sharing.stopFailed') })] })
    expect(screen.getByText(/It could not be finished yet: .*could not be stopped/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Rules: Nim' })).toBeNull()
    await userEvent.click(btn('End it again: Nim'))
    expect(api.sharingEndShare).toHaveBeenCalledWith('s1', { deleteProfile: true })
  })

  test('what could not be stopped stays on the screen while it lasts', async () => {
    const { api, now } = await mount({ state: 'suspended', notStopped: true })
    expect(screen.getByRole('alert')).toHaveTextContent('It could not be stopped')
    await userEvent.click(btn('Try again'))
    expect(api.sharingSuspend).toHaveBeenCalledWith('g1', true)
    now({ state: 'suspended', notStopped: true })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    now({ state: 'suspended' })
    expect(screen.queryByText('It could not be stopped')).toBeNull()
  })

  test('pausing and letting back in', async () => {
    const { api, now } = await mount()
    const s = screen.getByRole('switch', { name: 'Pause' })
    await userEvent.click(s)
    expect(api.sharingSuspend).toHaveBeenCalledWith('g1', true)
    now({ state: 'suspended' })
    expect(s).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(s)
    expect(api.sharingSuspend).toHaveBeenLastCalledWith('g1', false)
  })

  test('the end of access can be moved', async () => {
    const { api } = await mount({ state: 'expired', expiresAt: 5 })
    await userEvent.click(btn('Change: How long may they use it?'))
    await userEvent.selectOptions(await screen.findByLabelText('How long may they use it?'), 'never')
    await userEvent.click(btn('Save'))
    expect(api.sharingSetGuest).toHaveBeenCalledWith('g1', { expiresAt: null })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  test('saving the end of access as it was changes nothing', async () => {
    const { api } = await mount({ expiresAt: new Date(2099, 0, 10, 14, 30).getTime() })
    await userEvent.click(btn('Change: How long may they use it?'))
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.sharingSetGuest).not.toHaveBeenCalled()
  })

  test('when they are gone, so is the page', async () => {
    const { push } = await mount()
    push(overview())
    expect(await screen.findByRole('region', { name: 'Guests' })).toBeInTheDocument()
  })
})

describe('rules and bots', () => {
  test('a bot with a separate memory whose memory can be shared now says so, and only that one', async () => {
    await mount({ shares: [share({ memory: 'own' }), share({ id: 's2', botName: 'Tess', sourceProfile: 'tess', memory: 'own' }), share({ id: 's3', botName: 'Nim2', memory: 'shared' })] }, {
      sharingSources: vi.fn(async () => [source(), source({ profile: 'tess', name: 'Tess', memoryShareable: false })])
    })
    const bots = group('Shared bots')
    expect(await bots.findAllByText('This bot’s memory can be shared now. Turn it on under Rules.')).toHaveLength(1)
  })

  test('changing the rules', async () => {
    const { api } = await mount()
    await userEvent.click(btn('Rules: Nim'))
    expect(await screen.findByRole('heading', { name: 'Sharing Nim' })).toHaveFocus()
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    await userEvent.click(btn('Save'))
    expect(api.sharingUpdateShare).toHaveBeenCalledWith('s1', { ...RULES, webSearch: true }, 1)
    expect(await screen.findByRole('status')).toHaveTextContent('The rules are saved.')
  })

  test('leaving changed rules asks first', async () => {
    const { api } = await mount()
    await userEvent.click(btn('Rules: Nim'))
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    await userEvent.click(btn('Cancel'))
    await userEvent.click(await screen.findByRole('button', { name: 'Drop them' }))
    expect(await screen.findByRole('heading', { name: 'Ben' })).toBeInTheDocument()
    expect(api.sharingUpdateShare).not.toHaveBeenCalled()
  })

  test('rules that cannot be saved stay, and say why', async () => {
    await mount({}, { sharingUpdateShare: vi.fn(async () => Promise.reject(new LocalizedError('sharing.folderTaken'))) })
    await userEvent.click(btn('Rules: Nim'))
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    await userEvent.click(btn('Save'))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Another share already uses this folder/)
    expect(screen.getByRole('switch', { name: 'Web search and reading pages' })).toHaveAttribute('aria-checked', 'true')
  })

  test('adding a bot they do not have yet; one that is not ready says why', async () => {
    const { api } = await mount({}, { sharingAddShare: vi.fn(async () => share({ id: 's2', botName: 'Tess', state: 'stopped', reason: encodeError('sharing.jailBroken') })) })
    await userEvent.click(btn('Add a bot'))
    const d = within(await screen.findByRole('dialog', { name: 'Which of your bots do they get?' }))
    expect(d.queryByRole('button', { name: /Nim/ })).toBeNull()
    await userEvent.click(await d.findByRole('button', { name: 'Tess' }))
    expect(await screen.findByRole('heading', { name: 'Sharing Tess' })).toBeInTheDocument()
    await userEvent.click(btn('Add a bot'))
    expect(api.sharingAddShare).toHaveBeenCalledWith('g1', 'tess', RULES)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Tess is not working right now\. The app could not make sure that the folder is closed off/)
  })

  test('while they are being saved nothing can be changed', async () => {
    let done: (v: unknown) => void = () => {}
    await mount({}, { sharingUpdateShare: vi.fn(() => new Promise((r) => (done = r))) })
    await userEvent.click(btn('Rules: Nim'))
    const web = await screen.findByRole('switch', { name: 'Web search and reading pages' })
    await userEvent.click(web)
    await userEvent.click(btn('Save'))
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled()
    expect(web).toBeDisabled()
    expect(screen.getAllByRole('radio')[0]).toBeDisabled()
    expect(screen.getByRole('combobox')).toBeDisabled()
    await act(async () => done(share()))
    expect(await screen.findByRole('status')).toHaveTextContent('The rules are saved.')
  })

  test.each<[string, Partial<ReturnType<typeof share>>]>([
    ['as they were sent', { webSearch: true }],
    ['as the app made them of what was sent', { webSearch: true, mcp: ['crm'] }]
  ])("the save's own push is no change by someone else, nor when the save then fails (%s)", async (_n, over) => {
    let fail: (e: unknown) => void = () => {}
    const { api, now } = await mount({}, { sharingUpdateShare: vi.fn(() => new Promise((_r, j) => (fail = j))) })
    await userEvent.click(btn('Rules: Nim'))
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    await userEvent.click(btn('Save'))
    const pushed = { shares: [share({ revision: 2, state: 'preparing' as const, ...over })] }
    now(pushed)
    expect(screen.queryByText(/have changed meanwhile/)).toBeNull()
    api.sharingGet.mockResolvedValue(overview({ guests: [guest(pushed)] }))
    await act(async () => fail(new LocalizedError('sharing.inProgress')))
    expect(await screen.findByRole('alert')).not.toHaveTextContent(/have changed meanwhile/)
    expect(screen.getByRole('switch', { name: 'Web search and reading pages' })).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(btn('Save'))
    expect(api.sharingUpdateShare).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/have changed meanwhile/)).toBeNull()
  })

  test('what someone else changed while a failing save ran is still told', async () => {
    let fail: (e: unknown) => void = () => {}
    const { api, now } = await mount({}, { sharingUpdateShare: vi.fn(() => new Promise((_r, j) => (fail = j))) })
    await userEvent.click(btn('Rules: Nim'))
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    await userEvent.click(btn('Save'))
    const pushed = { shares: [share({ revision: 3, dailyLimit: 10 })] }
    now(pushed)
    api.sharingGet.mockResolvedValue(overview({ guests: [guest(pushed)] }))
    await act(async () => fail(new LocalizedError('sharing.inProgress')))
    expect(await screen.findByText(/have changed meanwhile/)).toBeInTheDocument()
  })

  test('rules that changed at the very moment of saving are offered too', async () => {
    const { api } = await mount({}, { sharingUpdateShare: vi.fn(async () => Promise.reject(new LocalizedError('sharing.changedMeanwhile'))) })
    await userEvent.click(btn('Rules: Nim'))
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    api.sharingGet.mockResolvedValueOnce(overview({ guests: [guest()] })).mockResolvedValue(overview({ guests: [guest({ shares: [share({ revision: 2, dailyLimit: 10 })] })] }))
    await userEvent.click(btn('Save'))
    expect(await screen.findByText(/have changed meanwhile/)).toBeInTheDocument()
    expect(api.sharingUpdateShare).toHaveBeenCalledWith('s1', { ...RULES, webSearch: true }, 1)
  })

  test('not to be saved while a folder is being chosen', async () => {
    let picked: (v: string | null) => void = () => {}
    const sharingCheckFolder = vi.fn(async () => null)
    const { api } = await mount({}, { sharingPickFolder: vi.fn(() => new Promise<string | null>((r) => (picked = r))), sharingCheckFolder })
    await userEvent.click(btn('Rules: Nim'))
    await userEvent.click(await screen.findByRole('switch', { name: 'Access to a folder' }))
    expect(btn('Save')).toBeDisabled()
    await act(async () => picked('/Users/g/anna'))
    expect(sharingCheckFolder).toHaveBeenCalledWith('/Users/g/anna', 's1')
    expect(btn('Save')).toBeEnabled()
    await userEvent.click(btn('Save'))
    expect(api.sharingUpdateShare).toHaveBeenCalledWith('s1', { ...RULES, folder: { path: '/Users/g/anna', write: false } }, 1)
  })

  test('rules that changed meanwhile are not overwritten, but offered', async () => {
    const { api, now } = await mount()
    await userEvent.click(btn('Rules: Nim'))
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    now({ shares: [share({ revision: 2, dailyLimit: 10 })] })
    expect(screen.getByRole('alert')).toHaveTextContent(/have changed meanwhile/)
    expect(btn('Save')).toBeDisabled()
    await userEvent.click(btn('Load the new ones'))
    expect(screen.queryByText(/have changed meanwhile/)).toBeNull()
    expect(screen.getByRole('switch', { name: 'Web search and reading pages' })).toHaveAttribute('aria-checked', 'false')
    api.sharingGet.mockResolvedValue(overview({ guests: [guest({ shares: [share({ revision: 2, dailyLimit: 10 })] })] }))
    await userEvent.click(btn('Save'))
    expect(api.sharingUpdateShare).toHaveBeenCalledWith('s1', { ...RULES, dailyLimit: 10 }, 2)
  })

  test('a change that no push told of is found when saving', async () => {
    const { api } = await mount()
    await userEvent.click(btn('Rules: Nim'))
    await userEvent.click(await screen.findByRole('switch', { name: 'Web search and reading pages' }))
    api.sharingGet.mockResolvedValue(overview({ guests: [guest({ shares: [share({ revision: 2, dailyLimit: 10 })] })] }))
    await userEvent.click(btn('Save'))
    expect(await screen.findByText(/have changed meanwhile/)).toBeInTheDocument()
    expect(api.sharingUpdateShare).not.toHaveBeenCalled()
  })

  test('a new revision with the same rules is no reason to stop', async () => {
    const { now } = await mount()
    await userEvent.click(btn('Rules: Nim'))
    await screen.findByRole('switch', { name: 'Web search and reading pages' })
    now({ shares: [share({ revision: 2 })] })
    expect(screen.queryByText(/have changed meanwhile/)).toBeNull()
  })

  const add = async (g: Partial<GuestView>, made: Partial<ReturnType<typeof share>>, on = true) => {
    const m = await mount(g, { sharingAddShare: vi.fn(async () => share({ id: 's2', botName: 'Tess', ...made })), sharingGet: vi.fn(async () => overview({ on, guests: [guest(g)] })) })
    await userEvent.click(btn('Add a bot'))
    await userEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Tess' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Add a bot' }))
    await screen.findByRole('heading', { name: 'Ben' })
    return m
  }
  test.each<[string, Partial<GuestView>, Partial<ReturnType<typeof share>>, boolean, RegExp]>([
    ['ready', {}, {}, true, /^Tess can be used from now on\.$/],
    ['getting ready', {}, { state: 'preparing' }, true, /Tess is still getting ready/],
    ['paused', { state: 'suspended' }, { state: 'stopped' }, true, /pause/],
    ['expired', { state: 'expired', expiresAt: 5 }, { state: 'stopped' }, true, /expired/],
    ['off', {}, { state: 'stopped' }, false, /turned off/]
  ])('an added bot is usable only when it is: %s', async (_n, g, made, on, text) => {
    await add(g, made, on)
    expect(await screen.findByText(text)).toBeInTheDocument()
    if (_n !== 'ready') expect(screen.queryByText(/can be used from now on/)).toBeNull()
  })

  test('a bot that could not be stopped says nothing of the others', async () => {
    await mount({}, { sharingEndShare: vi.fn(async () => ({ stopped: false })) })
    await userEvent.click(btn('Take back: Nim'))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Stop sharing' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/can no longer use this bot/)
    expect(alert).not.toHaveTextContent(/cannot ask for anything new/)
  })

  test('taking a bot back says what is lost, and only then does it', async () => {
    const { api } = await mount({ shares: [share({ folder: { path: '/Users/g/anna', write: true } })] })
    await userEvent.click(btn('Take back: Nim'))
    const d = within(await screen.findByRole('dialog', { name: 'Stop sharing Nim?' }))
    expect(api.sharingEndShare).not.toHaveBeenCalled()
    expect(d.getByText(/\/Users\/g\/anna/)).toBeInTheDocument()
    await userEvent.click(d.getByRole('checkbox', { name: 'Also delete their conversations' }))
    expect(d.getByText(/gone for good/)).toBeInTheDocument()
    await userEvent.click(d.getByRole('button', { name: 'Stop sharing and delete' }))
    expect(api.sharingEndShare).toHaveBeenCalledWith('s1', { deleteProfile: true })
    expect(await screen.findByText(/Done\. Ben can no longer reach this bot/)).toBeInTheDocument()
  })
})

describe('revoking', () => {
  test('says what ends and what stays; keeps the conversations unless told otherwise', async () => {
    const { api, push } = await mount({ shares: [share({ folder: { path: '/Users/g/anna', write: true } })] })
    await userEvent.click(btn('Take back'))
    const d = within(await screen.findByRole('dialog', { name: 'Take back access from Ben?' }))
    expect(d.getByText(/disconnected at once/)).toBeInTheDocument()
    expect(d.getByText(/\/Users\/g\/anna/)).toBeInTheDocument()
    expect(d.getByText(/taught the shared memory stays in it/)).toBeInTheDocument()
    expect(d.getByRole('checkbox')).not.toBeChecked()
    await userEvent.click(d.getByRole('button', { name: 'Take back' }))
    expect(api.sharingRevoke).toHaveBeenCalledWith('g1', { deleteProfile: false })
    expect(await d.findByText(/Ben can no longer reach your bots/)).toBeInTheDocument()
    push(overview()) // gone already; the result stays until it is read
    expect(screen.getByText(/Ben can no longer reach your bots/)).toBeInTheDocument()
    await userEvent.click(btn('Close'))
    expect(await screen.findByRole('region', { name: 'Guests' })).toBeInTheDocument()
  })

  test('nothing about a folder or shared memory that there is not', async () => {
    await mount({ shares: [share({ memory: 'own' })] })
    await userEvent.click(btn('Take back'))
    const d = within(await screen.findByRole('dialog'))
    expect(d.queryByText(/folder and its files/)).toBeNull()
    expect(d.queryByText(/shared memory/)).toBeNull()
  })

  test('what would not stop is said', async () => {
    const { api } = await mount({}, { sharingRevoke: vi.fn(async () => ({ stopped: false })) })
    await userEvent.click(btn('Take back'))
    await userEvent.click(await screen.findByRole('checkbox'))
    await userEvent.click(btn('Take back and delete'))
    expect(api.sharingRevoke).toHaveBeenCalledWith('g1', { deleteProfile: true })
    expect(await screen.findByRole('alert')).toHaveTextContent(/Not everything could be stopped/)
  })

  test('Escape is a no; a failure is said and can be tried again', async () => {
    const { api } = await mount({}, { sharingRevoke: vi.fn(async () => Promise.reject(new LocalizedError('sharing.moving'))) })
    await userEvent.click(btn('Take back'))
    await screen.findByRole('dialog')
    await userEvent.keyboard('{Enter}{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.sharingRevoke).not.toHaveBeenCalled()
    await userEvent.click(btn('Take back'))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Take back' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/being moved/)
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Take back' })).toBeEnabled()
  })

  test('a guest who is ending only waits for that; trying again deletes nothing that was to be kept', async () => {
    // Nim was taken back with its conversations, then the guest without those of Tess.
    const { api } = await mount({ state: 'ending', notStopped: true, shares: [share({ state: 'ending', deleteProfile: true }), share({ id: 's2', botName: 'Tess', state: 'ending' })] })
    // No question that would say what was chosen already.
    expect(screen.queryByText('Take back access')).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Pause' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add a bot' })).toBeNull()
    await userEvent.click(btn('Try again'))
    expect(api.sharingRevoke).toHaveBeenCalledWith('g1', { deleteProfile: false })
  })
})

describe('the log', () => {
  test('what happened, with which bot and when; the rest on request', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => row({ at: 1000 - i, detail: `d${i}` }))
    const sharingLog = vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce([row({ at: 5, detail: 'old', kind: 'join', share: null })]).mockResolvedValue([])
    await mount({}, { sharingLog })
    const log = group('Log')
    expect(await log.findByText('Nim · d0')).toBeInTheDocument()
    expect(log.getAllByText('The bot used a tool')).toHaveLength(5)
    expect(log.queryByText('Nim · d7')).toBeNull()
    await userEvent.click(btn('Full log'))
    expect(log.getByText('Nim · d7')).toBeInTheDocument()
    await userEvent.click(btn('Earlier'))
    expect(sharingLog).toHaveBeenLastCalledWith('g1', 993)
    expect(await log.findByText('Joined')).toBeInTheDocument()
    await userEvent.click(btn('Earlier'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Earlier' })).toBeNull())
  })

  test('the tools of the guest\'s own servers are in the log, as server and tool', async () => {
    await mount({}, { sharingLog: vi.fn(async () => [row({ detail: 'mail/search' })]) })
    expect(await group('Log').findByText('Nim · mail/search')).toBeInTheDocument()
  })

  test('a bot that began or ended is said once; a new end of access as a day; what was too much as a number', async () => {
    const day = new Date(2026, 4, 3, 12).getTime()
    const rows = [
      row({ at: 10, kind: 'start', detail: 'Nim' }), row({ at: 9, kind: 'end', detail: 'Tess', share: 'gone' }), row({ at: 8, kind: 'expiry', detail: String(day), share: null }),
      row({ at: 7, kind: 'expiry', detail: '', share: null }), row({ at: 6, share: null, detail: '', dropped: 12 })
    ]
    await mount({}, { sharingLog: vi.fn(async () => rows) })
    const log = group('Log')
    expect(await log.findByText('A bot was started')).toBeInTheDocument()
    for (const x of ['Nim', 'You took the bot back', 'Tess', /May 3/, '12 more times']) expect(log.getByText(x)).toBeInTheDocument()
    expect(log.getAllByText('The end date changed')).toHaveLength(2)
    expect(log.queryByText(String(day))).toBeNull()
  })

  test('empty, or not readable', async () => {
    const a = await mount()
    expect(await screen.findByText('Nothing has happened yet.')).toBeInTheDocument()
    a.view.unmount()
    await mount({}, { sharingLog: vi.fn(async () => Promise.reject(new Error('x'))) })
    expect(await screen.findByText('The log cannot be read right now.')).toBeInTheDocument()
  })
})

describe('what the guest taught', () => {
  const toMemories = async (over: Record<string, unknown> = {}) => {
    const sharingMemories = vi.fn(async () => MEMORIES)
    const m = await mount({}, { sharingMemories, ...over })
    await userEvent.click(await screen.findByRole('button', { name: 'Show me: Nim' }))
    await screen.findByRole('heading', { name: 'What Ben taught: Nim' })
    return { ...m, sharingMemories }
  }

  test('the number on the page, the list, and that digests may keep it', async () => {
    await toMemories()
    expect(await screen.findByText('Prices are net.')).toBeInTheDocument()
    expect(screen.getByText('daily note')).toBeInTheDocument()
    expect(screen.getByText(/daily digest was already made/)).toBeInTheDocument()
    await userEvent.click(btn('Ben'))
    expect(await screen.findByText('2 memories')).toBeInTheDocument()
  })

  test('taking one out asks first', async () => {
    const { api, sharingMemories } = await toMemories()
    await userEvent.click(await screen.findByRole('button', { name: 'Take out: Prices are net.' }))
    const d = within(await screen.findByRole('dialog', { name: 'Take this memory out?' }))
    expect(d.getByText(/cannot be brought back/)).toBeInTheDocument()
    expect(d.getByText('Prices are net.')).toBeInTheDocument()
    expect(api.sharingForget).not.toHaveBeenCalled()
    sharingMemories.mockResolvedValue([MEMORIES[1]])
    await userEvent.click(d.getByRole('button', { name: 'Take out' }))
    expect(api.sharingForget).toHaveBeenCalledWith('s1', 'm1')
    await waitFor(() => expect(screen.queryByText('Prices are net.')).toBeNull())
    await waitFor(() => expect(screen.getByRole('heading', { name: 'What Ben taught: Nim' })).toHaveFocus())
  })

  test('taking all out asks first; a failure is said', async () => {
    const { api } = await toMemories({ sharingForget: vi.fn(async () => Promise.reject(new Error('did not work'))) })
    await userEvent.click(await screen.findByRole('button', { name: 'Take all out' }))
    const d = within(await screen.findByRole('dialog', { name: 'Take them all out?' }))
    expect(d.getByText(/all 2 memories/)).toBeInTheDocument()
    await userEvent.click(d.getByRole('button', { name: 'Take all out' }))
    expect(api.sharingForget).toHaveBeenCalledWith('s1', 'all')
    expect(await d.findByRole('alert')).toHaveTextContent('did not work')
  })

  test('nothing, or not readable', async () => {
    const a = await toMemories({ sharingMemories: vi.fn(async () => []) })
    expect(await screen.findByText(/There is nothing here/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Take all out' })).toBeNull()
    a.view.unmount()
    await toMemories({ sharingMemories: vi.fn(async () => Promise.reject(new Error('x'))) })
    expect(await screen.findByRole('alert')).toHaveTextContent('The memories cannot be read right now.')
  })

  test('a bot with a memory of its own is there only for what it was taught before', async () => {
    const shares = [share({ memory: 'own' }), share({ id: 's2', botName: 'Tess', memory: 'read' })]
    const a = await mount({ shares }, { sharingMemories: vi.fn(async (id: string) => (id === 's2' ? MEMORIES : [])) })
    const list = within(await screen.findByRole('region', { name: 'What they taught your bots' }))
    expect(list.getByText('2 memories')).toBeInTheDocument()
    expect(list.queryByText('Nim')).toBeNull()
    // So do the questions.
    await userEvent.click(btn('Take back: Tess'))
    expect(within(await screen.findByRole('dialog')).getByText(/stays in it/)).toBeInTheDocument()
    await userEvent.click(btn('Cancel'))
    await userEvent.click(btn('Take back: Nim'))
    expect(within(await screen.findByRole('dialog')).queryByText(/stays in it/)).toBeNull()
    await userEvent.click(btn('Cancel'))
    await userEvent.click(btn('Take back'))
    expect(within(await screen.findByRole('dialog')).getByText(/stays in it/)).toBeInTheDocument()
    a.view.unmount()
    await mount({ shares })
    await act(async () => {})
    expect(screen.queryByText('What they taught your bots')).toBeNull()
  })

  test('the questions say it while it is not known yet', async () => {
    await mount({ shares: [share({ memory: 'own' })] }, { sharingMemories: vi.fn(() => new Promise(() => {})) })
    for (const b of ['Take back: Nim', 'Take back']) {
      await userEvent.click(btn(b))
      expect(within(await screen.findByRole('dialog')).getByText(/stays in it/)).toBeInTheDocument()
      await userEvent.click(btn('Cancel'))
    }
    expect(screen.queryByText('What they taught your bots')).toBeNull()
  })

  test('what cannot be read is said, whatever the mode', async () => {
    await mount({ shares: [share({ memory: 'own' })] }, { sharingMemories: vi.fn(async () => Promise.reject(new Error('x'))) })
    const list = within(await screen.findByRole('region', { name: 'What they taught your bots' }))
    expect(list.getByText('Nim')).toBeInTheDocument()
    expect(list.getByText('Cannot be read right now')).toBeInTheDocument()
    for (const b of ['Take back: Nim', 'Take back']) {
      await userEvent.click(btn(b))
      expect(within(await screen.findByRole('dialog')).getByText(/could not be checked what they taught/)).toBeInTheDocument()
      await userEvent.click(btn('Cancel'))
    }
  })

  test('the number is counted again after taking some out', async () => {
    const { sharingMemories } = await toMemories()
    sharingMemories.mockResolvedValue([])
    await userEvent.click(btn('Ben'))
    expect(await screen.findByText('Nothing yet')).toBeInTheDocument()
  })
})

describe('the overview', () => {
  test('a waiting request opens the dialog with the number', async () => {
    window.nisso = { sharingGet: vi.fn(async () => overview({ requests: [request()] })), sharingKept: vi.fn(async () => []), onSharingChanged: () => () => {} } as unknown as NissoApi
    render(<SharingSection />)
    await userEvent.click(await screen.findByRole('button', { name: 'Show me: Anna' }))
    expect(await screen.findByRole('dialog', { name: 'Anna wants to join' })).toHaveTextContent('048 291')
  })

  test('conversations that were kept can be deleted, after a question', async () => {
    const kept = [{ profile: 'share-0123456789abcdef', botName: 'Nim', guestName: 'Anna', endedAt: Date.now() }, { profile: 'share-1123456789abcdef', botName: null, guestName: null, endedAt: null }]
    const sharingKept = vi.fn().mockResolvedValueOnce(kept).mockResolvedValue([kept[1]])
    const sharingDeleteKept = vi.fn(async () => undefined)
    window.nisso = { sharingGet: vi.fn(async () => overview()), sharingKept, sharingDeleteKept, onSharingChanged: () => () => {} } as unknown as NissoApi
    render(<SharingSection />)
    const list = within(await screen.findByRole('region', { name: 'Conversations that stayed' }))
    expect(list.getByText('Unknown share')).toBeInTheDocument()
    await userEvent.click(list.getByRole('button', { name: 'Delete: Anna and Nim' }))
    expect(sharingDeleteKept).not.toHaveBeenCalled()
    const d = within(await screen.findByRole('dialog'))
    expect(d.getByText(/gone for good/)).toBeInTheDocument()
    await userEvent.click(d.getByRole('button', { name: 'Delete for good' }))
    expect(sharingDeleteKept).toHaveBeenCalledWith('share-0123456789abcdef')
    await waitFor(() => expect(screen.queryByText('Anna and Nim')).toBeNull())
  })
})
