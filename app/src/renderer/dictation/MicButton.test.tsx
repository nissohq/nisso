import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ResumeKeyProvider } from '../mobile/resume'
import { KeptDictation } from './KeptDictation'
import { FieldMic, MicButton } from './MicButton'
import { resetTakes } from './takes'
import { fakeAudio, type FakeAudio } from './test-audio'
import { withDictation } from './test-nisso'

const OFF = { state: 'off', bytes: 671_607_391 } as const
let mic: FakeAudio
beforeEach(() => void (mic = fakeAudio()))
afterEach(() => {
  cleanup()
  resetTakes()
  delete (window as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__
  vi.unstubAllGlobals()
})
const onPhone = () => void ((window as { __NISSO_MOBILE__?: boolean }).__NISSO_MOBILE__ = true)
const button = () => screen.findByRole('button', { name: 'Dictate' })
/** What comes of it at once is there after it. */
const press = async () => {
  const b = await button()
  await act(async () => fireEvent.click(b))
}
const settle = () => act(() => new Promise((r) => setTimeout(r, 5)))
async function talk(seconds = 1) {
  await press()
  await act(() => mic.open())
  act(() => mic.speak(seconds))
}

describe('MicButton', () => {
  it('shows that it records: pressed, the time, the level, and a way out', async () => {
    withDictation()
    render(<MicButton insert={vi.fn()} />)
    expect(await button()).toHaveAttribute('aria-pressed', 'false')
    await talk(65.5)
    expect(await button()).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('status')).toHaveTextContent('Recording')
    expect(screen.getByText('1:05')).toBeInTheDocument()
    expect(document.querySelector('.mic-level')).toBeInTheDocument()
    // In its place under Reduce Motion: a bar that stands still would read as a level.
    expect(document.querySelector('.mic-still')).toHaveTextContent('Recording')
    fireEvent.click(screen.getByRole('button', { name: 'Discard the recording (Esc)' }))
    expect(await button()).toHaveAttribute('aria-pressed', 'false')
    expect(mic.isReleased()).toBe(true)
  })

  it('until the first sound it says that it starts', async () => {
    withDictation()
    render(<MicButton insert={vi.fn()} />)
    await press()
    expect(screen.getByRole('status')).toHaveTextContent('Starting…')
    expect(document.querySelector('.mic-live')).toHaveTextContent('Starting…')
    expect(document.querySelector('.mic-level, .mic-time')).toBeNull()
    expect(await button()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Discard the recording (Esc)' }))
    expect(await button()).toHaveAttribute('aria-pressed', 'false')
    await settle()
    expect(mic.isReleased()).toBe(true)
  })

  it('a closed card of a failed one: the button says that it failed, and opens it again', async () => {
    withDictation().dictationTranscribe.mockRejectedValue(new Error('x'))
    render(<MicButton insert={vi.fn()} />)
    await talk()
    await press()
    const card = await screen.findByRole('dialog')
    fireEvent.keyDown(card, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const failed = screen.getByRole('button', { name: 'Writing it down failed. Press to try again.' })
    expect(failed).toHaveAttribute('title', 'Writing it down failed. Press to try again.')
    await act(async () => fireEvent.click(failed))
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('says that it works, and gives the text', async () => {
    const api = withDictation()
    let answer = (_t: string): void => undefined
    api.dictationTranscribe.mockReturnValue(new Promise((r) => (answer = r)))
    const insert = vi.fn()
    render(<MicButton insert={insert} />)
    await talk()
    await press()
    expect(screen.getByRole('status')).toHaveTextContent('Writing…')
    await press()
    expect(mic.getUserMedia).toHaveBeenCalledOnce()
    answer('Hi.')
    await settle()
    expect(insert).toHaveBeenCalledExactlyOnceWith('Hi.')
  })

  it('an empty result says that no speech was heard', async () => {
    withDictation().dictationTranscribe.mockResolvedValue('')
    render(<MicButton insert={vi.fn()} />)
    await talk()
    await press()
    expect(await screen.findByRole('dialog')).toHaveTextContent('No speech was heard')
    expect(screen.getByRole('status', { hidden: true })).toHaveTextContent('No speech was heard')
  })

  it('a failed call says why, with a retry; the card does not take the focus', async () => {
    const api = withDictation()
    api.dictationTranscribe.mockRejectedValueOnce(new Error('⟦dictation.memory⟧{}'))
    const insert = vi.fn()
    render(
      <>
        <input aria-label="field" />
        <MicButton insert={insert} />
      </>
    )
    await talk()
    screen.getByRole('textbox').focus()
    await press()
    const card = await screen.findByRole('dialog')
    expect(card).toHaveTextContent('The recording is kept')
    expect(card).toHaveTextContent('too little free memory')
    expect(document.activeElement).toHaveAccessibleName('field')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(insert).toHaveBeenCalledWith('Hello there.'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  describe('when it cannot record yet', () => {
    it('off: the card says what comes, and downloads', async () => {
      const api = withDictation(OFF)
      render(<MicButton insert={vi.fn()} />)
      await press()
      const card = await screen.findByRole('dialog')
      expect(card).toHaveTextContent('about 670 MB, downloaded once. Your voice does not leave your machine.')
      api.dictationSetOn.mockResolvedValue({ state: 'downloading', done: 0, bytes: OFF.bytes })
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Download' })))
      expect(api.dictationSetOn).toHaveBeenCalledExactlyOnceWith(true)
      act(() => api.push({ state: 'downloading', done: 336_000_000, bytes: OFF.bytes }))
      expect(await screen.findByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
      expect(card).toHaveTextContent('336 / 672 MB')
      act(() => api.push({ state: 'ready' }))
      expect(card).toHaveTextContent('Dictation is ready')
      expect(mic.getUserMedia).not.toHaveBeenCalled()
      await press()
      expect(mic.getUserMedia).toHaveBeenCalledOnce()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it("the phone of the Mac sees where to turn it on, the VPS's page sees the switch", async () => {
      onPhone()
      withDictation(OFF, false)
      const { unmount } = render(<MicButton insert={vi.fn()} />)
      await press()
      expect(await screen.findByRole('dialog')).toHaveTextContent('Turn it on on the computer: Settings › General › Dictation.')
      expect(screen.queryByRole('button', { name: 'Download' })).toBeNull()
      unmount()
      withDictation(OFF, true)
      render(<MicButton insert={vi.fn()} />)
      await press()
      expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument()
    })

    it.each([
      [{ state: 'cannot', why: 'memory' }, 'at least 2 GB'],
      [{ state: 'cannot', why: 'disk' }, 'not enough room'],
      [{ state: 'failed', error: '⟦dictation.downloadFailed⟧{}' }, 'The download was interrupted']
    ] as const)('%j is said, with a retry', async (state, text) => {
      const api = withDictation(state)
      render(<MicButton insert={vi.fn()} />)
      await press()
      expect(await screen.findByRole('dialog')).toHaveTextContent(text)
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(api.dictationSetOn).toHaveBeenCalledExactlyOnceWith(true)
      await settle()
    })

    it('a switch that fails says so', async () => {
      const api = withDictation(OFF)
      api.dictationSetOn.mockRejectedValue(new Error('⟦dictation.switchFailed⟧{}'))
      render(<MicButton insert={vi.fn()} />)
      await press()
      fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('could not be switched')
    })

    it('there is no button where the machine can never do it, or where the answer is not known', async () => {
      withDictation({ state: 'cannot', why: 'system' })
      const { unmount } = render(<MicButton insert={vi.fn()} />)
      await settle()
      expect(screen.queryByRole('button')).toBeNull()
      unmount()
      withDictation().dictationState.mockRejectedValue(new Error('x'))
      render(<MicButton insert={vi.fn()} />)
      await settle()
      expect(screen.queryByRole('button')).toBeNull()
    })
  })

  it('macOS refused: the sentence, and the way to its settings', async () => {
    const api = withDictation()
    mic.getUserMedia.mockRejectedValue(new DOMException('x', 'NotAllowedError'))
    render(<MicButton insert={vi.fn()} />)
    await press()
    expect(await screen.findByRole('dialog')).toHaveTextContent('System Settings › Privacy & Security › Microphone.')
    fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }))
    expect(api.screenOpenSettings).toHaveBeenCalledExactlyOnceWith('microphone')
  })

  it("on the phone a refusal is the browser's", async () => {
    onPhone()
    withDictation()
    mic.getUserMedia.mockRejectedValue(new DOMException('x', 'NotAllowedError'))
    render(<MicButton insert={vi.fn()} />)
    await press()
    expect(await screen.findByRole('dialog')).toHaveTextContent("Allow it for this page in the browser's settings")
    expect(screen.queryByRole('button', { name: 'Open System Settings' })).toBeNull()
  })

  it("on the VPS's page inside the Mac app a refusal is macOS's; its settings cannot be opened from there", async () => {
    onPhone()
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh) nisso/0.1.2 Chrome/142.0.0.0 Electron/45.0.0 Safari/537.36')
    withDictation()
    mic.getUserMedia.mockRejectedValue(new DOMException('x', 'NotAllowedError'))
    render(<MicButton insert={vi.fn()} />)
    await press()
    expect(await screen.findByRole('dialog')).toHaveTextContent('System Settings › Privacy & Security › Microphone.')
    expect(screen.queryByRole('button', { name: 'Open System Settings' })).toBeNull()
    vi.restoreAllMocks()
  })

  it('a page without https says that it is the address', async () => {
    onPhone()
    withDictation()
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
    render(<MicButton insert={vi.fn()} />)
    await press()
    const card = await screen.findByRole('dialog')
    expect(card).toHaveTextContent('https')
    expect(card).not.toHaveTextContent('Try again')
  })

  it("the VPS's page inside the Mac app without https: the address again, but no browser", async () => {
    onPhone()
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh) nisso/0.1.2 Chrome/142.0.0.0 Electron/45.0.0 Safari/537.36')
    withDictation()
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
    render(<MicButton insert={vi.fn()} />)
    await press()
    const card = await screen.findByRole('dialog')
    expect(card).toHaveTextContent('https')
    expect(card).not.toHaveTextContent(/browser/i)
    vi.restoreAllMocks()
  })

  it('a page without https: every press is answered, in every field, and Esc is left alone', async () => {
    onPhone()
    withDictation()
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
    render(
      <>
        <MicButton insert={vi.fn()} />
        <MicButton insert={vi.fn()} />
      </>
    )
    const [a, b] = await screen.findAllByRole('button', { name: 'Dictate' })
    for (const at of [a, a, a, b]) {
      // A press elsewhere closes the card of the first one.
      await act(async () => fireEvent.pointerDown(at))
      await act(async () => fireEvent.click(at))
      await settle()
      expect(screen.getByRole('dialog')).toHaveTextContent('https')
    }
    const others = vi.fn()
    window.addEventListener('keydown', others)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(others).toHaveBeenCalledOnce()
    window.removeEventListener('keydown', others)
  })

  it('while one records, the others wait', async () => {
    withDictation()
    render(
      <>
        <MicButton insert={vi.fn()} />
        <MicButton insert={vi.fn()} />
      </>
    )
    const [a, b] = await screen.findAllByRole('button', { name: 'Dictate' })
    fireEvent.click(a)
    expect(b).toBeDisabled()
    expect(b).toHaveAttribute('title', 'You are already dictating in another field')
    await settle()
  })

  it('all buttons share one question and one subscription; the state is asked again when the link is back', async () => {
    const api = withDictation()
    const two = (n: number) => (
      <ResumeKeyProvider value={n}>
        <MicButton insert={vi.fn()} />
        <MicButton insert={vi.fn()} />
      </ResumeKeyProvider>
    )
    const { rerender } = render(two(1))
    await settle()
    expect(api.dictationState).toHaveBeenCalledOnce()
    expect(api.onDictation).toHaveBeenCalledOnce()
    rerender(two(2))
    await settle()
    expect(api.dictationState).toHaveBeenCalledTimes(2)
    expect(api.onDictation).toHaveBeenCalledOnce()
  })
})

describe('FieldMic', () => {
  it('writes into the field of its row', async () => {
    withDictation()
    render(
      <div data-dictate="">
        <textarea defaultValue="Dear Ann" />
        <FieldMic place="a" />
      </div>
    )
    const field = screen.getByRole<HTMLTextAreaElement>('textbox')
    field.setSelectionRange(8, 8)
    await talk()
    await press()
    await settle()
    expect(field.value).toBe('Dear Ann Hello there.')
  })
})

describe('KeptDictation', () => {
  it('a text whose field is gone can be copied', async () => {
    const copyText = vi.fn(async () => undefined)
    const api = withDictation()
    window.nisso.copyText = copyText
    let answer = (_t: string): void => undefined
    api.dictationTranscribe.mockReturnValue(new Promise((r) => (answer = r)))
    const view = (has: boolean) => (
      <>
        {has && <MicButton insert={vi.fn()} place="chat:1" />}
        <KeptDictation />
      </>
    )
    const { rerender } = render(view(true))
    await talk()
    await press()
    rerender(view(false))
    await settle()
    expect(screen.queryByText('Dictated text')).toBeNull()
    answer('Said here.')
    expect(await screen.findByText('Said here.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(copyText).toHaveBeenCalledWith('Said here.')
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.queryByText('Said here.')).toBeNull()
  })

  it('says that nothing was heard in what was said elsewhere', async () => {
    const api = withDictation()
    let answer = (_t: string): void => undefined
    api.dictationTranscribe.mockReturnValue(new Promise((r) => (answer = r)))
    const { rerender } = render(<MicButton insert={vi.fn()} place="chat:1" />)
    await talk()
    await press()
    rerender(<KeptDictation />)
    await settle()
    answer('')
    expect(await screen.findByText('No speech was heard')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.queryByText('No speech was heard')).toBeNull()
  })

  it('a recording that failed elsewhere can be tried again', async () => {
    const api = withDictation()
    api.dictationTranscribe.mockRejectedValueOnce(new Error('no link'))
    const { rerender } = render(<MicButton insert={vi.fn()} place="chat:1" />)
    await talk()
    await press()
    await settle()
    rerender(<KeptDictation />)
    await settle()
    expect(screen.getByText('A recording not written down')).toBeInTheDocument()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })))
    expect(await screen.findByText('Hello there.')).toBeInTheDocument()
  })
})
