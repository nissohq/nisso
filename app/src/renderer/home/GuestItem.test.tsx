import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { InboxItem } from '../../shared/inbox'
import { GUEST_JOIN_TITLE } from '../../shared/inbox'
import type { NissoApi } from '../../shared/ipc'
import { encodeError, LocalizedError } from '../../shared/i18n/errors'
import { clearBotToast, currentBotToast } from '../bots/actions/toast'
import { guest, overview, request, share } from '../settings/sharing/fixtures'
import { takeGuest } from '../settings/sharing/guestSignal'
import { resetJoining } from '../settings/sharing/joining'
import { ARM_MS } from '../ui/useArmed'
import { InboxRow } from './InboxRow'
import { ItemDetail } from './ItemDetail'

const at = Math.floor(Date.now() / 1000)
const ask: InboxItem = {
  key: 'chat:s1:r1', kind: 'chat-approval', title: 'Prices', who: 'share-0123456789abcdef', at, sessionId: 's1', requestId: 'r1',
  request: { method: 'approval', choices: ['once', 'session', 'always', 'deny'], asked: [{ kind: 'command', text: 'rm -r [a](b) **c**' }, { kind: 'reason', text: '**Recursive** delete' }] }, summary: '**Recursive** delete', guest: { id: 'g1', name: 'Anna', bot: 'Researcher' }
}
const join: InboxItem = { key: 'guest-join:j1', kind: 'guest-join', title: 'x', titleKey: GUEST_JOIN_TITLE, who: 'Anna', at, joinRequest: 'r1' }

function mock(over: Record<string, unknown> = {}) {
  const api = {
    chatRespond: vi.fn(async () => undefined),
    bots: vi.fn(async () => []),
    botAvatar: vi.fn(async () => null),
    sharingGet: vi.fn(async () => overview({ requests: [request()] })),
    sharingAnswer: vi.fn(async () => 'g1'),
    onSharingChanged: vi.fn(() => () => {}),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  return api
}
const setMobileForTest = (on: boolean) => void ((window as unknown as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = on)
/** jsdom lays nothing out: everything watched is on the screen, once `look` is called. */
let watched: { target: Element; cb: (e: object[]) => void }[] = []
class FakeObserver {
  constructor(private cb: (e: object[]) => void) {}
  observe(target: Element) { watched.push({ target, cb: this.cb }) }
  unobserve() {}
  disconnect() { watched = watched.filter((w) => w.cb !== this.cb) }
}
const look = () => act(() => [...watched].forEach(({ target, cb }) => cb([{ target, isIntersecting: true, intersectionRatio: 1 }])))
beforeEach(() => {
  watched = []
  vi.stubGlobal('IntersectionObserver', FakeObserver)
})
afterEach(() => vi.unstubAllGlobals())
const pause = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)))
const names = () => screen.getAllByRole('button').map((b) => b.textContent)
const LASTING = /always|session|conversation/i

describe.each([['desktop', false], ['phone', true]])('what a guest\'s bot asks, %s', (_n, mobile) => {
  beforeEach(() => setMobileForTest(mobile))
  afterEach(() => setMobileForTest(false))

  test('who asked, which bot, its description as it is; once or no', async () => {
    const api = mock()
    render(<ItemDetail item={ask} onClose={() => {}} />)
    expect(screen.getByText('for Anna · Researcher')).toBeInTheDocument()
    expect(screen.getByText('**Recursive** delete')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('share-0123')
    const yes = screen.getByRole('button', { name: 'Allow this once' })
    // The second half of a double click on what was here before.
    expect(yes).toBeDisabled()
    expect(screen.getByRole('button', { name: 'No' })).toBeEnabled()
    look()
    // Seen, but it is too soon.
    expect(yes).toBeDisabled()
    await waitFor(() => expect(yes).toBeEnabled(), { timeout: ARM_MS + 1500 })
    await userEvent.click(yes)
    expect(api.chatRespond).toHaveBeenCalledWith('r1', { choice: 'once' })
  })

  test('time alone does not do: it must have been seen', async () => {
    mock()
    render(<ItemDetail item={ask} onClose={() => {}} />)
    await pause(ARM_MS + 100)
    expect(screen.getByRole('button', { name: 'Allow this once' })).toBeDisabled()
    look()
    expect(screen.getByRole('button', { name: 'Allow this once' })).toBeEnabled()
  })

  test.each([['refuseOnly', /not be for this once only/], ['hidden', /Not all of it can be shown/], ['cut', /only its beginning/]])('what can only be refused says why (%s)', async (flag, why) => {
    mock()
    render(<ItemDetail item={{ ...ask, request: { ...ask.request!, choices: ['deny'], [flag]: true } }} onClose={() => {}} />)
    expect(screen.queryByRole('button', { name: 'Allow this once' })).toBeNull()
    expect(screen.getByRole('button', { name: 'No' })).toBeEnabled()
    expect(screen.getByText(why)).toBeInTheDocument()
  })

  test(mobile ? "the phone has no settings to lead to" : "it leads to the guest's page", async () => {
    mock()
    const onClose = vi.fn()
    render(<ItemDetail item={ask} onClose={onClose} />)
    const link = screen.queryByRole('button', { name: 'About Anna' })
    if (mobile) return expect(link).toBeNull()
    await userEvent.click(link!)
    expect(takeGuest()).toBe('g1')
    expect(onClose).toHaveBeenCalled()
  })

  test('no', async () => {
    const api = mock()
    render(<ItemDetail item={ask} onClose={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'No' }))
    expect(api.chatRespond).toHaveBeenCalledWith('r1', { choice: 'deny' })
  })

  test.each([[ask.request!.choices], [undefined], [[]]])('nothing that lasts is offered, whatever the request says (%s)', async (choices) => {
    mock()
    render(<ItemDetail item={{ ...ask, request: { ...ask.request!, choices } }} onClose={() => {}} />)
    expect(names().filter((n) => LASTING.test(n ?? ''))).toEqual([])
    expect(screen.getByRole('button', { name: 'Allow this once' })).toBeInTheDocument()
    // The owner can only read their chat.
    expect(screen.queryByRole('button', { name: 'Discuss' })).toBeNull()
  })
})

test('it takes the focus, so that the keys move it; not from where something is typed', () => {
  mock()
  const { unmount } = render(<ItemDetail item={ask} onClose={() => {}} />)
  expect(document.activeElement).toHaveTextContent('rm -r [a](b) **c**')
  expect(document.activeElement).toHaveAttribute('tabindex', '0')
  unmount()
  render(<input aria-label="writes" />)
  screen.getByLabelText('writes').focus()
  render(<ItemDetail item={ask} onClose={() => {}} />)
  expect(screen.getByLabelText('writes')).toHaveFocus()
})

test('one too long for here opens in the chat, in place of its beginning', async () => {
  mock({ inboxDiscussion: vi.fn(() => new Promise(() => {})) })
  render(<ItemDetail item={{ ...ask, request: { ...ask.request!, choices: ['deny'], cut: true } }} onClose={() => {}} />)
  await userEvent.click(screen.getByRole('button', { name: 'Open in chat' }))
  const panel = screen.getByRole('region', { name: 'Discussion' })
  expect(panel).toHaveClass('dt-discuss-tall')
  expect(panel).toHaveFocus()
  expect(screen.queryByRole('button', { name: 'No' })).toBeNull()
  expect(document.querySelector('.asked')).toBeNull()
  await userEvent.click(within(panel).getByRole('button', { name: 'Close' }))
  expect(screen.getByRole('button', { name: 'No' })).toBeEnabled()
})

test('its row names the bot and the guest', () => {
  mock()
  render(<ul><InboxRow item={ask} variant="list" mode="todo" nameOf={(n) => n} onOpen={() => {}} /></ul>)
  expect(screen.getByText('Anna · Researcher')).toBeInTheDocument()
})

test('an ordinary approval is as it was', () => {
  mock()
  render(<ItemDetail item={{ ...ask, guest: undefined, request: { method: 'approval', choices: ['once', 'always', 'deny'] } }} onClose={() => {}} />)
  expect(screen.getByRole('button', { name: 'Always' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Once' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Discuss' })).toBeInTheDocument()
})

describe('someone wants to join', () => {
  beforeEach(() => {
    resetJoining()
    act(() => clearBotToast())
  })

  const approving = async (over: Record<string, unknown>) => {
    mock(over)
    const view = render(<ItemDetail item={join} onClose={() => {}} />)
    const yes = await screen.findByRole('button', { name: 'It matches, let them in' })
    await waitFor(() => expect(yes).toBeEnabled(), { timeout: ARM_MS + 1500 })
    await userEvent.click(yes)
    return view
  }

  // Mounted: a tab that is not in front stays so too.
  test.each([['closed', true], ['mounted, perhaps out of sight', false]])('a failure is told, its detail %s', async (_n, closed) => {
    let fail: (e: unknown) => void = () => {}
    const view = await approving({ sharingAnswer: vi.fn(() => new Promise((_r, j) => (fail = j))) })
    if (closed) view.unmount()
    await act(async () => fail(new LocalizedError('sharing.storeBroken')))
    expect(currentBotToast()?.text).toMatch(/^Letting Anna in did not work: .*list of shares is damaged/)
  })

  test('so is a bot that does not work', async () => {
    let n = 0
    await approving({ sharingGet: vi.fn(async () => (n++ ? overview({ guests: [guest({ name: 'Anna', login: 'anna@example.com', shares: [share({ state: 'stopped', reason: encodeError('sharing.memoryNotReady') })] })] }) : overview({ requests: [request()] }))) })
    await screen.findByText('Anna can come in')
    expect(currentBotToast()?.text).toMatch(/Nim: The bot's memory/)
  })

  test('while approving it can be left, and goes on', async () => {
    mock({ sharingAnswer: vi.fn(() => new Promise(() => {})) })
    const onClose = vi.fn()
    render(<ItemDetail item={join} onClose={onClose} />)
    const yes = await screen.findByRole('button', { name: 'It matches, let them in' })
    await waitFor(() => expect(yes).toBeEnabled(), { timeout: ARM_MS + 1500 })
    await userEvent.click(yes)
    expect(await screen.findByText(/goes on in the background/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })

  test('shows the number and who it is; a stray click answers nothing', async () => {
    const api = mock()
    render(<ItemDetail item={join} onClose={() => {}} />)
    expect(await screen.findByRole('img', { name: '0 4 8 2 9 1' })).toBeInTheDocument()
    for (const x of ['Anna', 'Anna MacBook Air', 'anna@example.com', 'Nim, Tess']) expect(screen.getByText(x)).toBeInTheDocument()
    const yes = screen.getByRole('button', { name: 'It matches, let them in' })
    expect(yes).toBeDisabled()
    expect(document.activeElement).toBe(document.body)
    await waitFor(() => expect(yes).toBeEnabled(), { timeout: ARM_MS + 1500 })
    await userEvent.click(yes)
    expect(api.sharingAnswer).toHaveBeenCalledWith('r1', true)
    expect(api.botAvatar).not.toHaveBeenCalled()
  })

  test('its result stays although the item has gone', async () => {
    mock({ sharingGet: vi.fn().mockResolvedValueOnce(overview({ requests: [request()] })).mockResolvedValue(overview({ guests: [guest({ name: 'Anna', login: 'anna@example.com' })] })) })
    const keep = vi.fn()
    const onClose = vi.fn()
    const ui = (resolved: boolean) => <ItemDetail item={join} resolved={resolved} onClose={onClose} onDiscussingChange={keep} />
    const { rerender } = render(ui(false))
    const yes = await screen.findByRole('button', { name: 'It matches, let them in' })
    await waitFor(() => expect(yes).toBeEnabled(), { timeout: ARM_MS + 1500 })
    await userEvent.click(yes)
    expect(keep).toHaveBeenLastCalledWith(true)
    rerender(ui(true))
    expect(await screen.findByText('Anna can come in')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalled()
  })

  test('refusing', async () => {
    const api = mock()
    const onSent = vi.fn()
    render(<ItemDetail item={join} onClose={() => {}} onSent={onSent} />)
    const no = await screen.findByRole('button', { name: 'Refuse' })
    await waitFor(() => expect(no).toBeEnabled(), { timeout: ARM_MS + 1500 })
    await userEvent.click(no)
    expect(api.sharingAnswer).toHaveBeenCalledWith('r1', false)
    await waitFor(() => expect(onSent).toHaveBeenCalledWith('Refused'))
  })

  test('a request that is over says so', async () => {
    mock({ sharingGet: vi.fn(async () => overview()) })
    render(<ItemDetail item={join} onClose={() => {}} />)
    expect(await screen.findByText(/This request is over/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'It matches, let them in' })).toBeNull()
  })

  test('on the phone it only says where to answer', async () => {
    setMobileForTest(true)
    const api = mock()
    const { container } = render(<ItemDetail item={join} onClose={() => {}} />)
    expect(within(container).getByText(/on your Mac/)).toBeInTheDocument()
    expect(api.sharingGet).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'It matches, let them in' })).toBeNull()
    setMobileForTest(false)
  })
})
