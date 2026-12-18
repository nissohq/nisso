import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { PushSection, type PushSectionClient } from './PushSection'
import type { PushWhen, PushWhenState } from '../../shared/mobile'
import { encodeError } from '../../shared/i18n/errors'

const subJson = { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'p', auth: 'a' } }

const MAC: PushWhen[] = ['away', 'always', 'never']

function setup(o: { standalone?: boolean; subscribed?: boolean; permission?: NotificationPermission; requested?: NotificationPermission } = {}) {
  let sub: object | null = o.subscribed ? { toJSON: () => subJson, unsubscribe: vi.fn(async () => true) } : null
  const pushManager = {
    getSubscription: vi.fn(async () => sub),
    subscribe: vi.fn(async () => (sub = { toJSON: () => subJson, unsubscribe: vi.fn(async () => true) }))
  }
  const registration = Promise.resolve({ pushManager } as unknown as ServiceWorkerRegistration)
  vi.stubGlobal('Notification', {
    permission: o.permission ?? 'default',
    requestPermission: vi.fn(async () => o.requested ?? 'granted')
  })
  vi.stubGlobal('PushManager', class {})
  Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true })
  Object.defineProperty(navigator, 'standalone', { value: o.standalone ?? true, configurable: true })
  const client = {
    pushKey: vi.fn(async () => 'AQAB'),
    pushSubscribe: vi.fn(async () => {}),
    pushUnsubscribe: vi.fn(async () => {}),
    pushTest: vi.fn(async () => {}),
    pushWhen: vi.fn(async (): Promise<PushWhenState | null> => null),
    setPushWhen: vi.fn(async (when: PushWhen): Promise<PushWhenState> => ({ when, choices: MAC })),
    onLink: vi.fn((cb: (s: 'up' | 'down') => void) => {
      cb('up')
      return () => {}
    })
  } satisfies PushSectionClient
  return { client, registration }
}

afterEach(() => {
  vi.unstubAllGlobals()
  delete (navigator as unknown as Record<string, unknown>).standalone
  delete (navigator as unknown as Record<string, unknown>).serviceWorker
})

describe('PushSection', () => {
  it('not standalone shows the home-screen hint and no button', () => {
    const { client, registration } = setup({ standalone: false })
    render(<PushSection client={client} registration={registration} />)
    expect(screen.getByText('To get notifications, open the app from your Home Screen.')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('"Turn on notifications" enables and then shows "On for this phone."', async () => {
    const { client, registration } = setup()
    render(<PushSection client={client} registration={registration} />)
    const btn = await screen.findByRole('button', { name: 'Turn on notifications' })
    await act(async () => fireEvent.click(btn))
    expect(client.pushSubscribe).toHaveBeenCalledWith(subJson)
    expect(await screen.findByText('On for this phone.')).toBeInTheDocument()
  })

  it('requestPermission runs synchronously inside the click, before any awaited work', async () => {
    const { client, registration } = setup()
    render(<PushSection client={client} registration={registration} />)
    const btn = await screen.findByRole('button', { name: 'Turn on notifications' })
    fireEvent.click(btn)
    // No await since the click: the prompt must already be requested, and nothing else started.
    expect(Notification.requestPermission).toHaveBeenCalledTimes(1)
    expect(client.pushKey).not.toHaveBeenCalled()
    await act(async () => {})
  })

  it('shows "Turning on…" and disables the button while enabling', async () => {
    const { client, registration } = setup()
    let release: (k: string) => void = () => {}
    client.pushKey.mockImplementation(() => new Promise<string>((r) => { release = r }))
    render(<PushSection client={client} registration={registration} />)
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Turn on notifications' })))
    const busy = await screen.findByRole('button', { name: 'Turning on…' })
    expect(busy).toBeDisabled()
    await act(async () => release('AQAB'))
    expect(await screen.findByText('On for this phone.')).toBeInTheDocument()
  })

  it('"Turn off" calls disablePush', async () => {
    const { client, registration } = setup({ subscribed: true })
    render(<PushSection client={client} registration={registration} />)
    const btn = await screen.findByRole('button', { name: 'Turn off' })
    await act(async () => fireEvent.click(btn))
    expect(client.pushUnsubscribe).toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: 'Turn on notifications' })).toBeInTheDocument()
  })

  it('"Test notification" shows "Test notification sent."', async () => {
    const { client, registration } = setup({ subscribed: true })
    render(<PushSection client={client} registration={registration} />)
    const btn = await screen.findByRole('button', { name: 'Test notification' })
    await act(async () => fireEvent.click(btn))
    expect(client.pushTest).toHaveBeenCalled()
    expect(await screen.findByText('Test notification sent.')).toBeInTheDocument()
  })

  it('shows the error of a failed test push', async () => {
    const { client, registration } = setup({ subscribed: true })
    client.pushTest.mockRejectedValue(new Error('Could not'))
    render(<PushSection client={client} registration={registration} />)
    const btn = await screen.findByRole('button', { name: 'Test notification' })
    await act(async () => fireEvent.click(btn))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not')
  })

  it('denied permission shows the iPhone settings hint', async () => {
    const { client, registration } = setup({ permission: 'denied' })
    render(<PushSection client={client} registration={registration} />)
    expect(screen.getByText(/iPhone Settings → Notifications → Nisso/)).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('a denied prompt result shows the same hint', async () => {
    const { client, registration } = setup({ requested: 'denied' })
    render(<PushSection client={client} registration={registration} />)
    const btn = await screen.findByRole('button', { name: 'Turn on notifications' })
    await act(async () => fireEvent.click(btn))
    expect(await screen.findByText(/iPhone Settings/)).toBeInTheDocument()
    expect(client.pushSubscribe).not.toHaveBeenCalled()
  })

  describe('when it tells me', () => {
    const radios = () => screen.getAllByRole('radio').map((r) => [(r as HTMLInputElement).labels![0].textContent, (r as HTMLInputElement).checked])
    const open = async (state: PushWhenState | null, o: Parameters<typeof setup>[0] = { subscribed: true }) => {
      const s = setup(o)
      s.client.pushWhen.mockResolvedValue(state)
      await act(async () => void render(<PushSection client={s.client} registration={s.registration} />))
      return s
    }

    it("shows the Mac's choices, and the new one once it is stored", async () => {
      const { client } = await open({ when: 'away', choices: MAC })
      expect(screen.getByRole('radiogroup', { name: 'When to notify me' })).toBeInTheDocument()
      expect(radios()).toEqual([["When I'm not at the computer", true], ['Always', false], ['Never', false]])
      await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'Always' })))
      expect(client.setPushWhen).toHaveBeenCalledWith('always')
      expect(radios().map((r) => r[1])).toEqual([false, true, false])
    })

    it('a VPS offers two', async () => {
      await open({ when: 'always', choices: ['always', 'never'] })
      expect(radios()).toEqual([['Always', true], ['Never', false]])
    })

    it('is not there, and nothing is said, when the machine does not know it or cannot be asked', async () => {
      await open(null)
      expect(screen.getByText('On for this phone.')).toBeInTheDocument()
      expect(screen.queryByRole('radiogroup')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('a machine that cannot be reached is asked again when it can be', async () => {
      const { client, registration } = setup({ subscribed: true })
      let link: (s: 'up' | 'down') => void = () => {}
      client.onLink.mockImplementation((cb) => {
        link = cb
        cb('up')
        return () => {}
      })
      client.pushWhen.mockRejectedValueOnce(new Error('offline'))
      await act(async () => void render(<PushSection client={client} registration={registration} />))
      expect(screen.queryByRole('radiogroup')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      client.pushWhen.mockResolvedValue({ when: 'never', choices: MAC })
      await act(async () => link('down'))
      expect(client.pushWhen).toHaveBeenCalledTimes(1)
      await act(async () => link('up'))
      expect(radios().map((r) => r[1])).toEqual([false, false, true])
    })

    it('is there only while notifications are on for this phone', async () => {
      const { client } = await open({ when: 'away', choices: MAC }, {})
      expect(client.pushWhen).not.toHaveBeenCalled()
      expect(screen.queryByRole('radiogroup')).toBeNull()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Turn on notifications' })))
      expect(screen.getByRole('radiogroup')).toBeInTheDocument()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Turn off' })))
      expect(screen.queryByRole('radiogroup')).toBeNull()
    })

    it('a change that fails says so and leaves the choice as it was', async () => {
      const { client } = await open({ when: 'away', choices: MAC })
      client.setPushWhen.mockRejectedValue(new Error(encodeError('mobile.genericError')))
      await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'Never' })))
      expect(screen.getByRole('alert')).not.toBeEmptyDOMElement()
      expect(radios().map((r) => r[1])).toEqual([true, false, false])
      expect(screen.getByRole('radio', { name: 'Never' })).toBeEnabled()
    })

    it('a change that only seemed to fail is shown as it is stored', async () => {
      const { client } = await open({ when: 'away', choices: MAC })
      client.setPushWhen.mockRejectedValue(new Error('timed out'))
      client.pushWhen.mockResolvedValue({ when: 'never', choices: MAC })
      await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'Never' })))
      expect(client.pushWhen).toHaveBeenCalledTimes(2)
      expect(radios().map((r) => r[1])).toEqual([false, false, true])
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('keeps the focus while a change is stored, and takes no other meanwhile', async () => {
      const { client } = await open({ when: 'away', choices: MAC })
      let stored: (s: PushWhenState) => void = () => {}
      client.setPushWhen.mockImplementation(() => new Promise((r) => { stored = r }))
      const never = screen.getByRole('radio', { name: 'Never' })
      never.focus()
      await act(async () => fireEvent.click(never))
      expect(never).toBeEnabled()
      expect(never).toHaveAttribute('aria-disabled', 'true')
      await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'Always' })))
      expect(client.setPushWhen).toHaveBeenCalledTimes(1)
      await act(async () => stored({ when: 'never', choices: MAC }))
      expect(never).toHaveFocus()
      expect(never).toHaveAttribute('aria-disabled', 'false')
      expect(radios().map((r) => r[1])).toEqual([false, false, true])
    })

    it('an answer from before the change does not undo it', async () => {
      const { client, registration } = setup({ subscribed: true })
      let link: (s: 'up' | 'down') => void = () => {}
      client.onLink.mockImplementation((cb) => {
        link = cb
        cb('up')
        return () => {}
      })
      client.pushWhen.mockResolvedValueOnce({ when: 'away', choices: MAC })
      await act(async () => void render(<PushSection client={client} registration={registration} />))
      let late: (s: PushWhenState) => void = () => {}
      client.pushWhen.mockImplementationOnce(() => new Promise((r) => { late = r }))
      await act(async () => link('up'))
      await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'Never' })))
      await act(async () => late({ when: 'away', choices: MAC }))
      expect(radios().map((r) => r[1])).toEqual([false, false, true])
    })
  })
})
