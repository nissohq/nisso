import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { MobileStatus } from '../../shared/mobile'
import type { NissoApi } from '../../shared/ipc'
import type { DoorView } from '../../shared/sharing-host'
import { encodeError } from '../../shared/i18n/errors'
import { MobileSection } from './MobileSection'

const TS = { installed: true, running: true, loginName: 'me@x.io', dnsName: 'mac.ts.net' }
const OFF: MobileStatus = { enabled: false, url: null, tailscale: TS, error: null, publicOn: false }
const ON: MobileStatus = { enabled: true, url: 'https://mac.ts.net:8443/', tailscale: TS, error: null, publicOn: false }
const DEVICE = { id: 'd1', name: 'iPhone', createdAt: 1, lastSeenAt: 2, pushEnabled: false }

function mount(over: Record<string, unknown> = {}, cards = false) {
  const api = {
    mobileStatus: vi.fn(async () => OFF),
    mobileSetEnabled: vi.fn(async (on: boolean) => (on ? ON : OFF)),
    mobilePairStart: vi.fn(async () => ({ code: 'ABCDEFGH', expiresAt: Date.now() + 120_000, url: 'https://mac.ts.net:8443/#pair', qrDataUrl: 'data:image/png;base64,xx' })),
    mobileDevices: vi.fn(async () => [DEVICE]),
    mobileRevoke: vi.fn(async () => {}),
    onMobileDevicesChanged: vi.fn(() => () => {}),
    ...over
  }
  window.nisso = api as unknown as NissoApi
  render(<MobileSection cards={cards} />)
  return api
}

test('the Phone access switch calls mobileSetEnabled(true)', async () => {
  const api = mount()
  const sw = await screen.findByRole('switch', { name: 'Phone access' })
  await waitFor(() => expect(sw).not.toBeDisabled())
  fireEvent.click(sw)
  await waitFor(() => expect(api.mobileSetEnabled).toHaveBeenCalledWith(true))
  await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'))
})

test('when enabled, pairing shows the QR image and the code as ABCD-EFGH', async () => {
  mount({ mobileStatus: vi.fn(async () => ON) })
  fireEvent.click(await screen.findByRole('button', { name: 'Pair a phone' }))
  const img = await screen.findByRole('img')
  expect(img).toHaveAttribute('src', 'data:image/png;base64,xx')
  expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument()
  expect(screen.getByText(/add it to the home screen/)).toBeInTheDocument()
})

test('each device has a Undo button calling mobileRevoke(id)', async () => {
  const api = mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
  await waitFor(() => expect(api.mobileRevoke).toHaveBeenCalledWith('d1'))
})

test('the Tailscale error text is shown', async () => {
  mount({ mobileStatus: vi.fn(async () => ({ ...OFF, error: 'Tailscale is not running. Start it, then try again.' })) })
  expect(await screen.findByText('Tailscale is not running. Start it, then try again.')).toBeInTheDocument()
})

test('rejected status shows "Unavailable."', async () => {
  mount({ mobileStatus: vi.fn(async () => Promise.reject(new Error('boom'))) })
  expect(await screen.findByText('Unavailable.')).toBeInTheDocument()
  expect(screen.getByRole('switch', { name: 'Phone access' })).toBeDisabled()
})

test('a device that pairs while the code is shown replaces the code with the device list', async () => {
  vi.useFakeTimers()
  const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  try {
    const devices = vi.fn(async () => [] as (typeof DEVICE)[])
    mount({
      mobileStatus: vi.fn(async () => ON),
      mobileDevices: devices,
      mobilePairStart: vi.fn(async () => ({ code: 'ABCDEFGH', expiresAt: Date.now() + 120_000, url: 'u', qrDataUrl: 'data:image/png;base64,xx' }))
    })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Pair a phone' }))
    await tick(0)
    expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument()
    await tick(2000)
    expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument()
    devices.mockResolvedValue([DEVICE])
    await tick(2000)
    expect(screen.queryByText('ABCD-EFGH')).toBeNull()
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.getByText(/^iPhone/)).toBeInTheDocument()
    const n = devices.mock.calls.length
    await tick(6000)
    expect(devices.mock.calls.length).toBe(n)
  } finally {
    vi.useRealTimers()
  }
})

test.each(['mobile.notRunning', null])('a switch that was refused says why (%s), and shows how it is now', async (code) => {
  const api = mount({ mobileSetEnabled: vi.fn(async () => Promise.reject(new Error(code ? `Error invoking remote method 'x': Error: ${encodeError(code)}` : 'EACCES: /Users/x')) ) })
  const sw = await screen.findByRole('switch', { name: 'Phone access' })
  await waitFor(() => expect(sw).toBeEnabled())
  fireEvent.click(sw)
  expect(await screen.findByRole('alert')).toHaveTextContent(code ? 'Tailscale is not running. Start it, then try again.' : 'Something went wrong.')
  await waitFor(() => expect(api.mobileStatus).toHaveBeenCalledTimes(2))
})

test.each([false, true])('turning it on is read out, and the pressed switch keeps the focus (cards: %s)', async (cards) => {
  let done!: (s: MobileStatus) => void
  const api = mount({ mobileSetEnabled: vi.fn(() => new Promise((r) => (done = r))) }, cards)
  const sw = await screen.findByRole('switch', { name: 'Phone access' })
  await waitFor(() => expect(sw).toBeEnabled())
  sw.focus()
  fireEvent.click(sw)
  expect(screen.getByRole('status')).toHaveTextContent('Turning on…')
  expect(sw).toBeEnabled()
  expect(sw).toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(sw)
  expect(api.mobileSetEnabled).toHaveBeenCalledOnce()
  await act(async () => done(ON))
  expect(sw).not.toHaveAttribute('aria-disabled')
  expect(sw).toHaveFocus()
  expect(screen.queryByText('Turning on…')).toBeNull()
})

test.each<[string | null, string]>([
  ['mobile.phoneOff', 'Phone access is turned off.'],
  [null, 'Pairing failed.']
])('a code that was refused says why (%s)', async (code, says) => {
  mount({ mobileStatus: vi.fn(async () => ON), mobilePairStart: vi.fn(async () => Promise.reject(new Error(code ? encodeError(code) : 'EACCES'))) })
  fireEvent.click(await screen.findByRole('button', { name: 'Pair a phone' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(says)
})

test('a device with pushEnabled shows "notifications on"', async () => {
  mount({ mobileDevices: vi.fn(async () => [{ ...DEVICE, pushEnabled: true }]) })
  expect(await screen.findByText(/notifications on/)).toBeInTheDocument()
})

test('the device list reloads when the main process reports a change, and unsubscribes on unmount', async () => {
  let fire: () => void = () => {}
  const off = vi.fn()
  const devices = vi.fn(async () => [DEVICE])
  const api = mount({ mobileDevices: devices, onMobileDevicesChanged: vi.fn((cb: () => void) => { fire = cb; return off }) })
  await screen.findByText(/^iPhone/)
  devices.mockResolvedValue([{ ...DEVICE, pushEnabled: true }])
  act(() => fire())
  expect(await screen.findByText(/notifications on/)).toBeInTheDocument()
  expect(api.onMobileDevicesChanged).toHaveBeenCalledTimes(1)
  cleanup()
  expect(off).toHaveBeenCalled()
})

describe.each([['in Settings', true], ['in the first-run wizard', false]])('phones without Tailscale, %s', (_where, cards) => {
  const ADDRESS = 'https://mac.tail1234.ts.net:10000'
  const CLOSED: DoorView = { state: 'closed', address: null, problem: null }
  const OPENING: DoorView = { ...CLOSED, state: 'opening' }
  const OPEN: DoorView = { state: 'open', address: ADDRESS, problem: null }
  const failed = (problem: DoorView['problem']): DoorView => ({ state: 'failed', address: null, problem })
  const st = (door: DoorView | undefined, publicOn: boolean, more: Partial<MobileStatus> = {}): MobileStatus => ({ ...ON, publicOn, ...(door ? { door } : {}), ...more })
  const CODE = { code: 'ABCDEFGH', expiresAt: Date.now() + 120_000, url: `${ADDRESS}/pair#code=ABCD-EFGH`, qrDataUrl: 'data:image/png;base64,xx' }
  const NAME = { name: 'Access without Tailscale' }
  const pairBtn = () => screen.getByRole('button', { name: cards ? 'Pair' : 'Pair a phone' })

  /** The main process: `push` is its word that something changed, and what it answers when it is asked again. */
  function open(first: MobileStatus, over: Record<string, unknown> = {}) {
    let now = first
    let cb: (s: MobileStatus) => void = () => {}
    const off = vi.fn()
    const api = {
      mobileStatus: vi.fn(async () => now),
      mobileSetEnabled: vi.fn(async () => now),
      mobileSetPublic: vi.fn(async (on: boolean) => (now = { ...now, publicOn: on })),
      mobileDoorRetry: vi.fn(async () => undefined),
      mobileAddressSeen: vi.fn(async () => undefined),
      mobilePairStart: vi.fn(async () => CODE),
      mobileDevices: vi.fn(async () => [] as object[]),
      mobileRevoke: vi.fn(async () => {}),
      openExternal: vi.fn(async () => undefined),
      onMobileDevicesChanged: vi.fn(() => () => {}),
      onMobileStatus: vi.fn((f: typeof cb) => ((cb = f), off)),
      ...over
    }
    window.nisso = api as unknown as NissoApi
    const view = render(<MobileSection cards={cards} />)
    return { api, off, view, push: (s: MobileStatus) => act(() => cb((now = s))), set: (s: MobileStatus) => void (now = s) }
  }
  const sw = () => screen.findByRole('switch', NAME)
  const doorState = () => within(screen.getByRole('switch', NAME).closest<HTMLElement>('.st-row')!).getByRole('status')

  test('the row is hidden without status.door, and while phone access is off', async () => {
    const m = open(st(undefined, true))
    await screen.findByText(ON.url!)
    expect(screen.queryByRole('switch', NAME)).toBeNull()
    m.push({ ...OFF, door: CLOSED })
    expect(screen.queryByRole('switch', NAME)).toBeNull()
    m.push(st(CLOSED, false))
    expect(await sw()).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText(/Nothing has to be installed on the phone\..*only a phone that you paired.*Tailscale name/)).toBeInTheDocument()
    m.view.unmount()
    expect(m.off).toHaveBeenCalled()
  })

  test('the switch calls mobileSetPublic(true), and says what goes on from the press', async () => {
    let done!: (s: MobileStatus) => void
    const m = open(st(CLOSED, false), { mobileSetPublic: vi.fn(() => new Promise((r) => (done = r))) })
    fireEvent.click(await sw())
    expect(m.api.mobileSetPublic).toHaveBeenCalledExactlyOnceWith(true)
    expect(await sw()).toHaveAttribute('aria-checked', 'true')
    expect(doorState()).toHaveTextContent('Setting up the address… The first time this can take up to 10 minutes.')
    await act(async () => done(st(CLOSED, true)))
    expect(doorState()).toHaveTextContent('Setting up the address…')
    m.push(st(OPEN, true))
    expect(doorState()).toHaveTextContent(`Live: ${ADDRESS}`)
  })

  test('opening disables pairing and says why', async () => {
    const m = open(st(OPENING, true))
    await sw()
    expect(pairBtn()).toBeDisabled()
    expect(screen.getByText('You can pair once the public address is ready.')).toBeInTheDocument()
    expect(await sw()).toBeEnabled()
    m.push(st(OPEN, true))
    expect(pairBtn()).toBeEnabled()
    expect(screen.queryByText('You can pair once the public address is ready.')).toBeNull()
  })

  test('a press while it is being set up takes it back, and the last press counts', async () => {
    const ends: ((s: MobileStatus) => void)[] = []
    const m = open(st(OPENING, true), { mobileSetPublic: vi.fn(() => new Promise((r) => ends.push(r))) })
    fireEvent.click(await sw())
    expect(await sw()).toHaveAttribute('aria-checked', 'false')
    expect(doorState()).toHaveTextContent('Taking the address down… The phone can no longer get in by it.')
    fireEvent.click(await sw())
    expect(m.api.mobileSetPublic.mock.calls).toEqual([[false], [true]])
    await act(async () => ends[0](st(CLOSED, false)))
    expect(await sw()).toHaveAttribute('aria-checked', 'true')
    await act(async () => ends[1](st(OPENING, true)))
    expect(await sw()).toHaveAttribute('aria-checked', 'true')
  })

  test('being closed is said also by a page that was opened meanwhile', async () => {
    const m = open(st(CLOSED, false, { doorClosing: true }))
    expect(await sw()).toHaveAttribute('aria-checked', 'false')
    expect(doorState()).toHaveTextContent('Taking the address down…')
    m.push(st(CLOSED, false))
    expect(doorState()).toBeEmptyDOMElement()
    // Phone access is going off: the switch keeps what it is set to.
    m.push(st(CLOSED, true, { doorClosing: true }))
    expect(doorState()).toHaveTextContent('Taking the address down…')
  })

  test("notAllowed shows Tailscale's link, and no word of Funnel", async () => {
    const m = open(st(failed({ code: 'notAllowed', link: 'https://login.tailscale.com/f/funnel?node=x' }), true))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Allow the public address')
    expect(alert).not.toHaveTextContent(/Funnel|guest/i)
    fireEvent.click(within(alert).getByRole('button', { name: 'Allow it at Tailscale' }))
    expect(m.api.openExternal).toHaveBeenCalledWith('https://login.tailscale.com/f/funnel?node=x')
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(m.api.mobileDoorRetry).toHaveBeenCalledOnce()
    expect(await sw()).toHaveAttribute('aria-checked', 'true')
    // The way over Tailscale goes on.
    expect(pairBtn()).toBeEnabled()
    expect(screen.getByText(/only a phone that runs Tailscale/)).toBeInTheDocument()
  })

  test.each<[string, DoorView['problem'], RegExp, RegExp?]>([
    ['noTailscale', { code: 'noTailscale' }, /Only this Mac needs it, the phone does not/],
    ['noFreePort', { code: 'noFreePort', ports: [443, 8443, 10000], reserved: [443] }, /8443, 10000\. Free one of them/, /443, 8443/],
    ['noFreePort, all Nisso\'s own', { code: 'noFreePort', ports: [443], reserved: [443] }, /used by the sharing of your bots\. Allow another one/, /[Ff]ree one/],
    ['portTaken', { code: 'portTaken', ports: [10000] }, /Another program took your phone’s address, on this port: 10000/],
    ['timeout', { code: 'timeout' }, /could not be reached from outside/]
  ])('a problem in the words of the phone: %s', async (_n, problem, says, never) => {
    open(st(failed(problem), true))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(says)
    expect(alert).not.toHaveTextContent(/guest/i)
    if (never) expect(alert).not.toHaveTextContent(never)
  })

  test('while a switch-off is under way the old problem is gone', async () => {
    open(st(failed({ code: 'timeout' }), true), { mobileSetPublic: vi.fn(() => new Promise(() => {})) })
    fireEvent.click(await sw())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('an address that could not be taken back is said, also when the row is not there, and can be tried again', async () => {
    const left = { code: 'unpublish' as const, text: encodeError('mobile.doorUnpublish') }
    const m = open({ ...OFF, doorLeft: left })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('could not be taken down')
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(m.api.mobileDoorRetry).toHaveBeenCalledOnce()
    m.push({ ...OFF, doorLeft: left, doorClosing: true })
    expect(within(screen.getByRole('alert')).getByRole('button')).toHaveAttribute('aria-disabled', 'true')
    // Switched on again, the address is wanted.
    m.push(st(OPEN, true, { doorLeft: left }))
    expect(screen.queryByRole('alert')).toBeNull()
    m.push(st(CLOSED, false, { doorLeft: { code: 'otherAccount', text: encodeError('mobile.doorOtherAccount', { name: 'b@x' }) } }))
    expect(within(screen.getByRole('alert')).queryByRole('button')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('b@x')
  })

  test('a retry that is refused says why', async () => {
    const m = open(st(CLOSED, false, { doorLeft: { code: 'recordBroken', text: encodeError('mobile.doorRecordBroken') } }), {
      mobileDoorRetry: vi.fn(async () => Promise.reject(new Error(encodeError('mobile.doorRecordUnchecked'))))
    })
    fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/couldn't check with Tailscale/)).toHaveAttribute('role', 'alert')
    // It stays until something is pressed again, whatever the main process tells meanwhile.
    m.push(st(CLOSED, false))
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn't check with Tailscale/)
    fireEvent.click(await sw())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('off that could not be stored is still said once the address is taken down', async () => {
    const m = open(st(OPEN, true))
    m.api.mobileSetPublic.mockImplementationOnce(async () => {
      m.set(st(CLOSED, false, { doorClosing: true }))
      throw new Error('EACCES: prefs.json')
    })
    fireEvent.click(await sw())
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong.')
    m.push(st(CLOSED, false))
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong.')
    fireEvent.click(screen.getByRole('switch', { name: 'Phone access' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test.each<[NonNullable<DoorView['problem']>['code'], RegExp]>([
    ['noTailscale', /You can pair only while Tailscale runs on this Mac\./],
    ['tailscaleOff', /You can pair only while Tailscale runs on this Mac\./],
    ['noCerts', /You can pair only once HTTPS is on at Tailscale\./]
  ])('no pairing where no phone could come in: %s', async (code, says) => {
    const m = open(st(failed({ code: 'timeout' }), true), { mobilePairStart: vi.fn(async () => ({ ...CODE, url: `${ON.url}#pair` })) })
    await sw()
    fireEvent.click(pairBtn())
    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument()
    m.push(st(failed({ code }), true))
    expect(pairBtn()).toBeDisabled()
    expect(screen.getByText(says)).toBeInTheDocument()
    expect(screen.queryByText(/only a phone that runs Tailscale/)).toBeNull()
    // Its link leads nowhere now.
    expect(screen.queryByText('ABCD-EFGH')).toBeNull()
  })

  test('the keyboard keeps its place: a pressed button stays, and a row that goes gives the focus to the switch', async () => {
    let done!: () => void
    const m = open(st(failed({ code: 'timeout' }), true), { mobileDoorRetry: vi.fn(() => new Promise<void>((r) => (done = r))) })
    const again = within(await screen.findByRole('alert')).getByRole('button', { name: 'Try again' })
    again.focus()
    fireEvent.click(again)
    expect(again).toBeEnabled()
    expect(again).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(again)
    expect(m.api.mobileDoorRetry).toHaveBeenCalledOnce()
    await act(async () => done())
    expect(again).toHaveFocus()
    m.push(st(OPENING, true))
    expect(await sw()).toHaveFocus()
  })

  test('a switch that was refused says why, and shows how it is now', async () => {
    const m = open(st(CLOSED, false), { mobileSetPublic: vi.fn(async () => Promise.reject(new Error(encodeError('mobile.publicNotHere')))) })
    fireEvent.click(await sw())
    expect(await screen.findByRole('alert')).toHaveTextContent("can't be turned on from this Mac right now")
    await waitFor(async () => expect(await sw()).toHaveAttribute('aria-checked', 'false'))
    expect(m.api.mobileStatus).toHaveBeenCalledTimes(2)
  })

  test('a switch that went back to off on this Mac says so', async () => {
    const m = open(st(CLOSED, false, { publicWentOff: true }))
    expect(await screen.findByText(/not sure that you turned it on on this Mac/)).toBeInTheDocument()
    m.push(st(OPENING, true))
    expect(screen.queryByText(/not sure that you turned it on/)).toBeNull()
  })

  test('while it is not known yet whether this is the Mac: it says that it is closed, and a phone with Tailscale can be paired', async () => {
    const m = open(st(CLOSED, true, { publicUnchecked: true }), { mobilePairStart: vi.fn(async () => ({ ...CODE, url: `${ON.url}#pair` })) })
    expect(await sw()).toHaveAttribute('aria-checked', 'true')
    expect(doorState()).toHaveTextContent(/The address is still closed.*tries again by itself/)
    expect(screen.queryByText(/Setting up the address/)).toBeNull()
    expect(screen.getByText(/only a phone that runs Tailscale/)).toBeInTheDocument()
    fireEvent.click(pairBtn())
    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument()
    m.push(st(OPENING, true))
    expect(doorState()).toHaveTextContent('Setting up the address…')
  })

  test('a new address: under it and beside the QR code it says that the phone may not find it yet', async () => {
    const FRESH = 'New address: if your phone cannot find it yet, wait a few minutes and try again.'
    const m = open(st(OPEN, true, { addressFresh: true }))
    await sw()
    expect(doorState()).toHaveTextContent(FRESH)
    fireEvent.click(pairBtn())
    await screen.findByText('ABCD-EFGH')
    expect(screen.getAllByText(FRESH)).toHaveLength(2)
    m.push(st(OPEN, true))
    expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument()
    expect(screen.queryByText(FRESH)).toBeNull()
    m.push(st(OPENING, true, { addressFresh: true }))
    expect(screen.queryByText(FRESH)).toBeNull()
  })

  test('a changed address: whom to pair again, until it is closed', async () => {
    const m = open(st(OPEN, true, { addressChanged: true }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The public address has changed')
    expect(alert).toHaveTextContent(/paired at the old address/)
    const close = within(alert).getByRole('button', { name: 'OK' })
    close.focus()
    fireEvent.click(close)
    expect(m.api.mobileAddressSeen).toHaveBeenCalledOnce()
    m.push(st(OPEN, true))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(await sw()).toHaveFocus()
  })

  test('a changed address is said only while the new one is live, and a close that fails says so', async () => {
    const m = open(st(OPENING, true, { addressChanged: true }), { mobileAddressSeen: vi.fn(async () => Promise.reject(new Error('EACCES'))) })
    await sw()
    expect(screen.queryByRole('alert')).toBeNull()
    m.push(st(OPEN, true, { addressChanged: true }))
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button'))
    expect(await screen.findByText('Something went wrong.')).toBeInTheDocument()
    expect(screen.getByText('The public address has changed')).toBeInTheDocument()
  })

  test('a code that expired while Tailscale was off does not come back with it', async () => {
    const now = vi.spyOn(Date, 'now')
    try {
      const m = open(st(OPEN, true))
      await sw()
      fireEvent.click(pairBtn())
      expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument()
      m.push(st(failed({ code: 'tailscaleOff' }), true))
      m.push(st(OPEN, true))
      expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument()
      m.push(st(failed({ code: 'tailscaleOff' }), true))
      now.mockReturnValue(CODE.expiresAt + 1)
      m.push(st(OPEN, true))
      expect(screen.queryByText('ABCD-EFGH')).toBeNull()
    } finally {
      now.mockRestore()
    }
  })

  test('the code: whom to pair while the address is public; it goes once its link leads nowhere', async () => {
    const m = open(st(OPEN, true))
    await sw()
    fireEvent.click(pairBtn())
    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument()
    expect(screen.getByText('A paired phone has full control of this Nisso. Pair only your own. If you lose it, revoke it here.')).toBeInTheDocument()
    m.push(st(CLOSED, false))
    expect(screen.queryByText('ABCD-EFGH')).toBeNull()
  })

  test('a code for Tailscale goes once there is a public address, and says nothing of it before', async () => {
    const m = open(st(failed({ code: 'timeout' }), true), { mobilePairStart: vi.fn(async () => ({ ...CODE, url: `${ON.url}#pair` })) })
    await sw()
    fireEvent.click(pairBtn())
    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument()
    expect(screen.queryByText(/has full control/)).toBeNull()
    m.push(st(OPEN, true))
    expect(screen.queryByText('ABCD-EFGH')).toBeNull()
  })

  test('each device shows how it comes in', async () => {
    open(st(OPEN, true), { mobileDevices: vi.fn(async () => [{ ...DEVICE, name: 'Old', legacy: true }, { ...DEVICE, id: 'd2', name: 'New', legacy: false, pushEnabled: true }]) })
    expect(await screen.findByText(cards ? /· Tailscale$/ : 'Old · Tailscale')).toBeInTheDocument()
    expect(screen.getByText(cards ? /· with a key · notifications on$/ : 'New · with a key · notifications on')).toBeInTheDocument()
  })
})
