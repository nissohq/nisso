import { act, fireEvent, render, screen } from '@testing-library/react'
import type { DictationState } from '../../shared/dictation'
import { withDictation } from '../dictation/test-nisso'
import { DictationGroup } from './DictationGroup'

const BYTES = 671_607_391
const shown = async (state: DictationState, maySwitch = true) => {
  const api = withDictation(state, maySwitch)
  render(<DictationGroup />)
  await act(async () => undefined)
  return api
}
afterEach(() => {
  delete (window as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
})
const toggle = () => screen.getByRole('switch', { name: 'Speak instead of typing' })

test('off: the size and where the voice goes; the switch downloads', async () => {
  const api = await shown({ state: 'off', bytes: BYTES })
  expect(screen.getByText(/about 670 MB, once\. Your voice does not leave your machine/)).toBeInTheDocument()
  expect(toggle()).not.toBeChecked()
  api.dictationSetOn.mockResolvedValue({ state: 'downloading', done: 336_000_000, bytes: BYTES })
  await act(async () => fireEvent.click(toggle()))
  expect(api.dictationSetOn).toHaveBeenCalledExactlyOnceWith(true)
  expect(toggle()).toBeChecked()
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
})

test('ready: says what turning it off takes away', async () => {
  const api = await shown({ state: 'ready' })
  expect(screen.getByText(/deletes the downloaded language model/)).toBeInTheDocument()
  expect(toggle()).toBeChecked()
  await act(async () => fireEvent.click(toggle()))
  expect(api.dictationSetOn).toHaveBeenCalledExactlyOnceWith(false)
})

test.each([
  [{ state: 'cannot', why: 'memory' }, /at least 2 GB/],
  [{ state: 'cannot', why: 'disk' }, /not enough room/],
  [{ state: 'failed', error: '⟦dictation.badDownload⟧{}' }, /was damaged/]
] as const)('%j: the reason, and both presses, as it may be on or off', async (state, text) => {
  const api = await shown(state)
  expect(screen.getByText(text)).toBeInTheDocument()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Turn off' })))
  expect(api.dictationSetOn.mock.calls).toEqual([[true], [false]])
})

test('a machine that can never do it says so, with nothing to press', async () => {
  await shown({ state: 'cannot', why: 'system' })
  expect(screen.getByText('Dictation does not work on this machine.')).toBeInTheDocument()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

test("the phone of the Mac sees where to turn it on, the VPS's page sees the switch", async () => {
  ;(window as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
  await shown({ state: 'off', bytes: BYTES }, false)
  expect(screen.getByText(/Settings › General › Dictation/)).toBeInTheDocument()
  expect(screen.queryByRole('switch')).toBeNull()
  document.body.innerHTML = ''
  await shown({ state: 'off', bytes: BYTES }, true)
  expect(toggle()).toBeInTheDocument()
  expect(screen.getByText(/only to your own machine/)).toBeInTheDocument()
})

describe("what the microphone's permission means for the bots", () => {
  const sentence = /a bot's command could record too.*orange dot/
  const peer = (kind: 'mac' | 'vps') => ({ id: kind, kind, name: kind, url: '' })
  const home = (o: object) => {
    window.nisso = { homebaseInfo: vi.fn(async () => ({ mode: 'builtin', role: 'home', home: peer('mac'), self: peer('mac'), peers: [peer('mac'), peer('vps')], homeMode: null, ...o })), homebasePeerReachable: vi.fn(async () => true) } as never
  }
  afterEach(() => void ((window as { nisso?: unknown }).nisso = undefined))

  test.each([{ state: 'off', bytes: BYTES }, { state: 'ready' }, { state: 'cannot', why: 'memory' }] as const)('is said at the switch on the Mac: %j', async (state) => {
    home({})
    await shown(state)
    expect(screen.getByText(sentence)).toBeInTheDocument()
  })

  test('with a VPS beside it the bots run here too', async () => {
    home({ homeMode: 'shared', home: peer('vps') })
    await shown({ state: 'ready' })
    expect(screen.getByText(sentence)).toBeInTheDocument()
  })

  test("is not said where the bots run elsewhere, on a phone or the VPS's page, or where there is no dictation", async () => {
    home({ role: 'guest', home: peer('vps') })
    await shown({ state: 'ready' })
    expect(screen.queryByText(sentence)).toBeNull()
    home({})
    await shown({ state: 'cannot', why: 'system' })
    expect(screen.queryByText(sentence)).toBeNull()
    ;(window as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true
    await shown({ state: 'ready' })
    expect(screen.queryByText(sentence)).toBeNull()
  })
})

test('a switch that fails says so', async () => {
  const api = await shown({ state: 'off', bytes: BYTES })
  api.dictationSetOn.mockRejectedValue(new Error('⟦dictation.switchFailed⟧{}'))
  await act(async () => fireEvent.click(toggle()))
  expect(screen.getByRole('alert')).toHaveTextContent('could not be switched')
})
